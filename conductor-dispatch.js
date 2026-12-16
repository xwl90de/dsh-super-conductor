// This factory also ships in the standalone dynamic plugin. Keep its dependencies local.
export function createDispatcher(config) {
  const { agents: AGENTS, timeoutMinutes: DISPATCH_TIMEOUT_MINUTES } = config
  const runtime = typeof process !== 'undefined' ? process : undefined
  const fs = runtime?.getBuiltinModule?.('node:fs')
  const path = runtime?.getBuiltinModule?.('node:path')
  const MAX_DISPATCH_MS = Math.max(...DISPATCH_TIMEOUT_MINUTES) * 60_000
  /** Cap the result text handed back to the model so a chatty CLI can't blow up the context. */
  const MAX_OUTPUT_CHARS = config.maxOutputChars
  const npmShimPattern = new RegExp(config.npmShimPattern, 'i')
  const OUTPUT_HEAD_CHARS = Math.floor(MAX_OUTPUT_CHARS * config.outputHeadRatio)
  const OUTPUT_TAIL_CHARS = Math.floor(MAX_OUTPUT_CHARS * config.outputTailRatio)
  /** stderr is diagnostics only: keep a bounded head + rolling tail (the real error prints last). */
  const STDERR_HEAD_CHARS = config.stderrHeadChars
  const STDERR_TAIL_CHARS = config.stderrTailChars
  /** Cap the error snippet embedded in an Error message (first + last part of it). */
  const ERROR_DETAIL_CHARS = config.errorDetailChars

  /**
   * Keep the head and tail of an over-long output with an elision marker in
   * between. Built from the streaming buffers rather than the whole text:
   * `head` holds the first MAX_OUTPUT_CHARS characters, `tail` the rolling last
   * OUTPUT_TAIL_CHARS, and `total` the true stdout length. Agent CLIs print their
   * final answer last, so the tail is exactly what must not be lost.
   */
  function clipOutput(head, tail, total, max = MAX_OUTPUT_CHARS) {
    if (total <= max) return head.trim()
    const headChars = Math.min(head.length, OUTPUT_HEAD_CHARS)
    const tailChars = Math.min(tail.length, OUTPUT_TAIL_CHARS)
    let headText = head.slice(0, headChars)
    // Never hand the model half of a surrogate pair when a cut lands inside an emoji.
    if (/[\uD800-\uDBFF]$/.test(headText)) headText = headText.slice(0, -1)
    let tailText = tail.slice(-tailChars)
    if (/^[\uDC00-\uDFFF]/.test(tailText)) tailText = tailText.slice(1)
    const omitted = Math.max(0, total - headText.length - tailText.length)
    return `${headText}\n\n…[输出过长，已省略中间 ${omitted} 字符 / output truncated]…\n${tailText}`.trim()
  }

  function shellQuote(part) {
    if (/^[A-Za-z0-9_./=-]+$/.test(part)) return part
    return `'${part.replaceAll("'", "'\\''")}'`
  }

  function resolveCwd(exec) {
    const sessionCwd = exec?.agent?.session?.header?.cwd
    return (typeof sessionCwd === 'string' && sessionCwd.trim())
      || runtime?.env?.CONDUCTOR_CWD?.trim()
      || runtime?.cwd?.() || '.'
  }

  const WORKBUDDY_AI_BIN = 'workbuddy-ai'
  const WORKBUDDY_AI_CLI_PARTS = ['resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy']
  const WORKBUDDY_AI_CLI_MAC_PARTS = ['Resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy']

  function fileExists(candidate) {
    try { return fs.statSync(candidate).isFile() } catch { return false }
  }

  /**
   * Locate the CLI bundled with the WorkBuddy AI (international) desktop app.
   * The app installs under a versioned directory; prefer the version recorded by
   * the running app, then the newest installed version. Override with
   * CONDUCTOR_WORKBUDDY_AI_CLI when the app lives somewhere unusual.
   */
  function findWorkBuddyAiCli(env = runtime?.env, platform = runtime?.platform || process?.platform) {
    if (!fs || !path) return null
    const { join, dirname } = path
    const cliAt = (root) => {
      for (const parts of [WORKBUDDY_AI_CLI_PARTS, WORKBUDDY_AI_CLI_MAC_PARTS]) {
        const candidate = join(root, ...parts)
        if (fileExists(candidate)) return candidate
      }
      return null
    }
    const fromVersioned = (root) => {
      const direct = cliAt(root)
      if (direct) return direct
      const versions = join(root, 'versions')
      let names
      try {
        names = fs.readdirSync(versions, { withFileTypes: true })
          .filter((entry) => entry.isDirectory()).map((entry) => entry.name)
      } catch { return null }
      if (!names.length) return null
      const preferred = []
      const configDir = env?.WORKBUDDY_CONFIG_DIR?.trim()
      if (configDir) {
        try {
          const version = JSON.parse(fs.readFileSync(join(configDir, 'last-launch.json'), 'utf8'))?.version
          if (typeof version === 'string' && names.includes(version)) preferred.push(version)
        } catch { /* ignore */ }
      }
      const sorted = names.slice().sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      for (const name of [...new Set([...preferred, ...sorted])]) {
        const candidate = cliAt(join(versions, name))
        if (candidate) return candidate
      }
      return null
    }
    const override = env?.CONDUCTOR_WORKBUDDY_AI_CLI?.trim()
    if (override && fileExists(override)) return override
    const homeRoot = env?.WORKBUDDY_AI_HOME?.trim()
    if (homeRoot) {
      const candidate = fromVersioned(homeRoot)
      if (candidate) return candidate
    }
    const resources = env?.WORKBUDDY_RESOURCES_PATH?.trim()
    if (resources) {
      const candidate = cliAt(dirname(resources)) || cliAt(resources)
      if (candidate) return candidate
    }
    const roots = []
    const add = (root) => { if (root && !roots.includes(root)) roots.push(root) }
    const local = env?.LOCALAPPDATA?.trim()
    if (local) {
      add(join(local, 'Programs', 'WorkBuddyAI'))
      add(join(local, 'WorkBuddyAI'))
      add(join(local, 'Programs', 'WorkBuddy AI'))
    }
    for (const base of [env?.ProgramFiles?.trim(), env?.['ProgramFiles(x86)']?.trim()]) {
      if (base) add(join(base, 'WorkBuddyAI'))
    }
    if (platform === 'win32') {
      for (let code = 65; code <= 90; code++) add(`${String.fromCharCode(code)}:\\WorkBuddyAI`)
    } else if (platform === 'darwin') {
      add('/Applications/WorkBuddy AI.app/Contents')
    } else {
      add('/opt/WorkBuddyAI')
      const home = env?.HOME?.trim()
      if (home) add(join(home, '.local', 'share', 'WorkBuddyAI'))
    }
    for (const root of roots) {
      const candidate = fromVersioned(root)
      if (candidate) return candidate
    }
    return null
  }

  /** Node runtime used to launch the WorkBuddy AI CLI script. */
  function workBuddyAiNode(env = runtime?.env) {
    if (!fs || !path) return null
    const { join } = path
    const platform = runtime?.platform || process?.platform
    const home = env?.USERPROFILE?.trim() || env?.HOME?.trim()
    const relative = platform === 'win32' ? ['node.exe'] : ['bin', 'node']
    if (home) {
      const versions = join(home, '.workbuddy-ai', 'binaries', 'node', 'versions')
      const names = []
      try { names.push(fs.readFileSync(join(versions, 'current'), 'utf8').trim()) } catch { /* ignore */ }
      try {
        names.push(...fs.readdirSync(versions, { withFileTypes: true })
          .filter((entry) => entry.isDirectory()).map((entry) => entry.name))
      } catch { /* ignore */ }
      for (const name of names) {
        if (!name) continue
        const candidate = join(versions, name, ...relative)
        if (fileExists(candidate)) return candidate
      }
    }
    return runtime?.execPath || 'node'
  }

  /** Resolve [node, cli-script] (or a direct executable) for the WorkBuddy AI agent. */
  function workBuddyAiPrefix(requested) {
    if (!fs) return null
    const candidate = typeof requested === 'string' ? requested.trim() : ''
    let script = ''
    if (candidate && candidate !== WORKBUDDY_AI_BIN) {
      if (!fileExists(candidate)) return null
      script = candidate
    } else {
      script = findWorkBuddyAiCli() || ''
    }
    if (!script) return null
    if (/\.exe$/i.test(script)) return [script]
    const node = workBuddyAiNode()
    return node ? [node, script] : null
  }

  /**
   * Dedicated home for the bundled CLI's auth store. The desktop app rewrites
   * the shared auth file with an at-rest encrypted envelope the standalone CLI
   * cannot decrypt, so the CLI keeps its own plaintext login under this dir
   * while CODEBUDDY_CONFIG_DIR still points at the real ~/.codebuddy.
   */
  function workBuddyAiCliHome(env = runtime?.env) {
    if (!path) return null
    const home = env?.USERPROFILE?.trim() || env?.HOME?.trim() || os?.homedir?.()
    return home ? path.join(home, '.dsh', 'conductor-workbuddy-ai-home') : null
  }

  function workBuddyAiSpawnEnv(agent) {
    const env = { ...(agent?.env || {}) }
    const cliHome = workBuddyAiCliHome()
    if (!cliHome) return env
    try { fs?.mkdirSync?.(cliHome, { recursive: true }) } catch { /* ignore */ }
    const platform = runtime?.platform || process?.platform
    if (platform === 'win32') env.USERPROFILE = cliHome
    else env.HOME = cliHome
    const realHome = runtime?.env?.USERPROFILE?.trim() || runtime?.env?.HOME?.trim() || os?.homedir?.()
    const realConfig = realHome ? path.join(realHome, '.codebuddy') : ''
    let hasRealConfig = false
    try { hasRealConfig = !!realConfig && !!fs?.existsSync?.(realConfig) } catch { /* ignore */ }
    if (hasRealConfig && !env.CODEBUDDY_CONFIG_DIR && !runtime?.env?.CODEBUDDY_CONFIG_DIR) {
      env.CODEBUDDY_CONFIG_DIR = realConfig
    }
    return env
  }

  function agentSpawnEnv(agent) {
    if (agent?.detect === 'workbuddy-ai') return { env: workBuddyAiSpawnEnv(agent) }
    return agent?.env ? { env: { ...agent.env } } : {}
  }

  const http = runtime?.getBuiltinModule?.('node:http')
  const childProcess = runtime?.getBuiltinModule?.('node:child_process')
  const os = runtime?.getBuiltinModule?.('node:os')
  const WORKBUDDY_AI_LOGIN_TIMEOUT_MS = 180_000

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  function requestJson(url, { method = 'GET', headers = {}, body, timeoutMs = 15_000 } = {}) {
    if (!http) return Promise.reject(new Error('HTTP 模块不可用'))
    return new Promise((resolve, reject) => {
      let parsed
      try { parsed = new URL(url) } catch (error) { reject(error); return }
      const payload = body === undefined ? undefined : Buffer.from(body, 'utf8')
      const req = http.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        method,
        headers: {
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      }, (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { text += chunk })
        res.on('end', () => {
          let json
          try { json = text ? JSON.parse(text) : undefined } catch { /* ignore */ }
          resolve({ status: res.statusCode, text, json })
        })
      })
      req.on('error', reject)
      req.setTimeout(timeoutMs, () => req.destroy(new Error('HTTP 请求超时')))
      if (payload) req.write(payload)
      req.end()
    })
  }

  function parseWorkBuddyAiServeBanner(text) {
    const clean = String(text || '').replace(/\x1b\[[0-9;]*m/g, '')
    const endpoint = /Endpoint\s+(http:\/\/127\.0\.0\.1:\d+)/.exec(clean)
    const password = /Password\s+(\S+)/.exec(clean)
    return endpoint && password ? { endpoint: endpoint[1], password: password[1] } : null
  }

  function workBuddyAiAuthDir(env = runtime?.env, platform = runtime?.platform || process.platform) {
    if (!path) return null
    const home = workBuddyAiCliHome(env)
    if (!home) return null
    if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    if (platform === 'win32') return path.join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    return path.join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  }

  function workBuddyAiAuthState(env) {
    const dir = workBuddyAiAuthDir(env)
    if (!dir || !fs) return { files: [], readableToken: false, loggedIn: false }
    let names = []
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.info')) } catch { return { files: [], readableToken: false, loggedIn: false } }
    const files = []
    let readableToken = false
    let loggedIn = false
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        const stat = fs.statSync(file)
        files.push(`${file}:${stat.mtimeMs}:${stat.size}`)
        if (!loggedIn) {
          try {
            const data = JSON.parse(fs.readFileSync(file, 'utf8'))
            const token = data?.auth?.accessToken
            const sessionState = data?.auth?.sessionState
            const uid = data?.account?.uid
            if (typeof token === 'string' && token.trim() !== '') {
              readableToken = true
              loggedIn = true
            } else if (typeof sessionState === 'string' && sessionState.trim() !== '' && typeof uid === 'string' && uid.trim() !== '') {
              // Tokens may stay at-rest encrypted ("$wbEncrypted") for the
              // desktop app; a fresh sessionState + account uid still proves
              // the login went through.
              loggedIn = true
            }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    return { files, readableToken, loggedIn }
  }

  function openWorkBuddyAiLoginUrl(url, platform = runtime?.platform || process.platform) {
    if (runtime?.env?.CONDUCTOR_WORKBUDDY_AI_LOGIN_NO_BROWSER === '1') return false
    if (!childProcess?.spawn || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false
    try {
      let command
      let args
      if (platform === 'win32') { command = 'rundll32'; args = ['url,OpenURL', url] }
      else if (platform === 'darwin') { command = 'open'; args = [url] }
      else { command = 'xdg-open'; args = [url] }
      const child = childProcess.spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
      child.unref?.()
      return true
    } catch { return false }
  }

  let activeWorkBuddyAiLogin = null

  async function runWorkBuddyAiLogin(agent, subprocess, { cwd, connection } = {}) {
    if (!subprocess || typeof subprocess.spawn !== 'function') {
      return { ok: false, error: '宿主 subprocess 服务不可用' }
    }
    let baseArgv
    try {
      baseArgv = await resolveArgv0(subprocess, agent, [connection?.executable || agent.argv[0]])
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    const argv = [...baseArgv, '--serve', '--port', '0', '--host', '127.0.0.1']
    const before = workBuddyAiAuthState()
    let child
    try {
      child = subprocess.spawn({
        argv,
        cwd,
        ...agentSpawnEnv(agent),
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
        graceMs: 5000,
      })
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    try { child.stdin?.end?.() } catch { /* ignore */ }
    let output = ''
    let stderrText = ''
    let exited = false
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    const onStdout = (chunk) => { output += typeof chunk === 'string' ? chunk : String(chunk) }
    const onStderr = (chunk) => { stderrText += typeof chunk === 'string' ? chunk : String(chunk) }
    child.stdout?.on?.('data', onStdout)
    child.stderr?.on?.('data', onStderr)
    Promise.resolve(child.done).then(() => { exited = true }, () => { exited = true })
    try {
      let banner = null
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline) {
        banner = parseWorkBuddyAiServeBanner(output)
        if (banner || exited) break
        await delay(100)
      }
      if (!banner) {
        return { ok: false, error: `登录服务启动失败：${errorDetail(stderrText || output || '(无输出)')}` }
      }
      const headers = { 'x-codebuddy-request': '1', authorization: `Bearer ${banner.password}` }
      const loginRes = await requestJson(`${banner.endpoint}/api/v1/auth/account/login`, { method: 'POST', headers, body: '{}' })
      const authUrl = loginRes.json?.data?.authUrl || loginRes.json?.authUrl
      if (loginRes.status < 200 || loginRes.status >= 300 || typeof authUrl !== 'string' || !authUrl) {
        return { ok: false, error: `登录请求失败（HTTP ${loginRes.status}）：${errorDetail(loginRes.text)}` }
      }
      openWorkBuddyAiLoginUrl(authUrl)
      const loginDeadline = Date.now() + WORKBUDDY_AI_LOGIN_TIMEOUT_MS
      while (Date.now() < loginDeadline) {
        await delay(1000)
        const state = workBuddyAiAuthState()
        if (state.loggedIn && state.files.join('|') !== before.files.join('|')) {
          await delay(500)
          return { ok: true }
        }
      }
      return { ok: false, error: '已打开浏览器等待登录，但超时未完成；请完成登录后重试。' }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    } finally {
      child.stdout?.off?.('data', onStdout)
      child.stderr?.off?.('data', onStderr)
      try { child.terminate?.() } catch { /* ignore */ }
    }
  }

  function workBuddyAiLogin(agent, subprocess, options) {
    if (!activeWorkBuddyAiLogin) {
      activeWorkBuddyAiLogin = runWorkBuddyAiLogin(agent, subprocess, options)
        .finally(() => { activeWorkBuddyAiLogin = null })
    }
    return activeWorkBuddyAiLogin
  }

  /**
   * Append per-agent model/reasoning option flags from dispatch.json metadata.
   * `options.model.flag` and `options.reasoning.flag` are argv templates that
   * receive `{model}` / `{effort}`; `insertAt` controls where they are spliced
   * (Codex needs flags right after its `exec` subcommand).
   */
  function applyOptionArgs(argv, agent, selection = {}) {
    const specs = agent.options || {}
    const groups = new Map()
    for (const [kind, field, token] of [['model', 'model', '{model}'], ['reasoning', 'reasoningEffort', '{effort}']]) {
      const spec = specs[kind]
      const raw = selection[field]
      const value = typeof raw === 'string' ? raw.trim() : ''
      if (!spec || !Array.isArray(spec.flag) || !value) continue
      const parts = spec.flag.map(part => part.split(token).join(value))
      const at = Number.isInteger(spec.insertAt) ? Math.max(0, Math.min(spec.insertAt, argv.length)) : argv.length
      if (!groups.has(at)) groups.set(at, [])
      groups.get(at).push(...parts)
    }
    for (const [at, parts] of [...groups].sort((a, b) => b[0] - a[0])) argv.splice(at, 0, ...parts)
    return argv
  }

  /**
   * Template argv for one agent. Codex reads its model from a shared
   * ~/.codex/config.toml, which may name a model the current account cannot use;
   * CONDUCTOR_CODEX_MODEL overrides it without touching that file.
   */
  function buildArgv(agent, task, selection = {}, env = runtime?.env) {
    const argv = agent.argv.map((a) => a.split('{task}').join(task))
    let model = typeof selection.model === 'string' ? selection.model.trim() : ''
    if (!model && agent.modelEnv) model = env?.[agent.modelEnv]?.trim() || ''
    if (model && !agent.options?.model) {
      argv.splice(2, 0, '-m', model) // codex exec -m <model> <task>
      model = ''
    }
    return applyOptionArgs(argv, agent, { ...selection, model })
  }

  /**
   * Windows npm global installs expose CLIs as `.cmd` shims, which the host
   * subprocess service cannot launch without a shell. Some packages (notably
   * `@openai/codex`) also ship a native `.exe` in a platform package beside the
   * shim; return that executable so detection and dispatch can use it directly.
   */
  function resolveWindowsShimNative(shimPath) {
    if (typeof shimPath !== 'string' || !/\.(cmd|bat)$/i.test(shimPath)) return null
    if (!fs || !path) return null
    const { dirname, basename, join } = path
    const { statSync, readdirSync } = fs
    const directory = dirname(shimPath)
    const name = basename(shimPath).replace(/\.(cmd|bat)$/i, '')
    const isFile = (candidate) => {
      try { return statSync(candidate).isFile() } catch { return false }
    }
    const sibling = join(directory, `${name}.exe`)
    if (isFile(sibling)) return sibling
    if (name.toLowerCase() !== 'codex') return null
    // npm global layout: <prefix>/node_modules/@openai/codex/node_modules/@openai/codex-win32-*/
    // or hoisted: <prefix>/node_modules/@openai/codex-win32-*/vendor/<triple>/bin/codex.exe
    const scopes = [
      join(directory, 'node_modules', '@openai', 'codex', 'node_modules', '@openai'),
      join(directory, 'node_modules', '@openai'),
    ]
    for (const scope of scopes) {
      let packages
      try { packages = readdirSync(scope, { withFileTypes: true }) } catch { continue }
      for (const entry of packages) {
        if (!entry.isDirectory() || !/^codex-win32-/i.test(entry.name)) continue
        const vendor = join(scope, entry.name, 'vendor')
        let triples
        try { triples = readdirSync(vendor, { withFileTypes: true }) } catch { continue }
        for (const triple of triples) {
          if (!triple.isDirectory()) continue
          const candidate = join(vendor, triple.name, 'bin', 'codex.exe')
          if (isFile(candidate)) return candidate
        }
      }
    }
    return null
  }

  /**
   * Resolve argv[0] through the host subprocess service before spawning. Node's
   * spawn does not apply Windows PATHEXT, so npm-installed .CMD shims would
   * otherwise look "not installed" even though they are on PATH. The host
   * subprocess service never shell-interprets argv, so .CMD/.BAT shims cannot be
   * launched at all — use the native binary behind them when one exists, and
   * report that instead of a confusing spawn failure otherwise.
   */
  async function npmTarget(subprocess, shim) {
    if (!fs || !path) return null
    const { join, dirname } = path
    const { readFileSync, statSync } = fs
    const native = resolveWindowsShimNative(shim)
    if (native) return [native]
    let entry
    try {
      const match = npmShimPattern.exec(readFileSync(shim, 'utf8'))
      if (!match) return null
      entry = join(dirname(shim), match[1])
      if (!statSync(entry).isFile()) return null
    } catch { return null }
    if (/\.exe$/i.test(entry)) return [entry]
    const node = await subprocess.resolveExecutable('node.exe')
    return node && /\.exe$/i.test(node) ? [node, entry] : null
  }

  async function resolveArgv0(subprocess, agent, argv, platform = runtime?.platform) {
    if (agent.detect === 'workbuddy-ai') {
      const prefix = workBuddyAiPrefix(argv[0])
      if (!prefix) {
        throw new Error(`${agent.name} 未检测到 WorkBuddy AI 安装目录。请先安装并运行 WorkBuddy AI 桌面版（国际版），或设置 CONDUCTOR_WORKBUDDY_AI_CLI 指向其 cli/bin/codebuddy。`)
      }
      return [...prefix, ...argv.slice(1)]
    }
    if (typeof subprocess.resolveExecutable !== 'function') return argv
    let executable
    try {
      executable = await subprocess.resolveExecutable(argv[0])
    } catch {
      throw new Error(`${agent.name} 未安装（或不在 PATH）。安装：${agent.install}`)
    }
    if (typeof executable !== 'string' || executable === '') return argv
    if (platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
      const target = await npmTarget(subprocess, executable)
      if (target) return [...target, ...argv.slice(1)]
      throw new Error(`${agent.name} 只提供了 Windows npm shim（${executable}），宿主 subprocess 不能直接启动 .cmd/.bat；无法解析 npm 入口，请检查 Node.js 或配置原生可执行文件。`)
    }
    return [executable, ...argv.slice(1)]
  }

  /**
   * Read-only discovery: resolving a binary proves only that it can be found,
   * not that the provider is authenticated or that a dispatch will succeed.
   * Never execute the CLI or expose its absolute filesystem path to the panel.
   */
  async function probeAgentAvailability(agent, subprocess, platform = runtime?.platform) {
    const result = {
      id: agent.id, name: agent.name, status: 'unknown', authentication: 'unknown',
      command: agent.argv[0], install: agent.install,
    }
    if (!subprocess || typeof subprocess.resolveExecutable !== 'function') return result
    if (agent.detect === 'workbuddy-ai') {
      result.status = workBuddyAiPrefix(agent.argv[0]) ? 'available' : 'missing'
      return result
    }
    let timer
    try {
      const resolution = Promise.resolve().then(() => subprocess.resolveExecutable(agent.argv[0]))
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), 3000) })
      const executable = await Promise.race([resolution, timeout])
      if (typeof executable !== 'string' || executable.trim() === '') return result
      result.status = platform === 'win32' && /\.(cmd|bat)$/i.test(executable)
        ? (await npmTarget(subprocess, executable) ? 'available' : 'unsupported')
        : 'available'
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/ENOENT|not found|cannot find|not installed|未找到|不存在|未安装/i.test(message)) result.status = 'missing'
    } finally {
      clearTimeout(timer)
    }
    return result
  }

  /** Rebuild a bounded stderr transcript as head + optional elision marker + tail. */
  function formatStderr(head, tail, total) {
    if (total === 0 || head === '') return ''
    const tailStart = total - tail.length
    if (head.length > tailStart) return head + tail.slice(head.length - tailStart)
    const omitted = Math.max(0, total - head.length - tail.length)
    return `${head}\n\n…[stderr 已省略 ${omitted} 字符 / stderr truncated]…\n${tail}`
  }

  /** Keep the first and last part of a diagnostic so the real (trailing) error survives. */
  function errorDetail(text) {
    const trimmed = text.trim()
    if (trimmed === '') return '(无输出)'
    if (trimmed.length <= ERROR_DETAIL_CHARS) return trimmed
    const half = Math.floor(ERROR_DETAIL_CHARS / 2)
    let head = trimmed.slice(0, half).trimEnd()
    if (/[\uD800-\uDBFF]$/.test(head)) head = head.slice(0, -1)
    let tail = trimmed.slice(-half).trimStart()
    if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1)
    return `${head} … ${tail}`
  }

  // Only publish status and tool labels. Raw events may contain private reasoning or file contents.
  function cliEvents(agent, progress, append, hooks = {}) {
    let buffer = ''
    let last
    const report = label => {
      if (label !== last) progress?.(label)
      last = label
    }
    function consume(event) {
      const { type, item } = event
      if (type === 'control_request') {
        hooks.onControl?.(event)
        return
      }
      const id = agent === 'codex' ? (type === 'thread.started' && event.thread_id) : event.session_id
      if (typeof id === 'string' && /^[a-zA-Z0-9][\w-]{0,127}$/.test(id)) stream.id = id
      if (type === 'turn.started' || type === 'system' && event.subtype === 'init') report('思考中')
      if (type === 'turn.failed' || type === 'result' && event.is_error) {
        stream.error = errorDetail(String(event.error?.message || event.result || 'CLI 执行失败'))
      } else if (type === 'result' && typeof event.result === 'string') append(event.result)
      if (type === 'result') hooks.onResult?.(event)
      if (type === 'item.completed' && item?.type === 'agent_message') {
        if (item.phase === 'commentary') report('处理中')
        else if (typeof item.text === 'string') append(item.text)
      }
      if (type === 'item.started' || type === 'item.completed') {
        if (item?.type === 'reasoning') report('思考中')
        if (item?.type === 'command_execution') report('调用工具 · 命令行')
        if (item?.type === 'mcp_tool_call') report('调用工具 · ' + item.tool)
        if (item?.type === 'file_change' && Array.isArray(item.changes)) {
          for (const change of item.changes) report('文件变更 · ' + change.path)
        }
      }
      if (type === 'assistant' && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block.type === 'thinking') report('思考中')
          if (block.type === 'tool_use') report(block.input?.file_path && /^(Write|Edit|MultiEdit)$/.test(block.name)
            ? '请求修改文件 · ' + block.input.file_path : '调用工具 · ' + block.name)
        }
      }
    }
    const stream = {
      write(chunk) {
        if (stream.error) return
        buffer += chunk
        let start = 0
        for (let end; (end = buffer.indexOf('\n', start)) !== -1; start = end + 1) {
          const line = buffer.slice(start, end)
          if (!line.trim()) continue
          let event
          try { event = JSON.parse(line) } catch { continue }
          if (event) consume(event)
        }
        buffer = buffer.slice(start)
        if (buffer.length > 8_388_608) {
          buffer = ''
          stream.error = 'CLI 单条事件超过 8 MiB'
        }
      },
    }
    return stream
  }

  /** Tools whose approval request always means spending credits. */
  const WORKBUDDY_AI_CREDIT_TOOLS = ['ImageGen', 'VideoGen', 'AudioTranscribe']

  /**
   * Whether a WorkBuddy AI `can_use_tool` request is a credit-spending
   * approval: bundled Skill approval rules and the mandatory media-generation
   * targets (DeferExecuteTool wraps the actual target tool name).
   */
  function isCreditApprovalRequest(request) {
    const name = String(request?.tool_name || '')
    if (name === 'Skill' || WORKBUDDY_AI_CREDIT_TOOLS.includes(name)) return true
    if (name === 'DeferExecuteTool') {
      const inner = String(request?.input?.toolName || '')
      return inner === 'Skill' || WORKBUDDY_AI_CREDIT_TOOLS.includes(inner)
    }
    return false
  }

  function writeStreamJsonLine(child, payload) {
    try { child?.stdin?.write?.(JSON.stringify(payload) + '\n') } catch { /* ignore */ }
  }

  /**
   * Answer a WorkBuddy AI stream-json control request without any UI card.
   * Credit-spending approvals follow the connection/Bot policy; every other
   * request is denied with an explanation so the model can adapt and the CLI
   * never waits forever for a reply.
   */
  function answerWorkBuddyAiControl(child, event, allowCredits) {
    const requestId = event?.request_id
    const request = event?.request
    if (typeof requestId !== 'string' || !request || typeof request !== 'object') return
    if (request.subtype !== 'can_use_tool') {
      writeStreamJsonLine(child, {
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: `CLI Bot 不支持的控制请求：${String(request.subtype || 'unknown')}` },
      })
      return
    }
    const response = isCreditApprovalRequest(request)
      ? (allowCredits
          ? { allowed: true, reason: '该 CLI Bot 已开启消耗积分授权，自动同意本次操作。' }
          : { allowed: false, reason: '该 CLI Bot 未开启消耗积分授权，已自动拒绝本次消耗积分的操作。' })
      : { allowed: false, reason: '当前是无人值守的 CLI Bot 会话，无法弹出交互确认；请改用无需授权的工具，或直接说明需要用户授权。' }
    writeStreamJsonLine(child, {
      type: 'control_response',
      response: { subtype: 'success', request_id: requestId, response },
    })
  }

  function renderPlan({ agent, task, cwd, argv, timeoutMinutes }) {
    return [
      'Conductor Dry-run · 调度预览（未执行）',
      `  Target agent    : ${agent.name}`,
      `  Working dir     : ${cwd}`,
      `  Time limit      : ${timeoutMinutes} 分钟`,
      `  Arguments       : ${JSON.stringify(argv)}`,
      `  Shell-equivalent: ${argv.map(shellQuote).join(' ')}`,
      `  Task length     : ${agent.stdin ? '(stdin) ' : ''}${task.length} chars`,
      '  Safety          : argv is passed directly; no shell is used',
      '',
      '确认目标、工作目录和任务无误后，将 dryRun 设为 false 正式派活。',
    ].join('\n')
  }

  function createTool(ctx, store) {
    return {
      name: 'conductor_dispatch',
      description:
        '派一件自包含的任务给外部 agent CLI（包括 Codex、Claude Code、Oh My Pi）在无头模式下执行，并把结果带回会话；支持 dryRun 先预览目标、工作目录和命令。CLI 未安装或未登录时会报错并附安装提示。适合：让另一家的编码代理做独立的研究、实现或分析。执行消耗对应 CLI 的登录额度。',
      parameters: {
        type: 'object',
        properties: {
          agent: {
            type: 'string',
            description: `目标 CLI 的 id：${AGENTS.map((e) => e.id).join(' / ')}`,
          },
          task: { type: 'string', description: '完整的自包含任务描述（对方看不到本会话上下文）。' },
          timeoutMinutes: { type: 'integer', enum: DISPATCH_TIMEOUT_MINUTES, description: '单次派遣时限（分钟），默认 ' + DISPATCH_TIMEOUT_MINUTES[0] + '。' },
          dryRun: { type: 'boolean', description: 'true 时只返回调度预览，不启动外部 CLI。' },
        },
        required: ['agent', 'task'],
      },
      output: {
        schema: { type: 'string' },
        render(_args, value) { return [{ type: 'text', text: value }] },
      },
      timeoutMs: MAX_DISPATCH_MS + 30_000,
      isConcurrencySafe: () => true,
      presentCall: (args) => ({
        card: 'generic',
        title: `指挥家 → ${args?.agent ?? '?'}`,
        kind: args?.dryRun === true ? 'read' : 'execute',
        rawInput: args,
      }),
      async execute(args, exec, { connection, cwd: workingDirectory, sessionId, onSession, progress, loginAttempted = false } = {}) {
        if (typeof args?.task !== 'string' || args.task.trim() === '') {
          throw new Error('conductor_dispatch 需要非空 "task"。')
        }
        const { timeoutMinutes = DISPATCH_TIMEOUT_MINUTES[0] } = args
        if (!DISPATCH_TIMEOUT_MINUTES.includes(timeoutMinutes)) {
          throw new Error(`timeoutMinutes 可选：${DISPATCH_TIMEOUT_MINUTES.join(', ')}。`)
        }
        const agent = AGENTS.find((e) => e.id === args.agent)
        if (!agent) {
          throw new Error(`未知 agent "${args.agent}"；可用：${AGENTS.map((e) => e.id).join(', ')}`)
        }
        const selection = connection ? { model: connection.model, reasoningEffort: connection.reasoningEffort } : {}
        let argv = buildArgv(agent, args.task, selection, connection ? {} : runtime?.env)
        // WorkBuddy AI only reports credit-spending approvals over a
        // bidirectional stream-json control channel. Connections that were not
        // granted credits keep the plain `-p` path, where the CLI auto-denies.
        const allowCredits = connection?.allowCredits === true
        const streamJson = Boolean(connection && agent.detect === 'workbuddy-ai' && allowCredits)
        if (streamJson) {
          argv = ['workbuddy-ai', '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose']
          applyOptionArgs(argv, agent, selection)
        }
        const structured = connection && (['codex', 'claude-code'].includes(agent.id) || streamJson)
        if (structured) {
          if (agent.id === 'codex') {
            if (sessionId) argv.splice(2, 0, 'resume')
            argv.splice(-1, 0, '--json', ...(sessionId ? [sessionId] : []))
          } else if (agent.id === 'claude-code') {
            argv = ['claude', '-p', '--verbose', '--output-format', 'stream-json']
            applyOptionArgs(argv, agent, selection)
            if (sessionId) argv.push('--resume', sessionId)
          }
        }
        if (connection?.executable) argv[0] = connection.executable
        // Enabling a Bot in chat does not grant Copilot unattended tool approval.
        if (connection && agent.id === 'copilot') argv = argv.slice(0, -1)
        const cwd = workingDirectory || resolveCwd(exec)
        if (args.dryRun === true) {
          const subprocess = ctx.get('subprocess')
          let previewArgv = argv
          if (agent.detect || (subprocess && typeof subprocess.resolveExecutable === 'function')) {
            try {
              previewArgv = await resolveArgv0(subprocess, agent, argv)
            } catch { /* preview keeps the template argv; real dispatch reports the install hint */ }
          }
          return renderPlan({ agent, task: args.task, cwd, argv: previewArgv, timeoutMinutes })
        }

        // Track every real dispatch for the 大肥鱼指挥官 panel; dry-runs are not runs.
        const run = store?.begin({ agentId: agent.id, agentName: agent.name,
          task: connection ? 'CLI Bot 对话任务' : args.task, cwd, argv: connection ? [] : argv })
        const subprocess = ctx.get('subprocess')
        if (!subprocess) {
          store?.finish(run.id, 'failed', { error: '宿主 subprocess 服务不可用' })
          throw new Error('宿主 subprocess 服务不可用')
        }
        let spawnArgv
        try {
          if (exec.signal?.aborted) throw new Error('已取消')
          spawnArgv = await resolveArgv0(subprocess, agent, argv)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (exec.signal?.aborted || run?.cancelRequested) {
            store?.finish(run.id, 'cancelled')
            throw new Error(run?.cancelRequested ? `${agent.name} 已被指挥官面板终止。` : '已取消')
          }
          store?.finish(run.id, 'failed', { error: message })
          throw error
        }
        // Resolution can be asynchronous; do not start a CLI after cancellation.
        if (exec.signal?.aborted || run?.cancelRequested) {
          store?.finish(run.id, 'cancelled')
          throw new Error(run?.cancelRequested ? `${agent.name} 已被指挥官面板终止。` : '已取消')
        }
        if (!connection) store?.setArgv(run.id, spawnArgv)
        let child
        try {
          child = subprocess.spawn({
            argv: spawnArgv,
            cwd,
            ...agentSpawnEnv(agent),
            stdio: { stdin: agent.stdin && !streamJson ? { data: args.task } : 'pipe', stdout: 'pipe', stderr: 'pipe' },
            graceMs: 15000,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const detail = `${agent.name} 启动失败：${message}。安装：${agent.install}`
          store?.finish(run.id, 'failed', { error: detail })
          throw new Error(detail)
        }
        // Bound in-memory buffering without dropping the end of the stream: keep
        // the first MAX_OUTPUT_CHARS characters plus a rolling window of the last
        // OUTPUT_TAIL_CHARS, and count the true length. Agent CLIs print their
        // final answer last, so the tail is exactly the part that must survive.
        let out = ''
        let tail = ''
        let total = 0
        let errHead = ''
        let errTail = ''
        let errTotal = 0
        child.stdout?.setEncoding?.('utf8')
        const append = (chunk) => {
          const text = typeof chunk === 'string' ? chunk : String(chunk)
          if (text === '') return
          total += text.length
          if (out.length < MAX_OUTPUT_CHARS) {
            const room = MAX_OUTPUT_CHARS - out.length
            out += text.length <= room ? text : text.slice(0, room)
          }
          tail = (tail + text).slice(-OUTPUT_TAIL_CHARS)
          store?.noteOutput(run.id, 'stdout', text)
        }
        const events = structured && cliEvents(agent.id, progress, append, streamJson
          ? {
              onControl: (event) => answerWorkBuddyAiControl(child, event, allowCredits),
              onResult: () => {
                // Ending stdin lets the CLI finish its print-mode session; a
                // process that lingers after its result is terminated shortly.
                try { child.stdin?.end?.() } catch { /* ignore */ }
                const timer = setTimeout(() => { try { child.terminate?.() } catch { /* ignore */ } }, 5000)
                timer?.unref?.()
              },
            }
          : undefined)
        child.stdout?.on('data', events ? events.write : append)
        child.stderr?.setEncoding?.('utf8')
        child.stderr?.on('data', (chunk) => {
          const text = typeof chunk === 'string' ? chunk : String(chunk)
          if (text === '') return
          errTotal += text.length
          if (errHead.length < STDERR_HEAD_CHARS) {
            const room = STDERR_HEAD_CHARS - errHead.length
            errHead += text.length <= room ? text : text.slice(0, room)
          }
          errTail = (errTail + text).slice(-STDERR_TAIL_CHARS)
          store?.noteOutput(run.id, 'stderr', text)
        })
        if (streamJson) {
          // The CLI waits for an initialize control request before it accepts
          // stream-json user messages; tool approvals then arrive on stdout.
          writeStreamJsonLine(child, { type: 'control_request', request_id: 'init_1', request: { subtype: 'initialize' } })
          writeStreamJsonLine(child, { type: 'user', message: { role: 'user', content: [{ type: 'text', text: args.task }] } })
        } else {
          try { child.stdin?.end() } catch { /* 忽略 */ }
        }
        // Tear down the whole process tree on cancel or when the time limit expires
        // so a hung agent CLI cannot outlive the tool call.
        const kill = () => { try { child.terminate?.() } catch { /* 忽略 */ } }
        store?.attachCancel(run.id, kill)
        let timer
        const timedOut = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMinutes * 60_000)
        })
        let onAbort
        const aborted = new Promise((_, reject) => {
          if (!exec.signal) return
          onAbort = () => { kill(); reject(new Error('已取消')) }
          exec.signal.addEventListener('abort', onAbort, { once: true })
          if (exec.signal.aborted) onAbort()
        })
        try {
          const outcome = await Promise.race([child.done, aborted, timedOut])
          if (events) events.write('\n')
          // The panel's 终止 button terminates the tree, but that still looks like
          // a normal exit; prefer the explanation the operator actually requested.
          if (run?.cancelRequested) {
            store?.finish(run.id, 'cancelled')
            throw new Error('CONDUCTOR_CANCELLED_BY_PANEL')
          }
          if (outcome && outcome.exitCode === null) {
            const signal = outcome.signal ? ` ${outcome.signal}` : ''
            const message = `${agent.name} 被信号${signal} 终止。`
            store?.finish(run.id, 'terminated', { error: message })
            throw new Error(message)
          }
          if (outcome && outcome.exitCode !== 0) {
            const stderrText = formatStderr(errHead, errTail, errTotal).trim()
            const detail = stderrText || events?.error || clipOutput(out, tail, total)
            const message = `${agent.name} 退出码 ${outcome.exitCode}：${errorDetail(detail)}`
            store?.finish(run.id, 'failed', { exitCode: outcome.exitCode, error: message })
            throw new Error(message)
          }
          // Some bundled CLIs report authentication failures on stderr but still exit 0.
          if (total === 0) {
            const stderrText = formatStderr(errHead, errTail, errTotal).trim()
            if (/Authentication required/i.test(stderrText)) {
              if (agent.detect === 'workbuddy-ai' && !loginAttempted) {
                store?.finish(run.id, 'failed', { error: `${agent.name} 需要登录，已触发浏览器登录` })
                const login = await workBuddyAiLogin(agent, subprocess, { cwd, connection })
                if (login.ok) {
                  return this.execute(args, exec, { connection, cwd: workingDirectory, sessionId, onSession, progress, loginAttempted: true })
                }
                const message = `${agent.name} 尚未登录，自动登录未完成：${login.error}`
                store?.finish(run.id, 'failed', { error: message })
                throw new Error(message)
              }
              const message = `${agent.name} 尚未登录：请先运行内置 CLI 并执行 /login 完成一次登录。`
              store?.finish(run.id, 'failed', { error: message })
              throw new Error(message)
            }
          }
          if (events) {
            if (events.error) throw Error(events.error)
            if (!total) throw Error('CLI 未返回有效的结构化回复')
            if (events.id) onSession?.(events.id)
          }
          store?.finish(run.id, 'done', { exitCode: outcome?.exitCode ?? 0 })
        } catch (error) {
          kill()
          const message = error instanceof Error ? error.message : String(error)
          if (message === 'CONDUCTOR_CANCELLED_BY_PANEL' || run?.cancelRequested) {
            store?.finish(run.id, 'cancelled')
            throw new Error(`${agent.name} 已被指挥官面板终止。`)
          }
          if (message === '已取消') {
            store?.finish(run.id, 'cancelled')
            throw error
          }
          if (message === 'TIMEOUT') {
            const summary = `${agent.name} 超时（${timeoutMinutes} 分钟），已请求终止进程。`
            const stdout = clipOutput(out, tail, total)
            const stderr = formatStderr(errHead, errTail, errTotal).trim()
            store?.finish(run.id, 'timeout', { error: summary })
            const partialOutput = [
              stdout && `超时前 stdout：\n${stdout}`,
              stderr && `超时前 stderr：\n${stderr}`,
            ].filter(Boolean).join('\n\n')
            throw Object.assign(new Error([summary, partialOutput].filter(Boolean).join('\n\n')), { summary, partialOutput })
          }
          if (/exitCode|退出码/.test(message)) {
            // `child.done` itself may reject with an exit-code diagnostic. The
            // explicit non-zero path has already settled, so finish is a no-op
            // there; otherwise ensure the panel does not retain a phantom run.
            store?.finish(run.id, 'failed', { error: message })
            throw error
          }
          if (/ENOENT|not found/i.test(message)) {
            const hint = `${agent.name} 未安装（或不在 PATH）。安装：${agent.install}`
            store?.finish(run.id, 'failed', { error: hint })
            throw new Error(hint)
          }
          store?.finish(run.id, 'failed', { error: message })
          throw error
        } finally {
          clearTimeout(timer)
          if (onAbort) exec.signal?.removeEventListener?.('abort', onAbort)
        }
        return clipOutput(out, tail, total)
      },
    }
  }

  return { createTool, probeAgentAvailability, resolveWindowsShimNative, MAX_DISPATCH_MS }
}
