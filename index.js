/**
 * dsh-super-conductor (host half, bundle form).
 *
 * Two surfaces share one package:
 *   1. the `conductor_dispatch` tool — dispatch a self-contained task to one of
 *      the supported external agent CLIs and bring the result back into the conversation;
 *   2. the 大肥鱼指挥官 panel (client.js) — group chats, Bot management and
 *      CLI dispatch controls, served over the authenticated
 *      `/conductor` prefix route.
 *
 * The route is registered lazily through `ctx.inject(['webServer', 'connection'], ...)` so
 * headless CLI profiles without a web server still load the tool normally. DSH 0.2.3+
 * additionally requires the `connection.authentication` service, which older hosts
 * (such as 0.2.2-rc.5) do not provide.
 */
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRunStore, normalizeHistoryLimit } from './conductor-store.js'
import { createGroupStore } from './conductor-groups.js'
import { createLeadDelivery } from './conductor-lead.js'
import { createBotFactory, getBotCatalog } from './conductor-bots.js'
import { PROVIDER_LOGO_IDS, providerLogoSpec, providerSvgXml } from './vendor/ds-bot/provider-logo-data.js'
import { createNativeGroups } from './conductor-native.js'
import { readCliOptions } from './conductor-cli-options.js'
import { createGroupBridge } from './conductor-bridge.js'

import { createDispatcher } from './conductor-dispatch.js'
import config from './skills/conductor/scripts/dispatch.json' with { type: 'json' }

export const name = 'dsh-super-conductor'
export const inject = ['tools', 'subprocess']

const { agents: AGENTS, timeoutMinutes: DISPATCH_TIMEOUT_MINUTES } = config
const { createTool, probeAgentAvailability, resolveWindowsShimNative, MAX_DISPATCH_MS } = createDispatcher(config)
export { resolveWindowsShimNative }

const CONDUCTOR_PREFIX = '/conductor'
const SETTINGS_FILE = 'conductor-crew.json'
// Allow 200 retained records with both output tails, including JSON escaping.
const MAX_SETTINGS_BYTES = 16_000_000
const ASSETS = Object.freeze({
  '/assets/crew-atlas.webp': 'crew-atlas.webp',
  '/assets/captain.webp': 'captain.webp',
  '/assets/models/chibi.webp': 'models/chibi.webp',
})
const CLIENT_MODULES = Object.freeze({
  '/conductor-recipients.js': new URL('./conductor-recipients.js', import.meta.url),
  '/vendor/ds-bot/mentions.js': new URL('./vendor/ds-bot/mentions.js', import.meta.url),
})

function readPackageVersion() {
  try {
    const parsed = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    return typeof parsed?.version === 'string' && parsed.version !== '' ? parsed.version : '0.6.0'
  } catch {
    return '0.6.0'
  }
}

const PACKAGE_VERSION = readPackageVersion()

function settingsPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, SETTINGS_FILE)
}

function readSettings() {
  try {
    const file = settingsPath()
    if (statSync(file).size > MAX_SETTINGS_BYTES) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const historyLimit = normalizeHistoryLimit(parsed?.historyLimit)
    return {
      ...(historyLimit === null ? {} : { historyLimit }),
      ...(Array.isArray(parsed?.history) ? { history: parsed.history } : {}),
    }
  } catch {
    return {}
  }
}

function writeSettings(settings) {
  let temporary
  try {
    const file = settingsPath()
    mkdirSync(dirname(file), { recursive: true })
    const body = `${JSON.stringify({ historyLimit: settings.historyLimit, history: settings.history ?? [] }, null, 2)}\n`
    temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  } catch (error) {
    if (temporary) { try { unlinkSync(temporary) } catch { /* no temporary file */ } }
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[conductor] crew settings write skipped: ${message}`)
  }
}

/**
 * Read the persisted group registry. Groups are the ledger (see
 * docs/PLAN-commander.md §4.5): task cards and members must survive a restart,
 * chat bubbles are a view. Corrupt or oversized files degrade to an empty
 * registry instead of failing the host.
 */
function readGroups() {
  try {
    const file = groupsPath()
    if (statSync(file).size > 4_000_000) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Atomically persist the group registry with owner-only permissions. */
function writeGroups(state) {
  let temporary
  try {
    const file = groupsPath()
    mkdirSync(dirname(file), { recursive: true })
    const body = `${JSON.stringify(state, null, 2)}\n`
    temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(temporary, file)
  } catch (error) {
    if (temporary) { try { unlinkSync(temporary) } catch { /* no temporary file */ } }
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[conductor] group registry write skipped: ${detail}`)
  }
}

function groupsPath() {
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'conductor-groups.json')
}

/* ------------------------------------------------------------------ */
/* Update check (startup banner)                                       */
/* ------------------------------------------------------------------ */

const UPDATE_REPO = 'xwl90de/dsh-super-conductor'
const UPDATE_SOURCE = 'github:' + UPDATE_REPO
const UPDATE_CACHE_MS = 10 * 60_000
const UPDATE_FAILURE_CACHE_MS = 60_000
const UPDATE_TIMEOUT_MS = 12_000
const UPDATE_NOTES_CHARS = 4_000

/** Parse `v1.2.3`, `1.2.3-beta.1` into comparable parts; null when not semver. */
function parseVersion(value) {
  if (typeof value !== 'string') return null
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value.trim())
  if (!match) return null
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

/** Semver comparison: 1 when a > b, -1 when a < b, 0 when equal, null when unparsable. */
export function compareVersions(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return null
  for (let index = 0; index < 3; index += 1) {
    if (left.numbers[index] !== right.numbers[index]) return left.numbers[index] > right.numbers[index] ? 1 : -1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  // A release outranks any prerelease of the same core version.
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const x = left.prerelease[index]
    const y = right.prerelease[index]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xNumeric = /^\d+$/.test(x)
    const yNumeric = /^\d+$/.test(y)
    if (xNumeric && yNumeric) return Number(x) > Number(y) ? 1 : -1
    if (xNumeric) return -1
    if (yNumeric) return 1
    return x > y ? 1 : -1
  }
  return 0
}

/**
 * Query GitHub Releases with an ETag and a short in-memory cache so the
 * panel can poll freely. Network failures degrade to `{ ok: false }` instead
 * of breaking the UI, and never throw out of `check()`.
 */
export function createUpdateChecker({
  version,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  cacheMs = UPDATE_CACHE_MS,
  failureCacheMs = UPDATE_FAILURE_CACHE_MS,
  timeoutMs = UPDATE_TIMEOUT_MS,
  githubUrl = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`,
  releaseUrl = `https://github.com/${UPDATE_REPO}/releases`,
} = {}) {
  let cache = null
  let inflight = null

  let etag
  let release
  async function request(url, conditional = false) {
    const headers = { accept: 'application/vnd.github+json', 'user-agent': name + '/' + version }
    if (conditional && etag) headers['if-none-match'] = etag
    const response = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    if (conditional && response.status === 304 && release) return release
    if (!response.ok) throw Error('GitHub HTTP ' + response.status)
    const data = await response.json()
    if (conditional) {
      etag = response.headers?.get('etag')
      release = data
    }
    return data
  }

  async function fromGithub() {
    const data = await request(githubUrl, true)
    const tag = data?.tag_name
    if (data?.draft || data?.prerelease || typeof tag !== 'string' || !/^v?\d+\.\d+\.\d+$/.test(tag)) {
      throw Error('GitHub: no stable release')
    }
    return {
      source: 'github', latest: tag.replace(/^v/, ''),
      url: releaseUrl + '/tag/' + tag,
      publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
      notes: typeof data.body === 'string' ? data.body.slice(0, UPDATE_NOTES_CHARS) : '',
    }
  }

  async function target(latest) {
    const current = await check({ refresh: true })
    if (!current.hasUpdate || current.latest !== latest) throw Error('Release changed')
    const api = 'https://api.github.com/repos/' + UPDATE_REPO
    const tag = current.url.split('/').pop()
    let { object } = await request(api + '/git/ref/tags/' + tag)
    const valid = sha => typeof sha === 'string' && /^[a-f0-9]{40}$/.test(sha)
    if (object?.type === 'tag' && valid(object.sha)) object = (await request(api + '/git/tags/' + object.sha)).object
    if (object?.type !== 'commit' || !valid(object.sha)) throw Error('Invalid release commit')
    const manifest = await request('https://raw.githubusercontent.com/' + UPDATE_REPO + '/' + object.sha + '/package.json')
    if (manifest.name !== name || manifest.version !== latest) throw Error('Release mismatch')
    return UPDATE_SOURCE + '#' + object.sha
  }

  async function check({ refresh = false } = {}) {
    if (!refresh && cache && cache.expiresAt > now()) return cache.result
    if (inflight) return inflight
    const run = (async () => {
      let info = null
      let failure = ''
      try { info = await fromGithub() } catch (error) { failure = error.message }
      if (!info) {
        const result = {
          ok: false, current: version, error: failure || 'update check failed',
          checkedAt: new Date(now()).toISOString(),
        }
        cache = { expiresAt: now() + failureCacheMs, result }
        return result
      }
      const comparison = compareVersions(info.latest, version)
      const result = {
        ok: true,
        current: version,
        latest: info.latest,
        hasUpdate: comparison !== null && comparison > 0,
        source: info.source,
        url: info.url,
        publishedAt: info.publishedAt,
        notes: info.notes,
        checkedAt: new Date(now()).toISOString(),
      }
      cache = { expiresAt: now() + cacheMs, result }
      return result
    })()
    inflight = run
    try {
      return await run
    } finally {
      if (inflight === run) inflight = null
    }
  }

  return { check, target }
}

// Only migrate the original desktop installation when its exact rollback commit is known.
async function installedSpec() {
  const lock = await readFile(new URL('../../pnpm-lock.yaml', import.meta.url), 'utf8')
  const match = /^      dsh-super-conductor:\r?\n        specifier: github:xwl90de\/dsh-super-conductor\r?\n        version: https:\/\/codeload\.github\.com\/xwl90de\/dsh-super-conductor\/tar\.gz\/([a-f0-9]{40})\r?$/m.exec(lock)
  return match && UPDATE_SOURCE + '#' + match[1]
}

async function updateMode(manager, version, rollbackSpec) {
  if (!manager?.updateBundle) return {}
  const bundle = (await manager.listBundles()).find(b => b.name === name)
  if (!bundle?.installed || bundle.version !== version || bundle.availability !== 'profile' ||
      bundle.readOnlyReason || bundle.official || bundle.error || !bundle.enabled || !bundle.removable) return {}
  if (bundle.update === 'git' && /^github:xwl90de\/dsh-super-conductor#[a-f0-9]{40}$/.test(bundle.source)) return { mode: 'git' }
  if (bundle.source === UPDATE_SOURCE && manager.installBundle && manager.removeBundle) {
    const previous = await rollbackSpec()
    if (previous) return { mode: 'migrate', previous }
  }
  return {}
}

async function migrate(manager, previous, version, spec, latest) {
  const install = (source, expected) => manager.installBundle(source, { enabled: true, expected: { name, version: expected } })
  const removal = await manager.removeBundle(name)
  if (!['applied', 'restart-required'].includes(removal.application)) return { result: removal }
  let result
  try { result = await install(spec, latest) } catch { result = { application: 'failed' } }
  if (['applied', 'restart-required'].includes(result.application)) {
    return { result: removal.application === 'restart-required' ? removal : result }
  }
  try {
    if (result.stage === 'enable') await manager.removeBundle(name)
    return { result, restore: await install(previous, version) }
  } catch { return { result, restore: { application: 'failed' } } }
}

/* ------------------------------------------------------------------ */
/* Panel data route (/conductor)                                       */
/* ------------------------------------------------------------------ */

/** Reject cross-site callers: the panel is same-origin, a web page is not. */
function originAllowed(req) {
  const host = req?.headers?.host
  if (typeof host !== 'string' || host === '') return false
  const origin = req.headers.origin ?? req.headers.referer
  if (origin === undefined) return true
  try {
    return new URL(origin).host === host
  } catch {
    return false
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req) {
  let raw = ''
  for await (const chunk of req) {
    raw += String(chunk)
    if (raw.length > 180_000) throw Error('请求内容过大')
  }
  try {
    return JSON.parse(raw || '{}')
  } catch {
    return {}
  }
}

/**
 * Same-origin JSON API for the panel:
 *   GET  /conductor/state            -> registry snapshot
 *   GET  /conductor/availability     -> binary availability (not authentication)
 *   GET  /conductor/run?id=...       -> one run with full tails
 *   POST /conductor/update {latest,mode} -> install the verified release via DSH
 *   POST /conductor/cancel {id}      -> request process-tree termination
 *   POST /conductor/settings {historyLimit} -> persist retention
 */
export function createConductorHandler({ connection, store, version = PACKAGE_VERSION, agents = [], assetDirectory = new URL('./assets/', import.meta.url), persistSettings = writeSettings, getSubprocess = () => null, probeAgents = AGENTS, platform = process.platform, groups = null, lead = null, bots = null, catalog = null, native = null, getManager = () => null, rollbackSpec = installedSpec, updateChecker = createUpdateChecker({ version }) } = {}) {
  let installing = false
  const busy = () => store.snapshot().active.length || native?.isBusy?.()
  async function install(payload) {
    if (installing || busy()) return 'busy'
    installing = true
    try {
      const manager = getManager()
      const { mode, previous } = await updateMode(manager, version, rollbackSpec)
      if (!mode || mode !== payload?.mode) return 'unsupported'
      const spec = await updateChecker.target(payload.latest)
      // Recheck after network I/O before removing an unpinned installation.
      if (mode === 'migrate' && (await updateMode(manager, version, rollbackSpec)).previous !== previous) return 'unsupported'
      if (busy()) return 'busy'
      const { result, restore } = mode === 'migrate'
        ? await migrate(manager, previous, version, spec, payload.latest)
        : await manager.updateBundle(name, payload.latest, { spec })
      if (restore) return ['applied', 'restart-required'].includes(restore.application) ? 'restored' : 'restoreFailed'
      if (!['restart-required', 'applied'].includes(result.application)) return 'failed'
      const updated = (await manager.listBundles()).find(b => b.name === name)
      if (!updated?.installed || updated.version !== payload.latest) return 'verify'
      return result.application === 'restart-required' ? 'restart' : 'reload'
    } catch { return 'failed' } finally { installing = false }
  }

  return async function conductorHandler(req, res, peer) {
    // Require the host's source and credential checks on every path, including assets.
    let admission
    try {
      admission = await connection.admit(req)
    } catch {
      // Never forward verifier errors or credentials to the browser.
      sendJson(res, 503, { ok: false, message: 'DSH authentication unavailable' })
      return
    }
    if (!admission?.peer || 'rejection' in admission) {
      const status = [401, 403].includes(admission?.rejection) ? admission.rejection : 503
      sendJson(res, status, { ok: false, message: 'DSH admission denied' })
      return
    }
    // DSH 0.2.3+ passes the admitted Peer as the third argument; older hosts
    // (such as 0.2.2-rc.5) invoke handlers with only (req, res), so fall back
    // to the Peer returned by connection.admit.
    const admittedPeer = peer ?? admission.peer
    if (admission.peer.signal?.aborted || admittedPeer?.signal?.aborted) {
      sendJson(res, 401, { ok: false, message: 'DSH session expired' })
      return
    }
    try {
      if (admission.peer.principal?.kind !== 'owner' || admittedPeer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, message: '仅工作区所有者可以访问指挥官。' })
        return
      }
      if (!originAllowed(req)) {
        sendJson(res, 403, { ok: false, message: 'cross-site request refused' })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = url.pathname.slice(CONDUCTOR_PREFIX.length) || '/'
      if (route === '/bot-avatar' && req.method === 'GET' && native) {
        const image = native.avatar(url.searchParams.get('id'))
        if (!image) { sendJson(res, 404, { ok: false }); return }
        res.writeHead(200, { 'content-type': image.mediaType, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=3600' })
        res.end(image.body)
        return
      }
      if (route.startsWith('/logo/') && req.method === 'GET') {
        const id = route.slice(6)
        if (!PROVIDER_LOGO_IDS.includes(id)) { sendJson(res, 404, { ok: false }); return }
        const svg = providerSvgXml(id)
        const png = svg ? null : /^data:image\/png;base64,(.+)$/.exec(providerLogoSpec(id)?.src || '')
        if (!svg && !png) { sendJson(res, 404, { ok: false }); return }
        res.writeHead(200, { 'content-type': svg ? 'image/svg+xml' : 'image/png', 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' })
        res.end(svg || Buffer.from(png[1], 'base64'))
        return
      }
      if (route.startsWith('/native/') && native) {
        const action = route.slice('/native/'.length)
        if ((action === 'list' && req.method === 'GET') || (action !== 'list' && req.method === 'POST')) {
          const data = req.method === 'POST' ? await readJsonBody(req) : {}
          sendJson(res, 200, { ok: true, ...(await native.command(action, data)) })
          return
        }
      }
      // Fixed names only: never resolve a path supplied by the request.
      const modulePath = Object.hasOwn(CLIENT_MODULES, route) ? CLIENT_MODULES[route] : null
      if (req.method === 'GET' && (modulePath || Object.hasOwn(ASSETS, route))) {
        let body
        try {
          body = await readFile(modulePath || new URL(ASSETS[route], assetDirectory))
        } catch {
          sendJson(res, 404, { ok: false, message: 'conductor asset not found' })
          return
        }
        res.writeHead(200, {
          'content-type': modulePath ? 'text/javascript; charset=utf-8' : 'image/webp',
          'content-length': body.length,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-cache',
        })
        res.end(body)
        return
      }
      if (req.method === 'GET' && route === '/availability') {
        const id = url.searchParams.get('id')
        const selected = id === null ? probeAgents : probeAgents.filter((agent) => agent.id === id)
        if (selected.length === 0) {
          sendJson(res, 404, { ok: false, message: 'unknown agent' })
          return
        }
        let subprocess = null
        try { subprocess = getSubprocess() } catch { /* service unavailable */ }
        const availability = await Promise.all(selected.map((agent) => probeAgentAvailability(agent, subprocess, platform)))
        sendJson(res, 200, { ok: true, agents: availability })
        return
      }
      if (req.method === 'GET' && route === '/state') {
        sendJson(res, 200, { ...store.snapshot(), version, agents })
        return
      }
      if (req.method === 'POST' && route === '/update') {
        if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
          sendJson(res, 415, { ok: false })
          return
        }
        const status = await install(await readJsonBody(req))
        sendJson(res, 200, { ok: ['reload', 'restart'].includes(status), status })
        return
      }
      if (req.method === 'GET' && route === '/update-check') {
        let result
        try {
          result = await updateChecker.check({ refresh: url.searchParams.get('refresh') === '1' })
        } catch (error) {
          result = { ok: false, current: version, error: error instanceof Error ? error.message : String(error), checkedAt: new Date().toISOString() }
        }
        if (result.hasUpdate) {
          let mode
          try { mode = (await updateMode(getManager(), version, rollbackSpec)).mode } catch { /* read-only host */ }
          result = { ...result, mode: mode || 'unsupported' }
        }
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && route === '/run') {
        const result = store.detail(url.searchParams.get('id') ?? '')
        sendJson(res, result.ok ? 200 : 404, result)
        return
      }
      if (req.method === 'POST' && route === '/cancel') {
        const payload = await readJsonBody(req)
        const result = store.requestCancel(typeof payload.id === 'string' ? payload.id : '')
        sendJson(res, result.ok ? 200 : 404, result)
        return
      }
      if (req.method === 'POST' && route === '/settings') {
        const payload = await readJsonBody(req)
        const historyLimit = store.setHistoryLimit(payload.historyLimit)
        // The production store persists on every change, including this one.
        // Standalone handlers can provide their own settings persistence.
        persistSettings?.({ historyLimit, history: store.exportHistory() })
        sendJson(res, 200, { ok: true, settings: { historyLimit } })
        return
      }
      if (route === '/catalog' && req.method === 'GET') {
        if (!catalog) { sendJson(res, 503, { ok: false, message: '目录未启用' }); return }
        try {
          sendJson(res, 200, { ok: true, ...(await catalog()) })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          sendJson(res, 500, { ok: false, message })
        }
        return
      }
      /* ---- 群聊（指挥室） ---- */
      if (route === '/groups' && req.method === 'GET') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        sendJson(res, 200, groups.snapshot())
        return
      }
      if (route === '/group' && req.method === 'GET') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const result = groups.getGroup(url.searchParams.get('id') ?? '', {
          since: url.searchParams.get('since') ?? undefined,
        })
        sendJson(res, result.ok ? 200 : 404, result)
        return
      }
      if (route === '/group/create' && req.method === 'POST') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const payload = await readJsonBody(req)
        let leadSessionId = typeof payload.leadSessionId === 'string' ? payload.leadSessionId.trim() : ''
        // 建群顺手招一位主管：没有它，群里的消息无处可投。
        if (leadSessionId === '') {
          if (!bots) { sendJson(res, 503, { ok: false, message: '主管会话服务不可用。' }); return }
          const created = await bots.createBot({})
          if (!created.ok) { sendJson(res, 400, created); return }
          leadSessionId = created.sessionId
        }
        const group = groups.createGroup({
          title: payload.title,
          members: payload.members,
          leadSessionId,
        })
        if (leadSessionId !== '') {
          groups.appendMessage(group.id, { author: 'system', kind: 'system', text: '主管已就位' })
        }
        sendJson(res, 200, { ok: true, group })
        return
      }
      if (route === '/group/remove' && req.method === 'POST') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const payload = await readJsonBody(req)
        const result = groups.removeGroup(typeof payload.groupId === 'string' ? payload.groupId : '')
        sendJson(res, result.ok ? 200 : 404, result)
        return
      }
      if (route === '/group/message' && req.method === 'POST') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const payload = await readJsonBody(req)
        const groupId = typeof payload.groupId === 'string' ? payload.groupId : ''
        const text = typeof payload.text === 'string' ? payload.text : ''
        const view = groups.getGroup(groupId)
        if (!view.ok) { sendJson(res, 404, view); return }
        const message = groups.appendMessage(groupId, { author: 'user', kind: 'text', text })
        // `@名字` 直投该成员，`@所有人` 广播；没有点名就交给主管。
        const members = view.group.members ?? []
        const names = ['所有人', ...members.map(member => member.name)].sort((a, b) => b.length - a.length)
        const mentioned = new Set()
        // Match roster names literally, including spaces. Ignore email addresses.
        for (const at of text.matchAll(/@/gu)) {
          if (/[a-z\d._%+-]/i.test(text.charAt(at.index - 1))) continue
          const rest = text.slice(at.index + 1)
          const name = names.find(item => rest.startsWith(item) &&
            (rest.length === item.length || /[\s\p{P}]/u.test(rest[item.length])))
          if (name) mentioned.add(name)
        }
        const deliveries = []
        if (lead) {
          const broadcast = mentioned.has('所有人')
          for (const member of members) {
            if (!broadcast && !mentioned.has(member.name)) continue
            if (member.sessionId) {
              deliveries.push({ to: member.name, ...(await lead.deliver(member.sessionId, text)) })
            } else if (!broadcast) {
              deliveries.push({ to: member.name, ok: false, message: '这位成员尚未绑定会话。' })
            }
          }
          if (!deliveries.length) {
            const unknown = /^@(\S+)/u.exec(text.trimStart())
            if (broadcast || unknown) {
              deliveries.push({ to: broadcast ? '所有人' : unknown[1], ok: false, message: '没有可接收消息的匹配成员。' })
            } else {
              deliveries.push({ to: 'lead', ...(await lead.deliver(view.group.leadSessionId, text)) })
            }
          }
        }
        sendJson(res, 200, { ok: true, message, deliveries, delivery: deliveries[0] ?? null })
        return
      }
      if (route === '/group/avatar' && req.method === 'POST') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const { groupId, memberId, avatarIndex } = await readJsonBody(req)
        if (!Number.isInteger(avatarIndex) || avatarIndex < 0 || avatarIndex >= AGENTS.length) {
          sendJson(res, 400, { ok: false, message: '请选择列表里的头像。' })
          return
        }
        const updated = groups.updateMember(groupId, memberId, { avatarIndex })
        sendJson(res, 200, { ok: true, member: updated.members.find(m => m.id === memberId) })
        return
      }
      if (route === '/bot' && req.method === 'POST') {
        if (!groups || !bots) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const payload = await readJsonBody(req)
        const groupId = typeof payload.groupId === 'string' ? payload.groupId : ''
        const view = groups.getGroup(groupId)
        if (!view.ok) { sendJson(res, 404, view); return }
        const name = typeof payload.name === 'string' ? payload.name.trim() : ''
        if (name === '') { sendJson(res, 400, { ok: false, message: '给这位成员起个名字。' }); return }
        const created = await bots.createBot({
          provider: payload.provider,
          model: payload.model,
          cwd: payload.cwd,
        })
        if (!created.ok) { sendJson(res, 400, created); return }
        const updated = groups.addMember(groupId, {
          name,
          kind: 'native',
          role: payload.role,
          brief: payload.brief,
          avatarIndex: payload.avatarIndex,
          avatarChosen: Number.isInteger(payload.avatarIndex),
          sessionId: created.sessionId,
          model: created.model || payload.model,
        })
        groups.appendMessage(groupId, { author: 'system', kind: 'system', text: `${name} 入群` })
        const member = updated.members.find((m) => m.name === name) ?? null
        sendJson(res, 200, { ok: true, sessionId: created.sessionId, member })
        return
      }
      if (route === '/group/task' && req.method === 'POST') {
        if (!groups) { sendJson(res, 503, { ok: false, message: '群聊未启用' }); return }
        const payload = await readJsonBody(req)
        const groupId = typeof payload.groupId === 'string' ? payload.groupId : ''
        if (payload.action === 'update') {
          const task = groups.updateTask(groupId, payload.taskId, payload.patch ?? {})
          sendJson(res, 200, { ok: true, task })
          return
        }
        const task = groups.createTask(groupId, payload.task ?? {})
        sendJson(res, 200, { ok: true, task })
        return
      }
      sendJson(res, 404, { ok: false, message: 'unknown conductor route' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        sendJson(res, 400, { ok: false, message })
      } catch { /* response already gone */ }
    }
  }
}

export function apply(ctx) {
  const saved = readSettings()
  const store = createRunStore({
    historyLimit: saved.historyLimit,
    history: saved.history,
    onHistoryChange: (history, historyLimit) => writeSettings({ historyLimit, history }),
  })

  // 指挥室：群聊是视图，任务卡是账本（docs/PLAN-commander.md §4.5）。
  const groups = createGroupStore({
    state: readGroups(),
    onChange: (state) => writeGroups(state),
  })
  const getController = () => ctx.get('sessionController')
  const lead = createLeadDelivery({ getController })
  const getCatalog = () => getBotCatalog(getController(), ctx.get('modelController'))
  const bots = createBotFactory({ getController, getAgents: () => ctx.get('agents'), getCatalog })

  const native = createNativeGroups({
    file: join(dirname(groupsPath()), 'conductor-native.json'), controller: getController, catalog: getCatalog, legacy: groups,
    cli: {
      agents: AGENTS.map(({ id, name, argv, install, detect, options }) => ({ id, name, bin: argv[0], install, detect: detect || undefined,
        supportsModel: Boolean(options?.model), supportsReasoning: Boolean(options?.reasoning) })),
      timeouts: DISPATCH_TIMEOUT_MINUTES,
      check(connection) {
        const agent = AGENTS.find(entry => entry.id === connection.agentId)
        return probeAgentAvailability({ ...agent, argv: connection.executable ? [connection.executable, ...agent.argv.slice(1)] : agent.argv }, ctx.get('subprocess'))
      },
      options(connection) {
        return readCliOptions(connection.agentId)
      },
      run({ connection, cwd, task, signal, sessionId, onSession, progress }) {
        if (!cwd) throw Error('无法确定 CLI Bot 的会话工作目录')
        return tool.execute({ agent: connection.agentId, task, timeoutMinutes: connection.timeoutMinutes }, { signal }, { connection, cwd, sessionId, onSession, progress })
      },
    },
    projectWorkspace: id => ctx.get('workspaceRegistry')?.get(id),
    async teamWorkspace(path) {
      const registry = ctx.get('workspaceRegistry')
      if (!registry) return null
      return ((await registry.resolveByPath(path)) || (await registry.create(path, '指挥官群聊'))).id
    },
    async modelInfo({ provider, model }) {
      try { return await ctx.get('llm')?.resolveModelInfo(provider, model) }
      catch { return undefined }
    },
  })

  // 成员与主管的回合写回群：群消息是视图，这一层负责把视图喂饱。
  const bridge = createGroupBridge({
    groups,
    onError: (error) => console.error(`[conductor] group bridge skipped: ${error instanceof Error ? error.message : error}`),
  })
  // Minimal test contexts and headless compositions may not expose the event
  // bus; the bridge is optional, the tool and routes still work without it.
  if (typeof ctx.effect === 'function' && typeof ctx.on === 'function') {
    ctx.effect(() => ctx.on('llm/stream', (options, next) => native.stream(options, next)), 'conductor: native room relay')
    ctx.effect(() => ctx.on('session/event', (session, event) => {
      native.event(session?.id, event)
      bridge.handle(session?.id, event)
    }), 'dsh-super-conductor: group bridge')
  }

  const tool = createTool(ctx, store)

  try {
    ctx.tools.register(tool)
  } catch (error) {
    console.error(`[conductor] conductor_dispatch registration skipped: ${error}`)
  }

  if (ctx.on && ctx.effect) ctx.tools.register({
    name: 'conductor_suggest_preference',
    description: '在群成员会话中向用户建议一条可跨项目复用的偏好。只写提炼的规则，须用户确认后生效。',
    parameters: { type: 'object', properties: { rule: { type: 'string' } }, required: ['rule'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute(args, exec) { native.suggest(exec.agent?.id, args.rule); return '已提交本群确认' },
  })

  if (ctx.on && ctx.effect) ctx.tools.register({
    name: 'conductor_review_paragraph',
    description: '读取当前群审校稿中由用户点名的段落。仅在用户给出段落编号时使用。',
    parameters: { type: 'object', properties: { paragraphId: { type: 'string' } }, required: ['paragraphId'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: (args, exec) => native.reviewTool(exec.agent?.id, args),
  }, { when: ({ agent }) => native.canReview(agent.id) })

  if (ctx.on && ctx.effect) ctx.tools.register({
    name: 'conductor_review_note',
    description: '把意见写入本群审校稿指定段落的旁批。revision 使用读取段落时的版本，replacement 是可选的完整替换段落。',
    parameters: { type: 'object',
      properties: { paragraphId: { type: 'string' }, revision: { type: 'integer' }, text: { type: 'string' }, replacement: { type: 'string' } },
      required: ['paragraphId', 'revision', 'text'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: (args, exec) => native.reviewTool(exec.agent?.id, args, true),
  }, { when: ({ agent }) => native.canReview(agent.id) })

  if (ctx.on && ctx.effect) ctx.tools.register({
    name: 'conductor_delegate',
    description: '主管在当前群指派一批明确的子任务。成员并行完成，工具返回每人的结果或失败原因。随后向用户汇总。',
    parameters: {
      type: 'object',
      required: ['assignments'],
      properties: {
        assignments: {
          type: 'array', minItems: 1, maxItems: 7,
          items: { type: 'object', required: ['memberId', 'goal'], properties: {
            memberId: { type: 'string', description: '本群可委派成员的 ID' },
            goal: { type: 'string', description: '该成员要完成的一项具体任务' },
          } },
        },
      },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    timeoutMs: MAX_DISPATCH_MS + 8 * 60_000,
    execute: (args, exec) => native.delegate(exec.agent?.id, args.assignments, exec.signal),
  }, { when: ({ agent }) => native.canDelegate(agent.id) })

  // Panel data route is optional: a CLI-only profile has no web server, and the
  // bundle must still load so conductor_dispatch keeps working there.
  if (typeof ctx.inject === 'function') {
    const mount = (webCtx) => {
      webCtx.effect(() => {
        const handler = createConductorHandler({
          connection: webCtx.connection,
          store,
          groups,
          lead,
          bots,
          catalog: getCatalog, native,
          version: PACKAGE_VERSION,
          agents: AGENTS.map((agent) => ({ id: agent.id, name: agent.name })),
          persistSettings: null,
          getSubprocess: () => ctx.get('subprocess'),
          getManager: () => webCtx.get('pluginManager'),
        })
        const unregister = webCtx.webServer.register({ kind: 'prefix', path: CONDUCTOR_PREFIX, auth: 'required', handler })
        const stopQuestions = ctx.on?.('user-questions/request',
          (request, next) => native.askGroupQuestion(request, next), { global: true, prepend: true })
        return () => { stopQuestions?.(); unregister() }
      }, 'dsh-super-conductor: /conductor routes')
    }
    ctx.inject(['webServer', 'connection'], (webCtx) => {
      // DSH 0.2.3+ splits browser authentication into its own Cordis service and
      // resolves it from the caller's scope inside connection.admit. Requiring it
      // unconditionally would leave the route unregistered on hosts without it.
      const hasAuthentication = typeof webCtx.get === 'function' && webCtx.get('connection.authentication') != null
      if (hasAuthentication) {
        webCtx.inject(['webServer', 'connection', 'connection.authentication'], mount)
      } else {
        mount(webCtx)
      }
    })
  }
}
