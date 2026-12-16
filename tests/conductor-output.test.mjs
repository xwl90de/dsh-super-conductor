// Regression tests for the conductor_dispatch output buffer + host integration.
//
// Bug (issue #3): the stdout handler stopped appending at 2 × MAX_OUTPUT_CHARS,
// so a long CLI transcript was truncated to its first ~40k characters before
// clipping. Since agent CLIs print their final answer last, the "tail" of the
// clipped result was the middle of the real output — the answer was lost.
//
// The fix keeps the first MAX_OUTPUT_CHARS characters, a rolling window of the
// true last characters, and the real total length. These tests stream a long
// transcript through both the bundle handler (index.js) and the dynamic-plugin
// handler (conductor-dynamic.js) with a fake subprocess service.

import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const testHome = mkdtempSync(join(tmpdir(), 'conductor-output-'))
process.env.DSH_HOME = testHome
after(() => rmSync(testHome, { recursive: true, force: true }))
const MAX_OUTPUT_CHARS = 20_000
const HEAD_CHARS = Math.floor(MAX_OUTPUT_CHARS * 0.7)
const TAIL_CHARS = Math.floor(MAX_OUTPUT_CHARS * 0.25)
const LOADERS = [
  ['bundle', () => loadIndexTool()],
  ['dynamic plugin', () => loadDynamicTool()],
]

const indexModule = await import(pathToFileURL(join(ROOT, 'index.js')).href)

function chunkify(text, size = 4096) {
  const chunks = []
  for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size))
  return chunks
}

/** Minimal stand-in for the host `subprocess` service. */
function fakeSubprocess(chunks, { exitCode = 0, signal = null, stderr = '', resolveExecutable } = {}) {
  const service = {
    spawn(spec) {
      service.spec = spec
      const stdout = new EventEmitter()
      const stderrStream = new EventEmitter()
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      const child = {
        stdout,
        stderr: stderrStream,
        stdin: { end() {} },
        terminate() {},
        done,
      }
      setImmediate(() => {
        for (const chunk of chunks) stdout.emit('data', Buffer.from(chunk))
        if (stderr !== '') stderrStream.emit('data', Buffer.from(stderr))
        resolveDone({ exitCode, signal })
      })
      return child
    },
  }
  if (resolveExecutable !== undefined) {
    service.resolveExecutable = async () => {
      if (resolveExecutable instanceof Error) throw resolveExecutable
      return resolveExecutable
    }
  }
  return service
}

/**
 * Minimal stream-json CLI stand-in: records stdin lines, asks for credit
 * approval (Skill) then an interactive question, and reports the result once
 * both control requests were answered.
 */
function fakeStreamJsonSubprocess() {
  const stdout = new EventEmitter()
  const stderr = new EventEmitter()
  const sent = []
  let buffer = ''
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const emit = (event) => stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n'))
  const stdin = {
    write(chunk) {
      buffer += String(chunk)
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        const message = JSON.parse(line)
        sent.push(message)
        if (message.type === 'user') {
          setImmediate(() => {
            emit({ type: 'system', subtype: 'init', session_id: 'session-1' })
            emit({ type: 'control_request', request_id: 'perm_1', request: {
              subtype: 'can_use_tool', tool_name: 'Skill', input: { skill: 'ai-photo' }, tool_use_id: 'tool-1',
            } })
          })
        } else if (message.type === 'control_response' && message.response?.request_id === 'perm_1') {
          setImmediate(() => emit({ type: 'control_request', request_id: 'perm_2', request: {
            subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [] }, tool_use_id: 'tool-2',
          } }))
        } else if (message.type === 'control_response' && message.response?.request_id === 'perm_2') {
          setImmediate(() => emit({ type: 'result', subtype: 'success', session_id: 'session-1', result: '完成' }))
        }
      }
    },
    end() { resolveDone({ exitCode: 0, signal: null }) },
  }
  const child = { stdout, stderr, stdin, terminate() {}, done }
  const service = { spawn(spec) { service.spec = spec; return child } }
  return { service, sent }
}

function makeContext() {
  const state = { subprocess: undefined, tool: undefined }
  const ctx = {
    get: (name) => (name === 'subprocess' ? state.subprocess : undefined),
    tools: { register(tool) { state.tool = tool } },
  }
  return { state, ctx }
}

function loadIndexTool() {
  const { state, ctx } = makeContext()
  indexModule.apply(ctx)
  assert.ok(state.tool, 'index.js should register conductor_dispatch')
  return { state, tool: state.tool }
}

function loadDynamicTool() {
  const source = readFileSync(join(ROOT, 'conductor-dynamic.js'), 'utf8')
  const harness = {
    defineTool: (tool) => tool,
    registerTool: (_ctx, tool) => { harness.tool = tool },
  }
  // The dynamic plugin ships as a function body that returns the plugin.
  const plugin = new Function('harness', source)(harness)
  const { state, ctx } = makeContext()
  plugin.apply(ctx)
  assert.ok(harness.tool, 'conductor-dynamic.js should register conductor_dispatch')
  return { state, tool: harness.tool }
}

async function dispatch({ state, tool }, payload, opts = {}) {
  state.subprocess = fakeSubprocess(chunkify(payload), opts)
  return tool.execute(
    { agent: 'codex', task: 'review the patch' },
    { agent: {}, signal: undefined },
  )
}

const EXEC = { agent: {}, signal: undefined }

function runTool(loader, payload, opts = {}, args = { agent: 'codex', task: 'review the patch' }) {
  const { state, tool } = loader()
  state.subprocess = fakeSubprocess(chunkify(payload), opts)
  return tool.execute(args, EXEC)
}

const LONG_MARKER = '\nFINAL ANSWER: implementation complete. Tests: 42 passed.'

function longTranscript() {
  return 'HEAD: first line of the transcript\n' + 'x'.repeat(300_000) + LONG_MARKER
}

function assertLongTranscriptPreserved(output, payload) {
  const omitted = payload.length - HEAD_CHARS - TAIL_CHARS
  assert.ok(output.startsWith(payload.slice(0, HEAD_CHARS)), 'head must be kept')
  assert.ok(output.endsWith(payload.slice(-TAIL_CHARS)), 'true tail must be kept')
  assert.ok(output.includes('FINAL ANSWER'), 'the CLI’s final answer must survive')
  assert.ok(output.includes('output truncated'), 'elision marker must be present')
  assert.ok(output.includes(`已省略中间 ${omitted} 字符`), 'omitted count must use the true total')
  assert.ok(output.length <= MAX_OUTPUT_CHARS + 120, `clipped result too long: ${output.length}`)
}

for (const [label, loader] of LOADERS) {
  test(`${label}: dispatch honors the default and both long-task deadlines, returning partial output on timeout`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const [option, minutes] of [[{}, 30], [{ timeoutMinutes: 60 }, 60], [{ timeoutMinutes: 120 }, 120]]) {
      const { state, tool } = loader()
      const stdout = new EventEmitter()
      const stderr = new EventEmitter()
      let terminated = false
      state.subprocess = {
        spawn: () => ({
          stdout, stderr, done: new Promise(() => {}),
          terminate() { terminated = true },
        }),
      }
      assert.ok(tool.timeoutMs > 120 * 60_000)
      const run = tool.execute({ agent: 'codex', task: 't', ...option }, EXEC)
      const rejection = assert.rejects(run, (error) => {
        assert.match(error.message, new RegExp(`超时（${minutes} 分钟）`))
        assert.match(error.message, /partial stdout/)
        assert.match(error.message, /partial stderr/)
        return true
      })
      await new Promise((resolve) => setImmediate(resolve))
      stdout.emit('data', 'partial stdout')
      stderr.emit('data', 'partial stderr')
      t.mock.timers.tick(minutes * 60_000 - 1)
      assert.equal(terminated, false)
      t.mock.timers.tick(1)
      await rejection
      assert.equal(terminated, true)
    }
  })

  test(`${label}: invalid timeout is rejected before dispatch`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess([])
    await assert.rejects(tool.execute({ agent: 'codex', task: 't', timeoutMinutes: 45 }, EXEC), /timeoutMinutes/)
    assert.equal(state.subprocess.spec, undefined)
  })

  test(`${label}: Oh My Pi dry-run and dispatch use print mode with a single prompt argument`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(['answer'], { resolveExecutable: '/fake/bin/omp' })
    const args = { agent: 'omp', task: 'Review this patch\nand report findings', timeoutMinutes: 60 }
    const plan = await tool.execute({ ...args, dryRun: true }, EXEC)
    assert.match(plan, /Oh My Pi/)
    assert.match(plan, /60 分钟/)
    assert.equal(state.subprocess.spec, undefined)
    assert.equal(await tool.execute(args, EXEC), 'answer')
    assert.deepEqual(state.subprocess.spec.argv, ['/fake/bin/omp', '-p', args.task])
  })

  test(`${label}: cancellation during executable resolution does not start a process`, async () => {
    const { state, tool } = loader()
    const controller = new AbortController()
    let resolveExecutable
    let spawned = false
    state.subprocess = {
      resolveExecutable: () => new Promise((resolve) => { resolveExecutable = resolve }),
      spawn() { spawned = true },
    }
    const result = tool.execute({ agent: 'codex', task: 't' }, { signal: controller.signal })
    controller.abort()
    resolveExecutable('/bin/codex')
    await assert.rejects(result, /已取消/)
    assert.equal(spawned, false)
  })

  test(`${label}: successful dispatch removes its abort listener`, async () => {
    const { state, tool } = loader()
    const controller = new AbortController()
    state.subprocess = fakeSubprocess(['done'])
    await tool.execute({ agent: 'codex', task: 't' }, { signal: controller.signal })
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  test(`${label}: cancellation of a running process terminates it and rejects`, async () => {
    const { state, tool } = loader()
    const controller = new AbortController()
    let terminated = false
    state.subprocess = {
      spawn() {
        return {
          stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end() {} },
          terminate() { terminated = true }, done: new Promise(() => {}),
        }
      },
    }
    const result = tool.execute({ agent: 'codex', task: 't' }, { signal: controller.signal })
    // Allow the asynchronous executable-resolution step to complete.
    await new Promise((resolve) => setImmediate(resolve))
    controller.abort()
    await assert.rejects(result, /已取消/)
    assert.equal(terminated, true)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
  })

  test(`${label}: a process killed by a signal is reported as terminated`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(chunkify('partial output'), { exitCode: null, signal: 'SIGKILL' })
    await assert.rejects(
      tool.execute({ agent: 'codex', task: 't' }, { agent: {}, signal: undefined }),
      /被信号 SIGKILL 终止/,
    )
  })

  test(`${label}: long output keeps the true tail instead of the middle`, async () => {
    const payload = longTranscript()
    assertLongTranscriptPreserved(await dispatch(loader(), payload), payload)
  })

  test(`${label}: output under the cap is returned in full`, async () => {
    const payload = 'line one\nline two\n' + 'y'.repeat(15_000)
    assert.equal(await dispatch(loader(), payload), payload)
  })

  test(`${label}: output exactly at the cap is not clipped`, async () => {
    const payload = 'z'.repeat(MAX_OUTPUT_CHARS)
    const output = await dispatch(loader(), payload)
    assert.equal(output.length, MAX_OUTPUT_CHARS)
    assert.ok(!output.includes('output truncated'))
  })

  test(`${label}: exit-code errors still surface stderr with huge stdout`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(chunkify('x'.repeat(200_000)), {
      exitCode: 1,
      stderr: 'boom: not logged in',
    })
    await assert.rejects(
      tool.execute({ agent: 'codex', task: 't' }, EXEC),
      /退出码 1：boom: not logged in/,
    )
  })

  test(`${label}: whitespace-only stderr falls back to stdout in the error`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(chunkify('REAL STDOUT ERROR: quota exhausted'), {
      exitCode: 3,
      stderr: ' \n\t\n',
    })
    await assert.rejects(
      tool.execute({ agent: 'codex', task: 't' }, EXEC),
      /退出码 3：REAL STDOUT ERROR: quota exhausted/,
    )
  })

  test(`${label}: long stderr keeps the real trailing error`, async () => {
    const { state, tool } = loader()
    const warnings = 'warning: deprecated flag\n'.repeat(1_000)
    state.subprocess = fakeSubprocess(chunkify('x'), {
      exitCode: 2,
      stderr: warnings + 'REAL ERROR: auth expired\n',
    })
    await assert.rejects(tool.execute({ agent: 'codex', task: 't' }, EXEC), (error) => {
      assert.match(error.message, /退出码 2/)
      assert.match(error.message, /REAL ERROR: auth expired/, 'the trailing error must survive')
      assert.match(error.message, /…/, 'long diagnostics are elided in the middle')
      return true
    })
  })

  test(`${label}: host-resolved executable is used for spawn`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(chunkify('done'), {
      resolveExecutable: '/opt/shims/claude-code',
    })
    const output = await tool.execute({ agent: 'claude-code', task: 'hello' }, EXEC)
    assert.equal(output, 'done')
    assert.equal(state.subprocess.spec.argv[0], '/opt/shims/claude-code')
    assert.equal(state.subprocess.spec.argv[1], '-p')
    assert.deepEqual(state.subprocess.spec.stdio.stdin, { data: 'hello' })
  })

  test(`${label}: dry-run previews the host-resolved executable`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess([], { resolveExecutable: '/opt/shims/claude-code' })
    const preview = await tool.execute(
      { agent: 'claude-code', task: 'hello', dryRun: true },
      EXEC,
    )
    assert.ok(preview.includes('/opt/shims/claude-code'), preview)
  })

  test(`${label}: unresolved executable reports the install hint`, async () => {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess([], { resolveExecutable: new Error('not found on PATH') })
    await assert.rejects(
      tool.execute({ agent: 'codex', task: 't' }, EXEC),
      /Codex 未安装（或不在 PATH）/,
    )
  })

  test(`${label}: CONDUCTOR_CODEX_MODEL is inserted before the task`, async () => {
    const previous = process.env.CONDUCTOR_CODEX_MODEL
    process.env.CONDUCTOR_CODEX_MODEL = 'gpt-5-codex'
    try {
      const { state, tool } = loader()
      state.subprocess = fakeSubprocess(chunkify('done'))
      await tool.execute({ agent: 'codex', task: 'do the thing' }, EXEC)
      assert.deepEqual(
        state.subprocess.spec.argv.slice(0, 6),
        ['codex', 'exec', '-m', 'gpt-5-codex', '--skip-git-repo-check', '-'],
      )
    } finally {
      if (previous === undefined) delete process.env.CONDUCTOR_CODEX_MODEL
      else process.env.CONDUCTOR_CODEX_MODEL = previous
    }
  })

  test(`${label}: clipping never splits a surrogate pair`, async () => {
    const emoji = '😀'
    const payload = 'a'.repeat(HEAD_CHARS - 1) + emoji
      + 'b'.repeat(200_000)
      + emoji + 'c'.repeat(TAIL_CHARS - 1)
    const output = await dispatch(loader(), payload)
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(output), 'no lone high surrogate')
    assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(output), 'no lone low surrogate')
    assert.ok(output.endsWith(payload.slice(-(TAIL_CHARS - 1))), 'tail after the dropped half is kept')
  })
}

for (const [label, loader] of LOADERS) test(label + ': WorkBuddy AI detects the bundled CLI under the desktop install root', async () => {
  const root = mkdtempSync(join(testHome, 'wb-ai-'))
  const script = join(root, 'versions', '5.12.5', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, '#!/usr/bin/env node\n')
  const previous = process.env.WORKBUDDY_AI_HOME
  const previousConfig = process.env.WORKBUDDY_CONFIG_DIR
  process.env.WORKBUDDY_AI_HOME = root
  process.env.WORKBUDDY_CONFIG_DIR = join(root, 'config')
  try {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(['ok'])
    const plan = await tool.execute({ agent: 'workbuddy-ai', task: 'hello', dryRun: true }, EXEC)
    assert.ok(plan.includes(script), plan)
    const task = 'large task\nline two'
    assert.equal(await tool.execute({ agent: 'workbuddy-ai', task }, EXEC), 'ok')
    assert.equal(state.subprocess.spec.argv.at(-1), '-p')
    assert.equal(state.subprocess.spec.argv.at(-2), script)
    const env = state.subprocess.spec.env
    assert.equal(env.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1')
    assert.equal(env.CODEBUDDY_CREDENTIALS_IN_MEMORY, '0')
    const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
    assert.ok(env[homeKey].endsWith(join('.dsh', 'conductor-workbuddy-ai-home')), 'CLI auth store is isolated')
    assert.deepEqual(state.subprocess.spec.stdio.stdin, { data: task })
  } finally {
    if (previous === undefined) delete process.env.WORKBUDDY_AI_HOME
    else process.env.WORKBUDDY_AI_HOME = previous
    if (previousConfig === undefined) delete process.env.WORKBUDDY_CONFIG_DIR
    else process.env.WORKBUDDY_CONFIG_DIR = previousConfig
  }
})

for (const [label, loader] of LOADERS) test(label + ': WorkBuddy AI surfaces the login hint when the bundled CLI exits 0 without a reply', async () => {
  const root = mkdtempSync(join(testHome, 'wb-ai-auth-'))
  const script = join(root, 'versions', '5.12.5', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, '#!/usr/bin/env node\n')
  const previous = process.env.WORKBUDDY_AI_HOME
  process.env.WORKBUDDY_AI_HOME = root
  try {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess([], {
      stderr: 'Authentication required. Please use /login command to sign in to your account\n',
    })
    await assert.rejects(
      tool.execute({ agent: 'workbuddy-ai', task: 'hello' }, EXEC),
      /WorkBuddy AI 尚未登录/,
    )
  } finally {
    if (previous === undefined) delete process.env.WORKBUDDY_AI_HOME
    else process.env.WORKBUDDY_AI_HOME = previous
  }
})

for (const [label, loader] of LOADERS) test(label + ': WorkBuddy AI opens the browser login flow and retries once after login', async () => {
  const root = mkdtempSync(join(testHome, 'wb-ai-login-'))
  const script = join(root, 'versions', '5.12.5', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, '#!/usr/bin/env node\n')
  const authDir = process.platform === 'darwin'
    ? join(root, '.dsh', 'conductor-workbuddy-ai-home', 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : process.platform === 'win32'
      ? join(root, '.dsh', 'conductor-workbuddy-ai-home', 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      : join(root, '.dsh', 'conductor-workbuddy-ai-home', '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
  mkdirSync(authDir, { recursive: true })
  const authFile = join(authDir, 'workbuddy-desktop-ai.info')
  writeFileSync(authFile, JSON.stringify({ auth: { accessToken: { $wbEncrypted: 1, envelope: 'old' } } }))
  const previous = {
    WORKBUDDY_AI_HOME: process.env.WORKBUDDY_AI_HOME,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR,
    CONDUCTOR_WORKBUDDY_AI_LOGIN_NO_BROWSER: process.env.CONDUCTOR_WORKBUDDY_AI_LOGIN_NO_BROWSER,
  }
  delete process.env.CODEBUDDY_CONFIG_DIR
  process.env.WORKBUDDY_AI_HOME = root
  process.env.USERPROFILE = root
  process.env.HOME = root
  process.env.CONDUCTOR_WORKBUDDY_AI_LOGIN_NO_BROWSER = '1'
  mkdirSync(join(root, '.codebuddy'), { recursive: true })
  const requests = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      requests.push({ url: req.url, method: req.method, auth: req.headers.authorization, body })
      if (req.method === 'POST' && req.url === '/api/v1/auth/account/login') {
        writeFileSync(authFile, JSON.stringify({ auth: { accessToken: 'plain-token-from-login' } }))
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ data: { success: true, authUrl: 'https://www.workbuddy.ai/login?state=test' } }))
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { state, tool } = loader()
    const calls = []
    const makeChild = (chunks, { stderr = '' } = {}) => {
      const stdout = new EventEmitter()
      const stderrStream = new EventEmitter()
      const done = new Promise((resolve) => {
        setImmediate(() => {
          for (const chunk of chunks) stdout.emit('data', Buffer.from(chunk))
          if (stderr) stderrStream.emit('data', Buffer.from(stderr))
          resolve({ exitCode: 0, signal: null })
        })
      })
      return { stdout, stderr: stderrStream, stdin: { end() {} }, terminate() {}, done }
    }
    state.subprocess = {
      spawn(spec) {
        calls.push(spec)
        if (spec.argv.includes('--serve')) {
          const child = { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { end() {} }, terminate() {}, done: new Promise(() => {}) }
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from(`\n  CodeBuddy Code HTTP Server\n\n  Endpoint    http://127.0.0.1:${port}\n  Password    secret-pass\n`))
          })
          return child
        }
        const runs = calls.filter((call) => !call.argv.includes('--serve')).length
        if (runs === 1) return makeChild([], { stderr: 'Authentication required. Please use /login command to sign in to your account\n' })
        return makeChild(['ok'])
      },
    }
    assert.equal(await tool.execute({ agent: 'workbuddy-ai', task: 'hello' }, EXEC), 'ok')
    const normal = calls.filter((call) => !call.argv.includes('--serve'))
    const serve = calls.filter((call) => call.argv.includes('--serve'))
    assert.equal(normal.length, 2, 'dispatch retried once after login')
    assert.equal(serve.length, 1, 'one temporary login server started')
    assert.deepEqual(serve[0].argv.slice(-5), ['--serve', '--port', '0', '--host', '127.0.0.1'])
    assert.equal(serve[0].env.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1')
    const cliHome = join(root, '.dsh', 'conductor-workbuddy-ai-home')
    assert.equal(process.platform === 'win32' ? serve[0].env.USERPROFILE : serve[0].env.HOME, cliHome, 'CLI auth store is isolated from the desktop app')
    assert.equal(serve[0].env.CODEBUDDY_CONFIG_DIR, join(root, '.codebuddy'), 'CLI keeps the real config dir')
    assert.equal(process.platform === 'win32' ? normal[0].env.USERPROFILE : normal[0].env.HOME, cliHome, 'dispatch also uses the isolated home')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/api/v1/auth/account/login')
    assert.equal(requests[0].auth, 'Bearer secret-pass')
  } finally {
    await new Promise((resolve) => server.close(resolve))
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

for (const [label, loader] of LOADERS) test(label + ': WorkBuddy AI CLI Bots with credits enabled auto-approve credit requests over stream-json', async () => {
  const root = mkdtempSync(join(testHome, 'wb-ai-credits-'))
  const script = join(root, 'versions', '5.12.5', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, '#!/usr/bin/env node\n')
  const previous = process.env.WORKBUDDY_AI_HOME
  process.env.WORKBUDDY_AI_HOME = root
  try {
    const { state, tool } = loader()
    const fake = fakeStreamJsonSubprocess()
    state.subprocess = fake.service
    const status = []
    let saved
    const result = await tool.execute({ agent: 'workbuddy-ai', task: '生成一张图片' }, EXEC, {
      connection: { id: 'c1', agentId: 'workbuddy-ai', allowCredits: true, timeoutMinutes: 30 },
      cwd: root, onSession(id) { saved = id }, progress: text => status.push(text),
    })
    assert.equal(result, '完成')
    assert.equal(saved, 'session-1')
    assert.ok(status.includes('思考中'))
    const argv = state.subprocess.spec.argv
    assert.deepEqual(argv.slice(-5), ['--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose'])
    assert.equal(state.subprocess.spec.stdio.stdin, 'pipe', 'stream-json keeps stdin open for control responses')
    assert.deepEqual(fake.sent[0], { type: 'control_request', request_id: 'init_1', request: { subtype: 'initialize' } })
    assert.equal(fake.sent[1].type, 'user')
    assert.equal(fake.sent[1].message.content[0].text, '生成一张图片')
    const skillReply = fake.sent.find(line => line.response?.request_id === 'perm_1')
    assert.equal(skillReply.type, 'control_response')
    assert.equal(skillReply.response.subtype, 'success')
    assert.equal(skillReply.response.response.allowed, true, 'credit requests are approved when the connection allows credits')
    const questionReply = fake.sent.find(line => line.response?.request_id === 'perm_2')
    assert.equal(questionReply.response.response.allowed, false, 'non-credit requests are denied instead of hanging')
    assert.match(questionReply.response.response.reason, /无法弹出交互确认/)
  } finally {
    if (previous === undefined) delete process.env.WORKBUDDY_AI_HOME
    else process.env.WORKBUDDY_AI_HOME = previous
  }
})

for (const [label, loader] of LOADERS) test(label + ': WorkBuddy AI CLI Bots without credits stay on the plain -p path', async () => {
  const root = mkdtempSync(join(testHome, 'wb-ai-nocredits-'))
  const script = join(root, 'versions', '5.12.5', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, '#!/usr/bin/env node\n')
  const previous = process.env.WORKBUDDY_AI_HOME
  process.env.WORKBUDDY_AI_HOME = root
  try {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(['denied'])
    const task = '生成一张图片'
    assert.equal(await tool.execute({ agent: 'workbuddy-ai', task }, EXEC, {
      connection: { id: 'c1', agentId: 'workbuddy-ai', allowCredits: false, timeoutMinutes: 30 }, cwd: root,
    }), 'denied')
    assert.equal(state.subprocess.spec.argv.at(-1), '-p')
    assert.ok(!state.subprocess.spec.argv.includes('stream-json'))
    assert.deepEqual(state.subprocess.spec.stdio.stdin, { data: task })
  } finally {
    if (previous === undefined) delete process.env.WORKBUDDY_AI_HOME
    else process.env.WORKBUDDY_AI_HOME = previous
  }
})

for (const [label, loader] of LOADERS) test(label + ': CLI Bot model and reasoning options become Codex flags', async () => {
  const { state, tool } = loader()
  const events = [
    { type: 'thread.started', thread_id: 'opt-1' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } },
  ]
  state.subprocess = fakeSubprocess(chunkify(events.map(e => JSON.stringify(e)).join('\n')))
  const result = await tool.execute({ agent: 'codex', task: 'hi' }, EXEC, {
    connection: { model: 'gpt-6.3-astra', reasoningEffort: 'high' },
  })
  assert.equal(result, 'ok')
  assert.deepEqual(state.subprocess.spec.argv,
    ['codex', 'exec', '-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort=high', '--skip-git-repo-check', '--json', '-'])
})

for (const [label, loader] of LOADERS) test(label + ': CLI Bot model and reasoning options become Claude flags', async () => {
  const { state, tool } = loader()
  state.subprocess = fakeSubprocess(['{"type":"system","subtype":"init","session_id":"claude-1"}\n', '{"type":"result","result":"ok"}\n'])
  let saved
  const result = await tool.execute({ agent: 'claude-code', task: 'hi' }, EXEC, {
    connection: { model: 'opus', reasoningEffort: 'high' }, onSession(id) { saved = id },
  })
  assert.equal(result, 'ok')
  assert.equal(saved, 'claude-1')
  assert.deepEqual(state.subprocess.spec.argv,
    ['claude', '-p', '--verbose', '--output-format', 'stream-json', '--model', 'opus', '--effort', 'high'])
  state.subprocess = fakeSubprocess(['{"type":"result","result":"ok"}'])
  await tool.execute({ agent: 'claude-code', task: 'again' }, EXEC, {
    connection: { model: 'opus', reasoningEffort: 'low' }, sessionId: 'claude-1',
  })
  assert.deepEqual(state.subprocess.spec.argv,
    ['claude', '-p', '--verbose', '--output-format', 'stream-json', '--model', 'opus', '--effort', 'low', '--resume', 'claude-1'])
})

for (const [label, loader] of LOADERS) test(label + ': CLI Bot model and reasoning options become WorkBuddy AI flags', async () => {
  const root = mkdtempSync(join(testHome, 'wb-ai-options-'))
  const script = join(root, 'versions', '5.12.5', 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy')
  mkdirSync(dirname(script), { recursive: true })
  writeFileSync(script, '#!/usr/bin/env node\n')
  const previous = process.env.WORKBUDDY_AI_HOME
  process.env.WORKBUDDY_AI_HOME = root
  try {
    const { state, tool } = loader()
    state.subprocess = fakeSubprocess(['ok'])
    assert.equal(await tool.execute({ agent: 'workbuddy-ai', task: 'hi' }, EXEC, {
      connection: { id: 'c1', agentId: 'workbuddy-ai', allowCredits: false, model: 'auto', reasoningEffort: 'high', timeoutMinutes: 30 },
      cwd: root,
    }), 'ok')
    assert.deepEqual(state.subprocess.spec.argv.slice(-5), ['-p', '--model', 'auto', '--effort', 'high'])
    assert.deepEqual(state.subprocess.spec.stdio.stdin, { data: 'hi' })
    const fake = fakeStreamJsonSubprocess()
    state.subprocess = fake.service
    assert.equal(await tool.execute({ agent: 'workbuddy-ai', task: '生成一张图片' }, EXEC, {
      connection: { id: 'c1', agentId: 'workbuddy-ai', allowCredits: true, model: 'auto', reasoningEffort: 'low', timeoutMinutes: 30 },
      cwd: root,
    }), '完成')
    const argv = state.subprocess.spec.argv
    assert.deepEqual(argv.slice(-4), ['--model', 'auto', '--effort', 'low'])
    assert.ok(argv.includes('stream-json'))
    assert.equal(argv[argv.length - 5], '--verbose')
  } finally {
    if (previous === undefined) delete process.env.WORKBUDDY_AI_HOME
    else process.env.WORKBUDDY_AI_HOME = previous
  }
})

test('Codex resumes the exact thread, sends long prompts via stdin and separates progress from the answer', async () => {
  const { state, tool } = loadIndexTool()
  const events = [
    { type: 'thread.started', thread_id: 'abc-123' },
    { type: 'turn.started' },
    { type: 'item.started', item: { type: 'command_execution', command: 'private' } },
    { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'demo.js' }] } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
  ]
  state.subprocess = fakeSubprocess(chunkify(events.map(e => JSON.stringify(e)).join('\n'), 7))
  const task = '长文本 &'.repeat(10000)
  const status = []
  let saved
  const result = await tool.execute({ agent: 'codex', task }, EXEC, {
    connection: { model: 'test' }, sessionId: 'abc-123', onSession(id) { saved = id }, progress: text => status.push(text),
  })
  assert.deepEqual(state.subprocess.spec.argv, ['codex', 'exec', 'resume', '-m', 'test', '--skip-git-repo-check', '--json', 'abc-123', '-'])
  assert.deepEqual(state.subprocess.spec.stdio.stdin, { data: task })
  assert.equal(saved, 'abc-123')
  assert.deepEqual(status, ['思考中', '调用工具 · 命令行', '文件变更 · demo.js'])
  assert.equal(result, 'done')
})

test('Claude Code captures session IDs and only returns the final result', async () => {
  const { state, tool } = loadIndexTool()
  state.subprocess = fakeSubprocess([
    '{"type":"system","subtype":"init","session_id":"new-id"}\n',
    '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"private"},{"type":"tool_use","name":"Edit","input":{"file_path":"a.js"}}]}}\n',
    '{"type":"result","result":"ok"}\n',
  ])
  const status = []
  let saved
  const args = { agent: 'claude-code', task: 'hi' }
  const result = await tool.execute(args, EXEC, { connection: {}, onSession(id) { saved = id }, progress: text => status.push(text) })
  assert.equal(result, 'ok')
  assert.equal(saved, 'new-id')
  assert.deepEqual(status, ['思考中', '请求修改文件 · a.js'])
  state.subprocess = fakeSubprocess(['{"type":"result","is_error":true,"result":"failed"}'])
  await assert.rejects(tool.execute(args, EXEC, { connection: {}, sessionId: saved }), /failed/)
  assert.deepEqual(state.subprocess.spec.argv.slice(-2), ['--resume', 'new-id'])
})

for (const [label, loader] of LOADERS) test(label + ' resolves npm script and exe shims without cmd.exe', { skip: process.platform !== 'win32' }, async () => {
  const { state, tool } = loader()
  const dir = mkdtempSync(join(testHome, 'npm prefix '))
  mkdirSync(join(dir, 'node_modules'))
  const shim = join(dir, 'fake.cmd')
  for (const file of ['app.mjs', 'app.exe']) {
    const entry = join(dir, 'node_modules', file)
    writeFileSync(entry, '')
    writeFileSync(shim, '"%dp0%\\node_modules\\' + file + '" %*\r\n')
    state.subprocess = fakeSubprocess(['ok'])
    state.subprocess.resolveExecutable = async name => name === 'node.exe' ? process.execPath : shim
    await tool.execute({ agent: 'omp', task: 'hi & bye' }, EXEC)
    assert.deepEqual(state.subprocess.spec.argv, [...(file.endsWith('exe') ? [] : [process.execPath]), entry, '-p', 'hi & bye'])
  }
})

test('every CLI delivers the task exactly once through the configured input in both plugins', async () => {
  const { agents } = JSON.parse(readFileSync(join(ROOT, 'skills/conductor/scripts/dispatch.json'), 'utf8'))
  assert.equal(new Set(agents.map(agent => agent.id)).size, agents.length)
  const task = '测试 $& {task}\nsecond line'
  for (const [, loader] of LOADERS) {
    const { state, tool } = loader()
    for (const agent of agents) {
      state.subprocess = fakeSubprocess(['ok'])
      await tool.execute({ agent: agent.id, task }, EXEC)
      const { argv, stdio } = state.subprocess.spec
      if (agent.detect) {
        assert.equal(argv.at(-1), '-p')
        assert.ok(argv.length >= 3, 'detected CLI launches through its runtime')
      } else {
        assert.equal(argv[0], agent.argv[0])
      }
      assert.deepEqual(argv.filter(arg => arg.includes(task)), agent.stdin ? [] : [task], agent.id)
      assert.deepEqual(stdio.stdin, agent.stdin ? { data: task } : 'pipe', agent.id)
    }
  }
})
