// Tests for the update checker: version comparison, GitHub lookup with
// cache, graceful failure, and the owner-only /conductor/update-check route.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const testHome = mkdtempSync(join(tmpdir(), 'conductor-update-'))
process.env.DSH_HOME = testHome
after(() => rmSync(testHome, { recursive: true, force: true }))

const { createConductorHandler, createUpdateChecker, compareVersions } = await import(pathToFileURL(join(ROOT, 'index.js')).href)
const { createRunStore } = await import(pathToFileURL(join(ROOT, 'conductor-store.js')).href)

const HOST = '127.0.0.1:56109'
const owner = { principal: { kind: 'owner' } }

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}

function makeReq({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      if (body !== null) yield Buffer.from(body)
    },
  }
}

function makeRes() {
  const res = {
    statusCode: null,
    headers: null,
    body: null,
    writeHead(status, headers) { res.statusCode = status; res.headers = headers },
    end(body) { res.body = body },
  }
  return res
}

async function hit(handler, options) {
  const req = makeReq(options)
  const res = makeRes()
  await handler(req, res, options.peer ?? owner)
  let json = null
  if (typeof res.body === 'string' && res.body !== '') {
    try { json = JSON.parse(res.body) } catch { json = null }
  }
  return { status: res.statusCode, headers: res.headers, json }
}

test('compareVersions orders releases and prereleases', () => {
  assert.equal(compareVersions('0.9.0', '0.8.0'), 1)
  assert.equal(compareVersions('0.8.0', '0.9.0'), -1)
  assert.equal(compareVersions('v0.8.0', '0.8.0'), 0)
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1)
  assert.equal(compareVersions('0.8.0-beta.1', '0.8.0'), -1)
  assert.equal(compareVersions('0.8.0', '0.8.0-rc.1'), 1)
  assert.equal(compareVersions('0.8.0-beta.2', '0.8.0-beta.10'), -1)
  assert.equal(compareVersions('not-a-version', '0.8.0'), null)
  assert.equal(compareVersions('0.8.0', undefined), null)
})

test('update checker uses GitHub ETags, caches the result and supports refresh', async () => {
  let clock = 1_000
  let calls = 0
  const checker = createUpdateChecker({
    version: '0.8.0',
    now: () => clock,
    fetchImpl: async (url, init) => {
      calls += 1
      assert.match(url, /\/releases\/latest$/)
      assert.match(init.headers['user-agent'], /dsh-super-conductor\/0\.8\.0/)
      assert.ok(init.signal instanceof AbortSignal)
      if (calls > 1) {
        assert.equal(init.headers['if-none-match'], 'release-v9')
        return jsonResponse({}, 304)
      }
      return { ...jsonResponse({ tag_name: 'v0.9.0' }), headers: { get: () => 'release-v9' } }
    },
  })

  const first = await checker.check()
  assert.equal(first.ok, true)
  assert.equal(first.current, '0.8.0')
  assert.equal(first.latest, '0.9.0')
  assert.equal(first.hasUpdate, true)
  assert.equal(first.source, 'github')
  assert.equal(first.command, undefined)

  const cached = await checker.check()
  assert.equal(cached, first)
  assert.equal(calls, 1)

  clock += 11 * 60_000
  assert.equal((await checker.check()).latest, '0.9.0')
  assert.equal(calls, 2)

  await checker.check({ refresh: true })
  assert.equal(calls, 3)
})

test('update checker reports no update when GitHub matches the current version', async () => {
  const checker = createUpdateChecker({
    version: '0.8.0',
    fetchImpl: async () => jsonResponse({ tag_name: 'v0.8.0' }),
  })
  const result = await checker.check()
  assert.equal(result.ok, true)
  assert.equal(result.hasUpdate, false)
})

test('update checker uses only stable GitHub Releases', async () => {
  const urls = []
  const checker = createUpdateChecker({
    version: '0.8.0',
    fetchImpl: async (url) => {
      urls.push(url)
      return jsonResponse({
        tag_name: 'v1.2.0',
        html_url: 'https://github.com/xwl90de/dsh-super-conductor/releases/tag/v1.2.0',
        published_at: '2026-12-01T00:00:00Z',
        body: 'Fixes and improvements',
        draft: false,
        prerelease: false,
      })
    },
  })
  const result = await checker.check()
  assert.equal(result.ok, true)
  assert.equal(result.source, 'github')
  assert.equal(result.latest, '1.2.0')
  assert.equal(result.hasUpdate, true)
  assert.equal(result.url, 'https://github.com/xwl90de/dsh-super-conductor/releases/tag/v1.2.0')
  assert.equal(result.notes, 'Fixes and improvements')
  assert.equal(urls.length, 1)
  assert.match(urls[0], /api\.github\.com\/repos\/xwl90de\/dsh-super-conductor\/releases\/latest$/)
})

test('update checker skips prerelease GitHub tags and degrades on total failure', async () => {
  const checker = createUpdateChecker({
    version: '0.8.0',
    fetchImpl: async (url) => {
      return jsonResponse({ tag_name: 'v2.0.0-beta.1', prerelease: true })
    },
  })
  const result = await checker.check()
  assert.equal(result.ok, false)
  assert.equal(result.current, '0.8.0')
  assert.equal(typeof result.error, 'string')
  assert.equal(result.hasUpdate, undefined)
})

test('GET /conductor/update-check is owner-only and forwards refresh', async () => {
  const seen = []
  const checker = { async check(options) { seen.push(options); return { ok: true, current: '0.8.0', latest: '0.9.0', hasUpdate: true, source: 'github', url: 'https://example.test/releases' } } }
  const handler = createConductorHandler({
    connection: { admit: () => ({ peer: owner }) },
    store: createRunStore(),
    version: '0.8.0',
    updateChecker: checker,
  })

  const response = await hit(handler, { url: '/conductor/update-check', headers: { host: HOST } })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, true)
  assert.equal(response.json.hasUpdate, true)
  assert.deepEqual(seen, [{ refresh: false }])

  const refreshed = await hit(handler, { url: '/conductor/update-check?refresh=1', headers: { host: HOST } })
  assert.equal(refreshed.status, 200)
  assert.deepEqual(seen[1], { refresh: true })

  const guest = await hit(handler, {
    url: '/conductor/update-check',
    headers: { host: HOST },
    peer: { principal: { kind: 'guest' } },
  })
  assert.equal(guest.status, 403)

  const crossSite = await hit(handler, {
    url: '/conductor/update-check',
    headers: { host: HOST, origin: 'https://evil.example' },
  })
  assert.equal(crossSite.status, 403)
})

test('update-check route converts checker exceptions into a non-fatal payload', async () => {
  const handler = createConductorHandler({
    connection: { admit: () => ({ peer: owner }) },
    store: createRunStore(),
    version: '0.8.0',
    updateChecker: { async check() { throw new Error('boom') } },
  })
  const response = await hit(handler, { url: '/conductor/update-check', headers: { host: HOST } })
  assert.equal(response.status, 200)
  assert.equal(response.json.ok, false)
  assert.equal(response.json.error, 'boom')
})

const source = 'github:xwl90de/dsh-super-conductor'
const sha = 'a'.repeat(40)
const previous = source + '#' + 'b'.repeat(40)
const post = (mode = 'git') => ({ method: 'POST', url: '/conductor/update',
  headers: { host: HOST, 'content-type': 'application/json' },
  body: JSON.stringify({ latest: '0.9.0', mode, spec: 'github:other/untrusted' }) })

function fixture(overrides = {}) {
  const calls = []
  const bundle = { name: 'dsh-super-conductor', source: previous, installed: true, version: '0.8.3',
    enabled: true, removable: true, availability: 'profile', update: 'git' }
  const manager = {
    listBundles: async () => [bundle],
    async updateBundle(name, version, options) {
      calls.push({ name, version, options })
      bundle.version = version
      return { result: { application: 'applied' } }
    },
    async removeBundle() { calls.push('remove'); return { application: 'applied' } },
    async installBundle(spec) { calls.push(spec); return { application: spec === previous ? 'applied' : 'failed' } },
  }
  const checker = createUpdateChecker({ version: bundle.version, fetchImpl: async url => {
    if (url.endsWith('/releases/latest')) return jsonResponse({ tag_name: 'v0.9.0' })
    if (url.endsWith('/git/ref/tags/v0.9.0')) return jsonResponse({ object: { type: 'tag', sha } })
    if (url.endsWith('/git/tags/' + sha)) return jsonResponse({ object: { type: 'commit', sha } })
    assert.equal(url, 'https://raw.githubusercontent.com/xwl90de/dsh-super-conductor/' + sha + '/package.json')
    return jsonResponse({ name: bundle.name, version: '0.9.0' })
  } })
  const handler = createConductorHandler({ connection: { admit: () => ({ peer: owner }) },
    store: createRunStore(), version: bundle.version, getManager: () => manager,
    updateChecker: checker, rollbackSpec: () => previous, ...overrides })
  return { handler, calls, bundle, manager }
}

test('update pins the release SHA, ignores client specs and verifies application', async () => {
  const { handler, calls } = fixture()
  const result = await hit(handler, post())
  assert.equal(result.json.status, 'reload')
  assert.deepEqual(calls, [{ name: 'dsh-super-conductor', version: '0.9.0', options: { spec: source + '#' + sha } }])
  const restart = fixture()
  restart.manager.updateBundle = async () => {
    restart.bundle.version = '0.9.0'
    return { result: { application: 'restart-required' } }
  }
  assert.equal((await hit(restart.handler, post())).json.status, 'restart')
})

test('update rejects guests, cross-site requests, stale releases, busy tasks and foreign sources', async () => {
  const { handler, calls, bundle } = fixture()
  const req = post()
  assert.equal((await hit(handler, { ...req, peer: { principal: { kind: 'guest' } } })).status, 403)
  assert.equal((await hit(handler, { ...req, headers: { ...req.headers, origin: 'https://other.test' } })).status, 403)
  assert.equal((await hit(handler, { ...req, headers: { host: HOST } })).status, 415)
  assert.equal((await hit(handler, { ...req, body: req.body.replace('0.9.0', '0.9.1') })).json.status, 'failed')
  bundle.source = 'github:other/repo#' + sha
  assert.equal((await hit(handler, req)).json.status, 'unsupported')
  assert.deepEqual(calls, [])
  const busy = fixture({ native: { isBusy: () => true } })
  assert.equal((await hit(busy.handler, req)).json.status, 'busy')
  assert.deepEqual(busy.calls, [])
})

test('unfixed installs require explicit migration and restore the locked commit on failure', async () => {
  const { handler, bundle, calls } = fixture()
  bundle.source = source
  delete bundle.update
  assert.equal((await hit(handler, post())).json.status, 'unsupported')
  assert.deepEqual(calls, [])
  assert.equal((await hit(handler, post('migrate'))).json.status, 'restored')
  assert.deepEqual(calls, ['remove', source + '#' + sha, previous])
  const unknown = fixture({ rollbackSpec: () => null })
  unknown.bundle.source = source
  assert.equal((await hit(unknown.handler, post('migrate'))).json.status, 'unsupported')
  assert.deepEqual(unknown.calls, [])
})

test('concurrent requests cannot launch two installs and a stale host cannot report success', async () => {
  const { handler, manager } = fixture()
  const started = Promise.withResolvers()
  const finished = Promise.withResolvers()
  manager.updateBundle = () => { started.resolve(); return finished.promise }
  const first = hit(handler, post())
  await started.promise
  assert.equal((await hit(handler, post())).json.status, 'busy')
  finished.resolve({ result: { application: 'applied' } })
  assert.equal((await first).json.status, 'verify')
})

test('migration rechecks the old commit before removal and reports recovery failure', async () => {
  let seen = false
  const changed = fixture({ rollbackSpec: () => { if (seen) return null; seen = true; return previous } })
  changed.bundle.source = source
  assert.equal((await hit(changed.handler, post('migrate'))).json.status, 'unsupported')
  assert.deepEqual(changed.calls, [])
  const broken = fixture()
  broken.bundle.source = source
  broken.manager.installBundle = async () => { throw Error('offline') }
  assert.equal((await hit(broken.handler, post('migrate'))).json.status, 'restoreFailed')
})
