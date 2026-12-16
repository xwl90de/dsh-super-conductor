#!/usr/bin/env python3
"""向外部 agent CLI 派活并回收结果（DSH 指挥家技能）。

用法:
  python3 dispatch.py <agent> "<任务>"     派活给某个 agent CLI
  python3 dispatch.py --dry-run <agent> "<任务>"
                                          预览目标、工作目录和命令，不实际执行
  python3 dispatch.py --timeout-minutes 60 <agent> "<任务>"
                                          单次时限，默认 30 分钟，可选 60 或 120
  python3 dispatch.py doctor               自检：哪些 agent CLI 已安装/可用
  python3 dispatch.py list                 同 doctor

结果打印到 stdout，作为模型回答的依据；失败以非零退出码 + stderr 提示。

配置（可选，环境变量或 ~/.dsh/secrets/media-tools.env）:
  CONDUCTOR_CWD=/path/to/repo      派活的工作目录；缺省用当前目录。
                                   Codex 模板已带 --skip-git-repo-check，
                                   可在任意目录运行。
  CONDUCTOR_CODEX_MODEL=<model>     覆盖 Codex 默认模型。Codex 会读共享的
                                    ~/.codex/config.toml，若其中的模型当前账号
                                    不可用，用这个变量插入 `exec -m <model>`。
  CONDUCTOR_WORKBUDDY_AI_CLI=<path> 指定 WorkBuddy AI（国际版）内置 CLI 的
                                    cli/bin/codebuddy 路径；缺省自动探测安装目录。

平台说明:
  * Windows：脚本按 PATHEXT 解析 npm 的 .CMD shim 后再启动；输出统一按
    UTF-8 解码（errors="replace"），不会因 GBK/ANSI 代码页丢结果。
  * 输出在内存里有界：只保留头部 + 滚动尾部 + 真实总长度（与 bundle 版一致，
    agent CLI 的最终答案通常在最后）；超时会终止整个进程树，不留孤儿进程。
"""
import json
import os
import re
import tempfile
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

CONFIG = json.loads(Path(__file__).with_name("dispatch.json").read_text(encoding="utf-8"))
AGENTS = {agent["id"]: agent for agent in CONFIG["agents"]}
MAX_OUTPUT_CHARS = CONFIG["maxOutputChars"]
HEAD_CHARS = int(MAX_OUTPUT_CHARS * CONFIG["outputHeadRatio"])
TAIL_CHARS = int(MAX_OUTPUT_CHARS * CONFIG["outputTailRatio"])
STDERR_HEAD_CHARS = CONFIG["stderrHeadChars"]
STDERR_TAIL_CHARS = CONFIG["stderrTailChars"]
ERROR_DETAIL_CHARS = CONFIG["errorDetailChars"]
DISPATCH_TIMEOUT_MINUTES = CONFIG["timeoutMinutes"]
DEFAULT_TIMEOUT_MINUTES = DISPATCH_TIMEOUT_MINUTES[0]
VERSION_PROBE_TIMEOUT_SECONDS = 6


def load_conf(name):
    """Read one optional setting: environment first, then ~/.dsh/secrets/media-tools.env."""
    value = os.environ.get(name)
    if value:
        return value.strip()
    env_path = Path.home() / ".dsh/secrets/media-tools.env"
    try:
        lines = env_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return None
    for line in lines:
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip()
    return None


WORKBUDDY_AI_BIN = "workbuddy-ai"
WORKBUDDY_AI_CLI_PARTS = ("resources", "app.asar.unpacked", "cli", "bin", "codebuddy")
WORKBUDDY_AI_CLI_MAC_PARTS = ("Resources", "app.asar.unpacked", "cli", "bin", "codebuddy")


def _cli_at(root):
    for parts in (WORKBUDDY_AI_CLI_PARTS, WORKBUDDY_AI_CLI_MAC_PARTS):
        candidate = Path(root).joinpath(*parts)
        if candidate.is_file():
            return str(candidate)
    return None


def _cli_under_versioned(root, preferred):
    direct = _cli_at(root)
    if direct:
        return direct
    versions = Path(root) / "versions"
    try:
        names = sorted((p.name for p in versions.iterdir() if p.is_dir()), reverse=True)
    except OSError:
        return None
    for name in dict.fromkeys([*preferred, *names]):
        candidate = _cli_at(versions / name)
        if candidate:
            return candidate
    return None


def find_workbuddy_ai_cli():
    """Locate the CLI bundled with the WorkBuddy AI (international) desktop app."""
    override = load_conf("CONDUCTOR_WORKBUDDY_AI_CLI")
    if override and Path(override).is_file():
        return override
    preferred = []
    config_dir = os.environ.get("WORKBUDDY_CONFIG_DIR", "").strip()
    if config_dir:
        try:
            version = json.loads(Path(config_dir, "last-launch.json").read_text(encoding="utf-8")).get("version")
            if isinstance(version, str) and version:
                preferred.append(version)
        except (OSError, ValueError):
            pass
    home = os.environ.get("WORKBUDDY_AI_HOME", "").strip()
    if home:
        candidate = _cli_under_versioned(home, preferred)
        if candidate:
            return candidate
    resources = os.environ.get("WORKBUDDY_RESOURCES_PATH", "").strip()
    if resources:
        candidate = _cli_at(Path(resources).parent) or _cli_at(resources)
        if candidate:
            return candidate
    roots = []
    local = os.environ.get("LOCALAPPDATA", "").strip()
    if local:
        roots.extend([
            str(Path(local) / "Programs" / "WorkBuddyAI"),
            str(Path(local) / "WorkBuddyAI"),
            str(Path(local) / "Programs" / "WorkBuddy AI"),
        ])
    for base in (os.environ.get("ProgramFiles", "").strip(), os.environ.get("ProgramFiles(x86)", "").strip()):
        if base:
            roots.append(str(Path(base) / "WorkBuddyAI"))
    if os.name == "nt":
        roots.extend(f"{chr(code)}:\\WorkBuddyAI" for code in range(65, 91))
    elif sys.platform == "darwin":
        roots.append("/Applications/WorkBuddy AI.app/Contents")
    else:
        roots.append("/opt/WorkBuddyAI")
        roots.append(str(Path.home() / ".local" / "share" / "WorkBuddyAI"))
    for root in roots:
        candidate = _cli_under_versioned(root, preferred)
        if candidate:
            return candidate
    return None


def find_workbuddy_ai_node():
    """Node runtime used to launch the WorkBuddy AI CLI script."""
    versions = Path.home() / ".workbuddy-ai" / "binaries" / "node" / "versions"
    relative = ("node.exe",) if os.name == "nt" else ("bin", "node")
    names = []
    try:
        names.append((versions / "current").read_text(encoding="utf-8").strip())
    except OSError:
        pass
    try:
        names.extend(sorted((p.name for p in versions.iterdir() if p.is_dir()), reverse=True))
    except OSError:
        pass
    for name in names:
        if not name:
            continue
        candidate = versions / name / Path(*relative)
        if candidate.is_file():
            return str(candidate)
    return shutil.which("node")


def workbuddy_ai_prefix(requested=""):
    candidate = requested.strip() if isinstance(requested, str) else ""
    if candidate and candidate != WORKBUDDY_AI_BIN:
        if not Path(candidate).is_file():
            return None
        script = candidate
    else:
        script = find_workbuddy_ai_cli() or ""
    if not script:
        return None
    if script.lower().endswith(".exe"):
        return [script]
    node = find_workbuddy_ai_node()
    return [node, script] if node else None


def resolve_binary(cfg):
    """Resolve the configured executable without invoking it (handles Windows .CMD via PATHEXT)."""
    if cfg.get("detect") == WORKBUDDY_AI_BIN:
        return find_workbuddy_ai_cli()
    return shutil.which(cfg["argv"][0])


def build_argv(agent_id, cfg, task):
    """Template argv for one agent, with the optional Codex model override applied."""
    argv = [part.replace("{task}", task) for part in cfg["argv"]]
    if cfg.get("modelEnv"):
        model = load_conf(cfg["modelEnv"])
        if model:
            argv = argv[:2] + ["-m", model] + argv[2:]  # codex exec -m <model> <task>
    return argv


def resolved_argv(cfg, argv):
    """Launch the PATH-resolved executable so Windows .CMD shims work without a shell."""
    if cfg.get("detect") == WORKBUDDY_AI_BIN:
        prefix = workbuddy_ai_prefix(argv[0] if argv else "")
        if not prefix:
            raise OSError("未检测到 WorkBuddy AI 安装目录，请先安装并运行 WorkBuddy AI 桌面版（国际版）")
        return [*prefix, *argv[1:]]
    resolved = resolve_binary(cfg)
    if not resolved:
        return argv
    shim = Path(resolved)
    if shim.suffix.lower() in (".cmd", ".bat") and shim.is_file():
        match = re.search(CONFIG["npmShimPattern"],
                          shim.read_text(encoding="utf-8", errors="replace"), re.I)
        if match:
            entry = shim.parent / match[1]
            if entry.is_file():
                if entry.suffix.lower() == ".exe":
                    return [str(entry), *argv[1:]]
                node = shutil.which("node.exe")
                if node:
                    return [node, str(entry), *argv[1:]]
        raise OSError(f"无法解析 npm 启动脚本 {shim}，请配置原生可执行文件")
    return [resolved, *argv[1:]]


def render_plan(agent_id, cfg, task, cwd, timeout_minutes=DEFAULT_TIMEOUT_MINUTES):
    """Render a dispatch preview without contacting the agent provider."""
    try:
        argv = resolved_argv(cfg, build_argv(agent_id, cfg, task))
    except OSError as error:
        print(error)
        return 1
    resolved = resolve_binary(cfg)
    print("Conductor Dry-run · 调度预览（未执行）")
    print(f"  Target agent    : {cfg['name']} ({agent_id})")
    print(f"  Working dir     : {cwd}")
    print(f"  Time limit      : {timeout_minutes} 分钟")
    print(f"  Executable      : {resolved or 'NOT FOUND'}")
    print(f"  Arguments       : {argv}")
    print(f"  Shell-equivalent: {shlex.join(argv)}")
    if cfg.get("stdin"):
        print(f"  Stdin           : {task!r}")
    print(f"  Task length     : {len(task)} chars")
    print("  Safety          : argv is passed directly; no shell is used")
    if not resolved:
        print(f"  Install         : {cfg['install']}")
        return 1
    print("\n确认目标、工作目录和任务无误后，去掉 --dry-run 正式派活。")
    return 0


class _OutputBuffer:
    """Bounded output: the first `head_cap` chars, a rolling tail, and the true length."""

    def __init__(self, head_cap, tail_cap):
        self.head_cap = head_cap
        self.tail_cap = tail_cap
        self._head = []
        self._head_len = 0
        self.tail = ""
        self.total = 0

    def feed(self, text):
        if not text:
            return
        self.total += len(text)
        if self._head_len < self.head_cap:
            room = self.head_cap - self._head_len
            piece = text if len(text) <= room else text[:room]
            self._head.append(piece)
            self._head_len += len(piece)
        if self.tail_cap:
            self.tail = (self.tail + text)[-self.tail_cap:]

    def head(self):
        return "".join(self._head)


def clip(head, tail, total, cap=MAX_OUTPUT_CHARS):
    """Head + true tail of an over-long result, with an elision marker in between."""
    if total <= cap:
        return head.strip()
    head_text = head[: min(len(head), HEAD_CHARS)]
    tail_text = tail[-min(len(tail), TAIL_CHARS):]
    omitted = max(0, total - len(head_text) - len(tail_text))
    return f"{head_text}\n\n…[输出过长，已省略中间 {omitted} 字符]…\n{tail_text}".strip()


def format_stderr(buf):
    """Rebuild a bounded stderr transcript as head + optional elision marker + tail."""
    if buf.total == 0 or not buf.head():
        return ""
    head = buf.head()
    tail = buf.tail
    tail_start = buf.total - len(tail)
    if len(head) > tail_start:
        return head + tail[len(head) - tail_start:]
    omitted = max(0, buf.total - len(head) - len(tail))
    return f"{head}\n\n…[stderr 已省略 {omitted} 字符]…\n{tail}"


def error_detail(text, cap=ERROR_DETAIL_CHARS):
    """Keep the first and last part of a diagnostic so the real (trailing) error survives."""
    text = text.strip()
    if not text:
        return "(无输出)"
    if len(text) <= cap:
        return text
    half = cap // 2
    return f"{text[:half].rstrip()} … {text[-half:].lstrip()}"


def doctor():
    """Probe which agent CLIs are resolvable on PATH (best-effort version check)."""
    print("Conductor 自检：在 PATH 上探测各 agent CLI\n")
    available = 0
    for aid, cfg in AGENTS.items():
        binary = cfg["argv"][0]
        path = resolve_binary(cfg)
        if path is None:
            print(f"  ❌ {cfg['name']:<13} ({aid}) 未找到 `{binary}`  →  安装：{cfg['install']}")
            continue
        try:
            command = resolved_argv(cfg, [path])
        except OSError as error:
            print(f"  ❌ {error}")
            continue
        available += 1
        ver = ""
        for flag in ("--version", "-v", "version"):
            try:
                probe = subprocess.run(
                    [*command, flag],
                    capture_output=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=VERSION_PROBE_TIMEOUT_SECONDS,
                )
                lines = (probe.stdout or probe.stderr).strip().splitlines()
                ver = (lines[0] if lines else "").strip()[:60]
                if ver:
                    break
            except (OSError, subprocess.SubprocessError):
                continue
        print(f"  ✅ {cfg['name']:<13} ({aid}) {path}" + (f"  — {ver}" if ver else ""))
    print(f"\n可用 {available} / 不可用 {len(AGENTS) - available}")
    print("提示：列出 ✅ 的 CLI 才能派活；命令能找到但派活报错，多为未登录/未授权；Windows 上会按 PATHEXT 解析 .CMD shim。")


def _kill_tree(proc):
    """Terminate the CLI and every process it spawned (POSIX process group / taskkill)."""
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            pass
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
    try:
        proc.kill()
    except OSError:
        pass


def _pump(stream, buf):
    """Read one decoded stream into a bounded buffer until EOF."""
    try:
        while True:
            chunk = stream.read(65536)
            if not chunk:
                return
            buf.feed(chunk)
    except (OSError, ValueError):
        pass  # pipe torn down by _kill_tree / interpreter shutdown
    finally:
        try:
            stream.close()
        except OSError:
            pass


WORKBUDDY_AI_LOGIN_TIMEOUT_SECONDS = 180


def parse_workbuddy_ai_serve_banner(text):
    clean = re.sub(r"\x1b\[[0-9;]*m", "", text or "")
    endpoint = re.search(r"Endpoint\s+(http://127\.0\.0\.1:\d+)", clean)
    password = re.search(r"Password\s+(\S+)", clean)
    if endpoint and password:
        return endpoint.group(1), password.group(1)
    return None


def workbuddy_ai_cli_home():
    """Dedicated home for the bundled CLI's auth store.

    The desktop app rewrites the shared auth file with an at-rest encrypted
    envelope the standalone CLI cannot decrypt, so the CLI keeps its own
    plaintext login under this dir while CODEBUDDY_CONFIG_DIR still points at
    the real ~/.codebuddy.
    """
    home = os.environ.get("USERPROFILE", "").strip() or os.environ.get("HOME", "").strip() or str(Path.home())
    return Path(home) / ".dsh" / "conductor-workbuddy-ai-home"


def workbuddy_ai_spawn_env(agent):
    env = dict(agent.get("env", {}))
    cli_home = workbuddy_ai_cli_home()
    try:
        cli_home.mkdir(parents=True, exist_ok=True)
    except OSError:
        pass
    if os.name == "nt":
        env["USERPROFILE"] = str(cli_home)
    else:
        env["HOME"] = str(cli_home)
    real_home = os.environ.get("USERPROFILE", "").strip() or os.environ.get("HOME", "").strip() or str(Path.home())
    real_config = Path(real_home) / ".codebuddy"
    if "CODEBUDDY_CONFIG_DIR" not in env and not os.environ.get("CODEBUDDY_CONFIG_DIR") and real_config.is_dir():
        env["CODEBUDDY_CONFIG_DIR"] = str(real_config)
    return env


def workbuddy_ai_auth_dir():
    home = workbuddy_ai_cli_home()
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "CodeBuddyExtension" / "Data" / "Public" / "auth"
    if os.name == "nt":
        return home / "AppData" / "Local" / "CodeBuddyExtension" / "Data" / "Public" / "auth"
    return home / ".local" / "share" / "CodeBuddyExtension" / "Data" / "Public" / "auth"


def workbuddy_ai_auth_state():
    directory = workbuddy_ai_auth_dir()
    try:
        files = []
        logged_in = False
        for entry in sorted(directory.iterdir()):
            if entry.suffix != ".info" or not entry.is_file():
                continue
            stat = entry.stat()
            files.append(f"{entry}:{stat.st_mtime_ns}:{stat.st_size}")
            if not logged_in:
                try:
                    data = json.loads(entry.read_text(encoding="utf-8"))
                    token = (data.get("auth") or {}).get("accessToken")
                    session_state = (data.get("auth") or {}).get("sessionState")
                    uid = (data.get("account") or {}).get("uid")
                    # Tokens may stay at-rest encrypted ("$wbEncrypted") for the
                    # desktop app; a fresh sessionState + account uid still
                    # proves the login went through.
                    if isinstance(token, str) and token.strip():
                        logged_in = True
                    elif isinstance(session_state, str) and session_state.strip() and isinstance(uid, str) and uid.strip():
                        logged_in = True
                except (OSError, ValueError, AttributeError):
                    pass
        return tuple(files), logged_in
    except OSError:
        return (), False


def open_workbuddy_ai_login_url(url):
    if os.environ.get("CONDUCTOR_WORKBUDDY_AI_LOGIN_NO_BROWSER") == "1":
        return False
    if not isinstance(url, str) or not re.match(r"^https?://", url, re.I):
        return False
    try:
        return bool(webbrowser.open(url))
    except Exception:
        return False


def workbuddy_ai_login(agent, cwd, timeout_seconds=WORKBUDDY_AI_LOGIN_TIMEOUT_SECONDS):
    """Start the bundled CLI in serve mode, trigger its account login flow and
    wait for the browser login to be persisted. Returns (ok, error_message)."""
    prefix = workbuddy_ai_prefix(agent["argv"][0] if agent.get("argv") else "")
    if not prefix:
        return False, "未检测到 WorkBuddy AI 安装目录"
    env = {**os.environ, **workbuddy_ai_spawn_env(agent)}
    try:
        proc = subprocess.Popen(
            [*prefix, "--serve", "--port", "0", "--host", "127.0.0.1"],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as error:
        return False, f"登录服务启动失败：{error}"
    out_lines = []
    err_lines = []

    def pump(stream, sink):
        try:
            for line in stream:
                sink.append(line)
        except (OSError, ValueError):
            pass

    threads = [
        threading.Thread(target=pump, args=(proc.stdout, out_lines), daemon=True),
        threading.Thread(target=pump, args=(proc.stderr, err_lines), daemon=True),
    ]
    for thread in threads:
        thread.start()
    before_files, _ = workbuddy_ai_auth_state()
    try:
        banner = None
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            banner = parse_workbuddy_ai_serve_banner("".join(out_lines))
            if banner or proc.poll() is not None:
                break
            time.sleep(0.1)
        if not banner:
            detail = "".join(err_lines).strip() or "".join(out_lines).strip() or "(无输出)"
            return False, f"登录服务启动失败：{error_detail(detail)}"
        endpoint, password = banner
        request = urllib.request.Request(
            endpoint + "/api/v1/auth/account/login",
            data=b"{}",
            method="POST",
            headers={
                "content-type": "application/json",
                "x-codebuddy-request": "1",
                "authorization": "Bearer " + password,
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                payload = json.loads(response.read().decode("utf-8", "replace") or "{}")
        except (OSError, ValueError, urllib.error.URLError) as error:
            return False, f"登录请求失败：{error}"
        auth_url = (payload.get("data") or {}).get("authUrl") or payload.get("authUrl")
        if not isinstance(auth_url, str) or not auth_url:
            return False, "登录请求未返回登录地址"
        open_workbuddy_ai_login_url(auth_url)
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            time.sleep(1)
            files, logged_in = workbuddy_ai_auth_state()
            if logged_in and files != before_files:
                time.sleep(0.5)
                return True, ""
        return False, "已打开浏览器等待登录，但超时未完成；请完成登录后重试。"
    finally:
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            _kill_tree(proc)


def run_agent(argv, cwd, timeout=DEFAULT_TIMEOUT_MINUTES * 60, stdin=subprocess.DEVNULL, env=None):
    """Run one agent CLI with bounded output; return (code, out_buf, err_buf, timed_out).

    On timeout the whole process tree is terminated, so a hung CLI cannot
    outlive the call and leave orphaned grandchildren behind.
    """
    popen_kwargs = {}
    if os.name != "nt":
        popen_kwargs["start_new_session"] = True  # own process group → os.killpg works
    if env:
        popen_kwargs["env"] = env
    proc = subprocess.Popen(
        argv,
        stdin=stdin,
        cwd=cwd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",  # ANSI/GBK bytes must not kill the reader thread
        **popen_kwargs,
    )
    out_buf = _OutputBuffer(MAX_OUTPUT_CHARS, TAIL_CHARS)
    err_buf = _OutputBuffer(STDERR_HEAD_CHARS, STDERR_TAIL_CHARS)
    readers = []
    for stream, buf in ((proc.stdout, out_buf), (proc.stderr, err_buf)):
        if stream is None:
            continue
        reader = threading.Thread(target=_pump, args=(stream, buf), daemon=True)
        reader.start()
        readers.append(reader)
    timed_out = False
    try:
        exit_code = proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_tree(proc)
        try:
            exit_code = proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            exit_code = -1
    for reader in readers:
        reader.join(timeout=5)
    if any(reader.is_alive() for reader in readers):
        # A daemonized grandchild inherited the pipes and is still writing; kill
        # the tree so it cannot outlive the call or append after we return.
        _kill_tree(proc)
        for reader in readers:
            reader.join(timeout=2)
    return exit_code, out_buf, err_buf, timed_out


def main():
    raw_args = sys.argv[1:]
    if raw_args and raw_args[0] in ("doctor", "list", "--list", "-l"):
        doctor()
        return
    dry_run = False
    timeout_minutes = DEFAULT_TIMEOUT_MINUTES
    allowed_minutes = {str(minutes): minutes for minutes in DISPATCH_TIMEOUT_MINUTES}
    while raw_args and raw_args[0] in ("plan", "--plan", "--dry-run", "--timeout-minutes"):
        option = raw_args.pop(0)
        if option == "--timeout-minutes":
            if not raw_args or raw_args[0] not in allowed_minutes:
                sys.exit("--timeout-minutes 可选: " + ", ".join(allowed_minutes))
            timeout_minutes = allowed_minutes[raw_args.pop(0)]
        else:
            dry_run = True
    if not raw_args:
        sys.exit(f"用法: dispatch.py [--dry-run] [--timeout-minutes {'|'.join(allowed_minutes)}] <agent> \"<任务>\"  |  doctor\n"
                 "agent 可选: " + ", ".join(AGENTS))
    agent_id, task = raw_args[0], " ".join(raw_args[1:])
    agent = AGENTS.get(agent_id)
    if not agent:
        sys.exit(f"未知 agent \"{agent_id}\"；可选: {', '.join(AGENTS)}（或运行 doctor 自检）")
    if not task.strip():
        sys.exit("任务不能为空")
    cwd = load_conf("CONDUCTOR_CWD") or os.getcwd()
    if dry_run:
        sys.exit(render_plan(agent_id, agent, task, cwd, timeout_minutes))
    login_attempted = False
    while True:
        try:
            argv = resolved_argv(agent, build_argv(agent_id, agent, task))
            run_kwargs = {}
            if agent.get("env") or agent.get("detect") == WORKBUDDY_AI_BIN:
                extra = workbuddy_ai_spawn_env(agent) if agent.get("detect") == WORKBUDDY_AI_BIN else agent["env"]
                run_kwargs["env"] = {**os.environ, **extra}
            if agent.get("stdin"):
                # A seekable input avoids blocking the timeout loop on a full pipe.
                with tempfile.TemporaryFile() as source:
                    source.write(task.encode("utf-8"))
                    source.seek(0)
                    code, out_buf, err_buf, timed_out = run_agent(argv, cwd, timeout_minutes * 60, source, **run_kwargs)
            else:
                code, out_buf, err_buf, timed_out = run_agent(argv, cwd, timeout=timeout_minutes * 60, **run_kwargs)
        except FileNotFoundError:
            sys.exit(f"{agent['name']} 未安装（或不在 PATH）。安装：{agent['install']}（可先运行 dispatch.py doctor）")
        except OSError as error:
            sys.exit(f"{agent['name']} 启动失败：{error}。安装：{agent['install']}")
        if timed_out:
            parts = [f"{agent['name']} 超时（{timeout_minutes} 分钟），已请求终止进程树。"]
            stdout_text = clip(out_buf.head(), out_buf.tail, out_buf.total)
            stderr_text = format_stderr(err_buf).strip()
            if stdout_text:
                parts.append(f"超时前 stdout：\n{stdout_text}")
            if stderr_text:
                parts.append(f"超时前 stderr：\n{stderr_text}")
            sys.exit("\n\n".join(parts))
        if code != 0:
            stderr_text = format_stderr(err_buf).strip()
            stdout_text = clip(out_buf.head(), out_buf.tail, out_buf.total)
            detail = error_detail(stderr_text or stdout_text)
            sys.exit(f"{agent['name']} 退出码 {code}：{detail}")
        stdout_text = clip(out_buf.head(), out_buf.tail, out_buf.total)
        if not stdout_text and "Authentication required" in format_stderr(err_buf):
            if agent.get("detect") == WORKBUDDY_AI_BIN and not login_attempted:
                login_attempted = True
                ok, error = workbuddy_ai_login(agent, cwd)
                if ok:
                    continue
                sys.exit(f"{agent['name']} 尚未登录，自动登录未完成：{error}")
            sys.exit(f"{agent['name']} 尚未登录：请先运行内置 CLI 并执行 /login 完成一次登录。")
        print(stdout_text)
        return


if __name__ == "__main__":
    main()
