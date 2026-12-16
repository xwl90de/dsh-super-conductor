import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { readCliOptions } from '../conductor-cli-options.js'

test('reads Codex models, reasoning levels and defaults from its config and cache', t => {
  const home = mkdtempSync(join(tmpdir(), 'conductor-cli-options-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const codex = join(home, '.codex')
  mkdirSync(codex, { recursive: true })
  writeFileSync(join(codex, 'config.toml'), 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "medium"\n\n[profiles.fast]\nmodel = "ignored"\n')
  writeFileSync(join(codex, 'models_cache.json'), JSON.stringify({
    models: [
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', default_reasoning_level: 'low',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'max' }] },
      { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide',
        supported_reasoning_levels: [{ effort: 'low' }] },
    ],
  }))
  const options = readCliOptions('codex', { home, env: {} })
  assert.equal(options.defaultModel, 'gpt-6.3-astra')
  assert.equal(options.defaultEffort, 'medium')
  assert.deepEqual(options.models.map(model => model.id), ['gpt-6.3-astra'])
  assert.deepEqual(options.models[0].efforts.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(options.models[0].defaultEffort, 'low')
})

test('Codex options fall back to the configured model and default levels without a cache', t => {
  const home = mkdtempSync(join(tmpdir(), 'conductor-cli-options-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const custom = join(home, 'custom-codex')
  mkdirSync(custom, { recursive: true })
  writeFileSync(join(custom, 'config.toml'), 'model = "my-model"\n')
  const options = readCliOptions('codex', { home, env: { CODEX_HOME: custom } })
  assert.equal(options.defaultModel, 'my-model')
  assert.deepEqual(options.models.map(model => model.id), ['my-model'])
  assert.deepEqual(options.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(options.defaultEffort, '')
})

test('reads Claude Code defaults and exposes its reasoning levels', t => {
  const home = mkdtempSync(join(tmpdir(), 'conductor-cli-options-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-opus-4-5', effort: 'high' }))
  const options = readCliOptions('claude-code', { home, env: {} })
  assert.equal(options.defaultModel, 'claude-opus-4-5')
  assert.equal(options.defaultEffort, 'high')
  assert.deepEqual(options.models.map(model => model.id), ['claude-opus-4-5', 'sonnet', 'opus', 'haiku'])
  assert.deepEqual(options.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max'])
})

test('CLIs without model or reasoning flags report no options', () => {
  const options = readCliOptions('omp', { home: tmpdir(), env: {} })
  assert.deepEqual(options, { models: [], efforts: [], defaultModel: '', defaultEffort: '' })
})

test('reads WorkBuddy AI models, reasoning efforts and defaults from its local catalog', t => {
  const home = mkdtempSync(join(tmpdir(), 'conductor-cli-options-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const storage = join(home, '.codebuddy', 'local_storage')
  mkdirSync(storage, { recursive: true })
  writeFileSync(join(storage, 'entry_user.info'), JSON.stringify([{
    userId: 'user-1',
    data: {
      models: [
        { id: 'auto', name: 'Fast', isDefault: true },
        { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash',
          reasoning: { defaultEffort: 'high', supportedEfforts: ['low', 'high', 'max'] } },
        { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', reasoning: { effort: 'high' } },
        { id: 'hy-image-3.5', name: 'HY-Image-3.5' },
      ],
      agents: [{ name: 'cli', models: ['auto', 'deepseek-v4.1-flash', 'gpt-6.3-astra'] }],
    },
  }]))
  const options = readCliOptions('workbuddy-ai', { home, env: {} })
  assert.equal(options.defaultModel, 'auto')
  assert.equal(options.defaultEffort, '')
  assert.deepEqual(options.models.map(model => model.id), ['auto', 'deepseek-v4.1-flash', 'gpt-6.3-astra'])
  assert.deepEqual(options.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  const deepseek = options.models.find(model => model.id === 'deepseek-v4.1-flash')
  assert.deepEqual(deepseek.efforts.map(effort => effort.id), ['low', 'high', 'max'])
  assert.equal(deepseek.defaultEffort, 'high')
  const fixed = options.models.find(model => model.id === 'gpt-6.3-astra')
  assert.deepEqual(fixed.efforts.map(effort => effort.id), ['high'])
  assert.equal(fixed.defaultEffort, 'high')
  assert.deepEqual(options.models.find(model => model.id === 'auto').efforts, [])
})

test('reads WorkBuddy AI gzip product config from CODEBUDDY_CONFIG_DIR and falls back without cache', t => {
  const home = mkdtempSync(join(tmpdir(), 'conductor-cli-options-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const configDir = join(home, 'custom-codebuddy')
  const storage = join(configDir, 'local_storage')
  mkdirSync(storage, { recursive: true })
  const product = {
    productName: 'WorkBuddy AI',
    models: [
      { id: 'auto', name: 'Fast', isDefault: true },
      { id: 'model-b', name: 'Model B', reasoning: { defaultEffort: 'medium', supportedEfforts: ['medium', 'high'] } },
      { id: 'hidden-model', name: 'Hidden', reasoning: { supportedEfforts: ['low'] } },
    ],
    agents: [{ name: 'cli', models: ['auto', 'model-b'] }],
  }
  writeFileSync(join(storage, 'entry_product.info'), gzipSync(Buffer.from(JSON.stringify(product))).toString('base64'))
  const options = readCliOptions('workbuddy-ai', { home, env: { CODEBUDDY_CONFIG_DIR: configDir } })
  assert.equal(options.defaultModel, 'auto')
  assert.deepEqual(options.models.map(model => model.id), ['auto', 'model-b'])
  assert.deepEqual(options.efforts.map(effort => effort.id), ['medium', 'high'])
  assert.equal(options.models.find(model => model.id === 'model-b').defaultEffort, 'medium')

  const empty = readCliOptions('workbuddy-ai', { home: join(home, 'missing'), env: {} })
  assert.deepEqual(empty, {
    models: [], efforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id, name: id })),
    defaultModel: '', defaultEffort: '',
  })
})
