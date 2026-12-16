import { readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'

// Reasoning levels advertised by the CLIs themselves when no local catalog is available.
const CODEX_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE_EFFORT_IDS = ['low', 'medium', 'high', 'xhigh', 'max']
const WORKBUDDY_EFFORT_IDS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const clean = (value, limit = 160) => String(value ?? '').trim().slice(0, limit)

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch { return '' }
}

function readJson(file) {
  try { return JSON.parse(readText(file)) } catch { return null }
}

function effortList(ids) {
  return [...new Set(ids.filter(Boolean))].map(id => ({ id, name: id }))
}

/** Keep WorkBuddy AI effort lists in the CLI's canonical order (minimal → max). */
function sortWorkBuddyEfforts(list) {
  const rank = id => {
    const index = WORKBUDDY_EFFORT_IDS.indexOf(id)
    return index === -1 ? WORKBUDDY_EFFORT_IDS.length : index
  }
  return list.slice().sort((a, b) => rank(a.id) - rank(b.id))
}

/** Read the top-level Codex config values without a full TOML parser. */
function readCodexConfig(text) {
  const top = text.split(/^\s*\[/m)[0] || ''
  const value = key => {
    const match = new RegExp('^' + key + '\\s*=\\s*["\']([^"\']*)["\']', 'm').exec(top)
    return match ? clean(match[1]) : ''
  }
  return { model: value('model'), reasoningEffort: value('model_reasoning_effort') }
}

function codexOptions({ home, env }) {
  const root = clean(env?.CODEX_HOME) || join(home, '.codex')
  const config = readCodexConfig(readText(join(root, 'config.toml')))
  const cache = readJson(join(root, 'models_cache.json'))
  const fallbackEfforts = effortList(CODEX_EFFORT_IDS)
  const models = []
  for (const item of Array.isArray(cache?.models) ? cache.models : []) {
    if (!item || typeof item.slug !== 'string' || item.visibility === 'hide') continue
    const levels = (Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : [])
      .map(level => typeof level === 'string' ? level : level?.effort)
    const efforts = effortList(levels.length ? levels : CODEX_EFFORT_IDS)
    models.push({ id: item.slug, name: item.display_name || item.slug, efforts,
      ...(item.default_reasoning_level ? { defaultEffort: clean(item.default_reasoning_level, 40) } : {}) })
  }
  if (config.model && !models.some(model => model.id === config.model)) {
    models.unshift({ id: config.model, name: config.model, efforts: fallbackEfforts })
  }
  const union = effortList(models.flatMap(model => model.efforts.map(effort => effort.id)))
  return {
    models,
    efforts: union.length ? union : fallbackEfforts,
    defaultModel: config.model,
    defaultEffort: config.reasoningEffort,
  }
}

function claudeOptions({ home, env }) {
  const dir = clean(env?.CLAUDE_CONFIG_DIR) || join(home, '.claude')
  const settings = readJson(join(dir, 'settings.json')) || {}
  const globalConfig = readJson(join(home, '.claude.json')) || {}
  const defaultModel = clean(settings.model || settings.env?.ANTHROPIC_MODEL || env?.ANTHROPIC_MODEL || globalConfig.model)
  const defaultEffort = clean(settings.effort || settings.env?.CLAUDE_EFFORT || env?.CLAUDE_EFFORT, 40)
  const efforts = effortList(CLAUDE_EFFORT_IDS)
  const models = []
  const add = (id, name) => {
    if (!id || models.some(model => model.id === id)) return
    models.push({ id, name: name || id, efforts })
  }
  if (defaultModel) add(defaultModel)
  add('sonnet', 'Sonnet')
  add('opus', 'Opus')
  add('haiku', 'Haiku')
  return { models, efforts, defaultModel, defaultEffort }
}

/** Decode a WorkBuddy AI local-storage cache entry: plain JSON or base64(gzip(JSON)). */
function parseWorkBuddyEntry(text) {
  const trimmed = text.trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* try gzip below */ }
  try {
    const decoded = gunzipSync(Buffer.from(trimmed, 'base64')).toString('utf8')
    return JSON.parse(decoded)
  } catch { return null }
}

/** Pick the product/user config objects out of a decoded cache entry. */
function workBuddyConfigs(parsed) {
  if (!parsed || typeof parsed !== 'object') return []
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const configs = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    if (Array.isArray(entry.models) || Array.isArray(entry.agents)) { configs.push(entry); continue }
    if (entry.data && typeof entry.data === 'object' &&
      (Array.isArray(entry.data.models) || Array.isArray(entry.data.agents))) configs.push(entry.data)
  }
  return configs
}

/** Read the cached WorkBuddy AI model catalog from ~/.codebuddy/local_storage. */
function workBuddyLocalConfigs({ home, env }) {
  const root = clean(env?.CODEBUDDY_CONFIG_DIR) || join(home, '.codebuddy')
  const dir = join(root, 'local_storage')
  let names = []
  try { names = readdirSync(dir).filter(name => name.endsWith('.info')) } catch { return [] }
  const entries = []
  for (const name of names) {
    const file = join(dir, name)
    let mtime = 0
    try { mtime = statSync(file).mtimeMs } catch { /* ignore */ }
    const text = readText(file)
    if (!text) continue
    const parsed = parseWorkBuddyEntry(text)
    const configs = workBuddyConfigs(parsed)
    if (configs.length) entries.push({ mtime, configs })
  }
  // Newest cache first so the freshest product/user catalog wins.
  entries.sort((a, b) => b.mtime - a.mtime)
  return entries.flatMap(entry => entry.configs)
}

function workBuddyModel(item) {
  if (!item || typeof item !== 'object') return null
  const id = clean(item.id, 120)
  if (!id) return null
  const reasoning = item.reasoning && typeof item.reasoning === 'object' ? item.reasoning : {}
  const supported = Array.isArray(reasoning.supportedEfforts)
    ? reasoning.supportedEfforts.map(effort => clean(typeof effort === 'string' ? effort : effort?.id, 40))
    : []
  const fixedEffort = clean(reasoning.effort, 40)
  const defaultEffort = clean(reasoning.defaultEffort, 40) || fixedEffort
  const efforts = sortWorkBuddyEfforts(effortList(supported.length ? supported : (fixedEffort ? [fixedEffort] : [])))
  return {
    id,
    name: clean(item.name, 120) || id,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(item.isDefault === true ? { isDefault: true } : {}),
  }
}

function workBuddyAiOptions({ home, env }) {
  const configs = workBuddyLocalConfigs({ home, env })
  const modelMap = new Map()
  let cliModelIds = null
  for (const config of configs) {
    for (const item of Array.isArray(config.models) ? config.models : []) {
      const model = workBuddyModel(item)
      if (!model) continue
      const existing = modelMap.get(model.id)
      if (!existing) { modelMap.set(model.id, model); continue }
      // Merge newer/older catalogs: keep richer reasoning metadata and default flag.
      if (!existing.efforts.length && model.efforts.length) existing.efforts = model.efforts
      if (!existing.defaultEffort && model.defaultEffort) existing.defaultEffort = model.defaultEffort
      if (model.isDefault) existing.isDefault = true
    }
    if (!cliModelIds) {
      const cli = (Array.isArray(config.agents) ? config.agents : [])
        .find(agent => agent && agent.name === 'cli' && Array.isArray(agent.models) && agent.models.length)
      if (cli) cliModelIds = cli.models.map(id => clean(id, 120)).filter(Boolean)
    }
  }
  const allModels = [...modelMap.values()]
  const cliModels = cliModelIds ? allModels.filter(model => cliModelIds.includes(model.id)) : allModels
  const models = cliModels.map(({ isDefault, ...model }) => model)
  const defaultEntry = cliModels.find(model => model.isDefault) || allModels.find(model => model.isDefault)
  const defaultModel = defaultEntry?.id || ''
  const defaultEffort = defaultEntry?.defaultEffort || ''
  const union = sortWorkBuddyEfforts(effortList(models.flatMap(model => model.efforts.map(effort => effort.id))))
  return {
    models,
    efforts: union.length ? union : effortList(WORKBUDDY_EFFORT_IDS),
    defaultModel,
    defaultEffort,
  }
}

/**
 * Auto-read the model and reasoning options a CLI exposes on this machine.
 * Returns empty lists for CLIs that do not support either option.
 */
export function readCliOptions(agentId, { home = homedir(), env = process.env } = {}) {
  const base = { models: [], efforts: [], defaultModel: '', defaultEffort: '' }
  if (agentId === 'codex') return { ...base, ...codexOptions({ home, env }) }
  if (agentId === 'claude-code') return { ...base, ...claudeOptions({ home, env }) }
  if (agentId === 'workbuddy-ai') return { ...base, ...workBuddyAiOptions({ home, env }) }
  return base
}
