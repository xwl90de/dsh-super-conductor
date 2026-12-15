// Tests for the update checker: version comparison, npm/GitHub lookup with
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

test('update checker prefers npm, caches the result and supports refresh', async () => {
  let clock = 1_000
  let calls = 0
  const checker = createUpdateChecker({
    version: '0.8.0',
    now: () => clock,
    fetchImpl: async (url, init) => {
      calls += 1
      assert.match(url, /registry\.npmjs\.org\/dsh-super-conductor\/latest$/)
      assert.match(init.headers['user-agent'], /dsh-super-conductor\/0\.8\.0/)
      assert.ok(init.signal instanceof AbortSignal)
      return jsonResponse({ version: '0.9.0' })
    },
  })

  const first = await checker.check()
  assert.equal(first.ok, true)
  assert.equal(first.current, '0.8.0')
  assert.equal(first.latest, '0.9.0')
  assert.equal(first.hasUpdate, true)
  assert.equal(first.source, 'npm')
  assert.match(first.command, /dsh plugin --profile desktop add github:xwl90de\/dsh-super-conductor/)

  const cached = await checker.check()
  assert.equal(cached, first)
  assert.equal(calls, 1)

  clock += 11 * 60_000
  await checker.check()
  assert.equal(calls, 2)

  await checker.check({ refresh: true })
  assert.equal(calls, 3)
})

test('update checker reports no update when npm matches the current version', async () => {
  const checker = createUpdateChecker({
    version: '0.8.0',
    fetchImpl: async () => jsonResponse({ version: '0.8.0' }),
  })
  const result = await checker.check()
  assert.equal(result.ok, true)
  assert.equal(result.hasUpdate, false)
})

test('update checker falls back to GitHub Releases when npm is unavailable', async () => {
  const urls = []
  const checker = createUpdateChecker({
    version: '0.8.0',
    fetchImpl: async (url) => {
      urls.push(url)
      if (url.includes('registry.npmjs.org')) return jsonResponse({}, 503)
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
  assert.equal(result.latest, 'v1.2.0')
  assert.equal(result.hasUpdate, true)
  assert.equal(result.url, 'https://github.com/xwl90de/dsh-super-conductor/releases/tag/v1.2.0')
  assert.equal(result.notes, 'Fixes and improvements')
  assert.equal(urls.length, 2)
  assert.match(urls[1], /api\.github\.com\/repos\/xwl90de\/dsh-super-conductor\/releases\/latest$/)
})

test('update checker skips prerelease GitHub tags and degrades on total failure', async () => {
  const checker = createUpdateChecker({
    version: '0.8.0',
    fetchImpl: async (url) => {
      if (url.includes('registry.npmjs.org')) throw new Error('network down')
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
  const checker = { async check(options) { seen.push(options); return { ok: true, current: '0.8.0', latest: '0.9.0', hasUpdate: true, source: 'npm', url: 'https://example.test/releases' } } }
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
