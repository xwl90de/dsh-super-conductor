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

  /**
   * Template argv for one agent. Codex reads its model from a shared
   * ~/.codex/config.toml, which may name a model the current account cannot use;
   * CONDUCTOR_CODEX_MODEL overrides it without touching that file.
   */
  function buildArgv(agent, task, env = runtime?.env) {
    const argv = agent.argv.map((a) => a.split('{task}').join(task))
    if (agent.modelEnv) {
      const model = env?.[agent.modelEnv]?.trim()
      if (model) argv.splice(2, 0, '-m', model) // codex exec -m <model> <task>
    }
    return argv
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
  function cliEvents(agent, progress, append) {
    let buffer = ''
    let last
    const report = label => {
      if (label !== last) progress?.(label)
      last = label
    }
    function consume(event) {
      const { type, item } = event
      const id = agent === 'codex' ? (type === 'thread.started' && event.thread_id) : event.session_id
      if (typeof id === 'string' && /^[a-zA-Z0-9][\w-]{0,127}$/.test(id)) stream.id = id
      if (type === 'turn.started' || type === 'system' && event.subtype === 'init') report('思考中')
      if (type === 'turn.failed' || type === 'result' && event.is_error) {
        stream.error = errorDetail(String(event.error?.message || event.result || 'CLI 执行失败'))
      } else if (type === 'result' && typeof event.result === 'string') append(event.result)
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
      async execute(args, exec, { connection, cwd: workingDirectory, sessionId, onSession, progress } = {}) {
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
        let argv = buildArgv(agent, args.task, connection ? { [agent.modelEnv]: connection.model } : undefined)
        const structured = connection && ['codex', 'claude-code'].includes(agent.id)
        if (structured) {
          if (agent.id === 'codex') {
            if (sessionId) argv.splice(2, 0, 'resume')
            argv.splice(-1, 0, '--json', ...(sessionId ? [sessionId] : []))
          } else {
            argv = ['claude', '-p', '--verbose', '--output-format', 'stream-json']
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
          if (subprocess && typeof subprocess.resolveExecutable === 'function') {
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
            stdio: { stdin: agent.stdin ? { data: args.task } : 'pipe', stdout: 'pipe', stderr: 'pipe' },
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
        const events = structured && cliEvents(agent.id, progress, append)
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
        try { child.stdin?.end() } catch { /* 忽略 */ }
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
