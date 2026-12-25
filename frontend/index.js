import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { ActivityLog, addUsage, normalizeUsage } from './activity.js'

/**
 * Host half of the multi-model collaboration plugin.
 *
 * The bundle owns both halves: this module wires the DSH runtime (model
 * routing, commander instructions, role-specific delegation, a read-only
 * status endpoint, local client detection), while client.js renders the
 * plugin's page.
 *
 * No imports from DSH are needed here, so the plugin keeps working when it is
 * installed through a local directory link.
 */

export const STATUS_PATH = '/plugins/chllm-sota/status'
export const INITIALIZE_PATH = '/plugins/chllm-sota/initialize'
export const RECORDS_PATH = '/plugins/chllm-sota/records'
export const PLUGIN_NAME = '@local/chllm-sota'
export const PLUGIN_VERSION = '0.4.0'
export const inject = ['llm', 'tools', 'subagents', 'agents']

const DELEGATE_TOOL = 'team_delegate'
const PROMPT_SECTION = 'chllm-sota:commander'
const PROMPT_ORDER = 650
const execFileAsync = promisify(execFile)

/**
 * Intended role table. `provider: 'auto'` resolves the configured DSH provider
 * whose live model catalog contains one of the accepted model ids, so a Kimi
 * key configured under a custom provider id still works.
 */
export const DEFAULT_ROLES = Object.freeze({
  commander: {
    label: '总指挥',
    purpose: '理解目标、拆解任务、写任务书、验收并汇总。',
    transport: 'dsh',
    provider: 'auto',
    model: 'kimi-k3.1-pro',
    models: ['kimi-k3.1-pro'],
    providers: ['moonshotai-cn', 'moonshotai', 'kimi-coding'],
    reasoningEffort: 'max',
  },
  reviewer: {
    label: '审核',
    purpose: '独立审核实现、接口、测试证据和最终交付。',
    transport: 'cli',
    cli: 'kimi',
    cliModel: 'k3.2-flash',
  },
  executor: {
    label: '执行者',
    purpose: '后端和代码实现、运行测试并交付可验证结果。',
    transport: 'dsh',
    provider: 'auto',
    model: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4.1-flash'],
    providers: ['deepseek-account', 'deepseek-official', 'deepseek'],
    reasoningEffort: 'high',
  },
  designer: {
    label: '前端设计',
    purpose: '通过 MiniMax Code CLI 完成前端设计与界面实现，使用它自己的文件、终端等工具。',
    transport: 'cli',
    cli: 'minimax',
    cliModel: undefined,
    cliPromptMode: 'coding',
    cliPermission: 'full',
    reasoningEffort: 'high',
  },
  video: {
    label: '视频生成',
    purpose: '通过 MiniMax Code CLI 完成视频生成、剪辑或动效方案及视频产出，使用它自己的工具。',
    transport: 'cli',
    cli: 'minimax',
    cliModel: undefined,
    cliPromptMode: 'coding',
    cliPermission: 'full',
    reasoningEffort: 'high',
  },
})

const DELEGATE_ROLES = ['executor', 'reviewer', 'designer', 'video']
const IMAGE_TOOL_NAMES = ['generate_image', 'generate_images', 'edit_image']
const VIDEO_TOOL_PATTERN = /video/i
const CLI_DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
const CLI_OUTPUT_LIMIT = 16 * 1024 * 1024
const CLI_STDERR_LIMIT = 8000

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Resolve a CLI command on PATH without invoking a shell. */
export function findExecutable(command, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
} = {}) {
  const requested = nonEmptyString(command)
  if (!requested) return null
  const hasDirectory = isAbsolute(requested) || requested.includes('/') || requested.includes('\\')
  if (hasDirectory) return exists(requested) ? requested : null

  const pathValue = env.PATH || env.Path || env.path || ''
  const directories = pathValue
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
  const extensions = platform === 'win32'
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const names = platform === 'win32' && !extname(requested)
    ? [requested, ...extensions.map((extension) => requested + extension.toLowerCase())]
    : [requested]
  for (const directory of directories) {
    for (const name of names) {
      const candidate = join(directory, name)
      if (exists(candidate)) return candidate
    }
  }
  return null
}

/**
 * Read-only PATH lookup for the two CLI agents. Desktop clients are detected
 * separately by detectLocalEnvironment; these commands are what actually runs
 * the reviewer and MiniMax workers.
 */
export function detectCliAgents({
  platform = process.platform,
  env = process.env,
  exists = existsSync,
} = {}) {
  const kimiPath = findExecutable('kimi', { platform, env, exists })
  const minimaxPath = findExecutable('mcode', { platform, env, exists })
  return {
    kimi: {
      command: 'kimi',
      available: Boolean(kimiPath),
      path: kimiPath || null,
    },
    minimax: {
      command: 'mcode',
      available: Boolean(minimaxPath),
      path: minimaxPath || null,
    },
  }
}

/** Merge optional plugin config over the built-in role table. */
export function normalizeRoleDefinitions(rawConfig = {}) {
  const rawRoles = rawConfig && typeof rawConfig === 'object' && rawConfig.roles && typeof rawConfig.roles === 'object'
    ? rawConfig.roles
    : {}
  const roles = {}
  for (const [id, defaults] of Object.entries(DEFAULT_ROLES)) {
    const raw = rawRoles[id] && typeof rawRoles[id] === 'object' ? rawRoles[id] : {}
    const merged = {
      ...defaults,
      ...raw,
      label: nonEmptyString(raw.label) || defaults.label,
      purpose: nonEmptyString(raw.purpose) || defaults.purpose,
      transport: raw.transport === 'cli' || raw.transport === 'dsh' ? raw.transport : defaults.transport,
    }
    if (merged.transport === 'cli') {
      const rawCliModel = Object.prototype.hasOwnProperty.call(raw, 'cliModel') ? raw.cliModel : defaults.cliModel
      merged.cli = nonEmptyString(raw.cli) || defaults.cli
      merged.cliModel = rawCliModel === null ? undefined : nonEmptyString(rawCliModel)
      merged.cliPromptMode = raw.cliPromptMode === null
        ? undefined
        : nonEmptyString(raw.cliPromptMode) || defaults.cliPromptMode
      merged.cliPermission = raw.cliPermission === null
        ? undefined
        : nonEmptyString(raw.cliPermission) || defaults.cliPermission
      merged.reasoningEffort = raw.reasoningEffort === null
        ? undefined
        : nonEmptyString(raw.reasoningEffort) || defaults.reasoningEffort
      const rawTimeout = Object.prototype.hasOwnProperty.call(raw, 'timeoutMs') ? raw.timeoutMs : defaults.timeoutMs
      merged.timeoutMs = rawTimeout === null
        ? undefined
        : Number.isFinite(rawTimeout) && rawTimeout > 0
          ? rawTimeout
          : defaults.timeoutMs
    } else {
      const explicitModel = nonEmptyString(raw.model)
      merged.provider = nonEmptyString(raw.provider) || defaults.provider
      merged.model = explicitModel || defaults.model
      merged.models = explicitModel ? [explicitModel] : defaults.models
      merged.providers = defaults.providers
      merged.reasoningEffort = raw.reasoningEffort === null
        ? undefined
        : nonEmptyString(raw.reasoningEffort) || defaults.reasoningEffort
    }
    roles[id] = merged
  }
  return roles
}

function sameRoute(left, right) {
  if (!left || !right) return false
  return left.provider === right.provider
    && left.model === right.model
    && (left.reasoningEffort || null) === (right.reasoningEffort || null)
}

/**
 * Read the live provider catalog. Individual failing providers must not hide
 * the remaining roles, so their errors are recorded in the status result.
 */
export async function discoverCatalog(llm) {
  const providers = llm.listProviders().map((entry) => ({ id: entry.id, name: entry.name || entry.id }))
  const rows = []
  for (const provider of providers) {
    const row = { ...provider, models: [], error: undefined }
    try {
      const models = await llm.listModels(provider.id)
      row.models = models.map((model) => ({
        id: model.id,
        name: model.name || model.id,
      }))
    } catch (error) {
      row.error = error instanceof Error ? error.message : String(error)
    }
    rows.push(row)
  }
  return rows
}

function pickModel(spec, catalog) {
  const modelIds = [...new Set(spec.models.map((id) => id.toLowerCase()))]
  const byPreference = []
  if (spec.provider !== 'auto') {
    const explicit = catalog.find((provider) => provider.id === spec.provider)
    if (explicit) byPreference.push(explicit)
  } else {
    for (const preferred of spec.providers) {
      const provider = catalog.find((entry) => entry.id === preferred)
      if (provider) byPreference.push(provider)
    }
    for (const provider of catalog) {
      if (!byPreference.includes(provider)) byPreference.push(provider)
    }
  }
  for (const provider of byPreference) {
    for (const modelId of modelIds) {
      const model = provider.models.find((entry) => entry.id.toLowerCase() === modelId)
      if (model) return { provider, model }
    }
  }
  return undefined
}

/** Provider name used for one CLI role in the DSH subagent registry. */
export function cliProviderName(roleId) {
  return `chllm-sota-cli-${roleId}`
}

function resolveCliRole(id, spec, cli) {
  const detection = cli && cli[spec.cli]
  const command = spec.cli === 'kimi' ? 'kimi' : 'mcode'
  const providerName = spec.cli === 'kimi' ? 'Kimi Code CLI' : 'MiniMax Code CLI'
  const provider = spec.cli === 'kimi' ? 'kimi-cli' : 'minimax-cli'
  const model = spec.cli === 'kimi'
    ? (spec.cliModel || 'k3.2-flash')
    : (spec.cliModel || 'cli-default')
  const modelName = spec.cli === 'kimi'
    ? (model === 'k3.2-flash' ? 'Kimi K3.2 Flash (CLI)' : `Kimi CLI · ${model}`)
    : (spec.cliModel || 'MiniMax Code CLI')
  if (detection && detection.available) {
    return {
      id,
      label: spec.label,
      purpose: spec.purpose,
      available: true,
      transport: 'cli',
      cli: spec.cli,
      command,
      executable: detection.path || command,
      provider,
      providerName,
      model,
      modelName,
      subagentProvider: cliProviderName(id),
      reasoningEffort: spec.reasoningEffort,
    }
  }
  return {
    id,
    label: spec.label,
    purpose: spec.purpose,
    available: false,
    transport: 'cli',
    cli: spec.cli,
    command,
    executable: detection && detection.path ? detection.path : null,
    provider,
    providerName,
    model,
    modelName,
    subagentProvider: cliProviderName(id),
    reasoningEffort: spec.reasoningEffort,
    reason: `未找到 ${providerName}：请安装命令行 Agent，并确认 \`${command}\` 在启动 DSH 的 PATH 中。`,
  }
}

function unavailableRole(id, spec, catalog, reason) {
  return {
    id,
    label: spec.label,
    purpose: spec.purpose,
    available: false,
    requestedProvider: spec.provider,
    provider: spec.provider === 'auto' ? null : spec.provider,
    model: spec.model,
    modelName: spec.model,
    acceptedModels: [...spec.models],
    reasoningEffort: spec.reasoningEffort,
    reason,
  }
}

/** Resolve one role against either the live DSH model catalog or local CLIs. */
export function resolveRole(id, spec, catalog, cli = {}) {
  if (spec.transport === 'cli') return resolveCliRole(id, spec, cli)
  const selected = pickModel(spec, catalog)
  if (selected) {
    return {
      id,
      label: spec.label,
      purpose: spec.purpose,
      available: true,
      requestedProvider: spec.provider,
      provider: selected.provider.id,
      providerName: selected.provider.name,
      model: selected.model.id,
      modelName: selected.model.name,
      acceptedModels: [...spec.models],
      reasoningEffort: spec.reasoningEffort,
    }
  }
  let reason
  if (spec.provider !== 'auto') {
    const provider = catalog.find((entry) => entry.id === spec.provider)
    reason = provider
      ? `提供方 ${spec.provider} 已注册，但模型目录中没有 ${spec.models.join(' / ')}。`
      : `提供方路由 ${spec.provider} 未注册。`
  } else {
    const seen = catalog.flatMap((provider) => provider.models.map((model) => `${provider.id}/${model.id}`))
    reason = `DSH 的模型目录中没有 ${spec.models.join(' / ')}${seen.length ? `（当前可见：${seen.slice(0, 12).join('、')}${seen.length > 12 ? ' 等' : ''}）` : '（当前没有可用模型路由）'}。`
  }
  return unavailableRole(id, spec, catalog, reason)
}

/** Resolve every role against a catalog snapshot. */
export function resolveRoles(definitions, catalog, cli = {}) {
  const roles = {}
  for (const [id, spec] of Object.entries(definitions)) {
    roles[id] = resolveRole(id, spec, catalog, cli)
  }
  return roles
}

/** Only an ordinary top-level Session is a human-facing commander session. */
export function isOrdinaryRootAgent(agent) {
  const header = agent && agent.session && agent.session.header
  return Boolean(header)
    && header.origin === undefined
    && header.parentSession === undefined
    && !header.delegationDepth
}

function isHumanMessage(message) {
  return Boolean(message && message.source && message.source.kind === 'user')
}

function readableError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the commander's prompt from the current role state. It deliberately
 * names roles rather than exposing a global default configuration.
 */
export function buildCommanderPrompt(definitions, roles) {
  const lines = []
  for (const id of DELEGATE_ROLES) {
    const spec = definitions[id]
    const role = roles[id]
    const routing = role && role.available
      ? `${role.providerName || role.provider} / ${role.modelName || role.model}`
      : `未就绪（${spec.transport === 'cli' ? `需要命令行 ${spec.cli === 'kimi' ? 'kimi' : 'mcode'}` : `目标 ${spec.model}`}）`
    lines.push(`- role="${id}"（${spec.label}，${routing}）：${spec.purpose}`)
  }
  return [
    '你目前是这个 DSH 多模型协作会话的**总指挥**，对用户的目标和最终结果负责。插件已启用分工模式；即便你亲自使用工具，也不要忘记先拆解、分派、验收。',
    '',
    '可用角色（通过 `team_delegate` 的 role 参数选择）：',
    ...lines,
    '',
    '工作规则：',
    '1. 你拥有当前 DSH 会话提供的全部工具（文件系统、PowerShell、搜索、网页、目标/待办等）。需要事实时先读仓库或调用工具核实，不要臆造文件、测试结果或命令输出。跨模型分工时用 `team_delegate`：executor 会启动独立 DSH 子会话，reviewer/designer/video 会启动独立命令行 Agent 子进程并在完成后把结果送回来。',
    '2. 只有你能调用 `team_delegate`。调用前写一份完整、自包含的任务书（task 参数）：目标、已确认背景与事实、涉及路径、接口/数据结构契约、写入边界、验收标准、测试方式和交付格式。子代理看不到本对话，也不会自动读取你脑中的全局计划；不要把任务拆解成一句口号。不要把 API Key、令牌等秘密写进任务书。',
    '3. 小问题可直接回答；非平凡任务按需分派。独立的子任务可在同一轮并行调用 `team_delegate`。派发后继续做可以并行做的事，或者结束本轮等待系统通知；系统会在子代理完成后唤醒你，不要轮询。reviewer 和 designer/video 是外部 CLI Agent，运行在自己的会话中并使用各自的文件/终端等工具，不支持 `send_message`；返工请重新 `team_delegate` 并附上上一轮反馈和完整任务书。',
    '4. 默认流水线：你规划并写任务书；role="executor" 的 DeepSeek V4.1 Flash 负责后端/代码实现与测试；role="designer" 的 MiniMax Code CLI 负责前端设计和界面实现；role="video" 的 MiniMax Code CLI 负责视频生成与产出，它们会使用自己 Agent 的工具。给前端/视频的任务书必须写清页面或视频目标、素材、验收标准。',
    '5. 生图通过已安装的 dsh-image-gen 插件（千问）完成：需要图片时由你自己（或 DSH 原生 worker）调用 `generate_image` / `generate_images` / `edit_image`，把生成结果的路径或文件链接写进给 CLI worker 的任务书。外部 CLI Agent 看不到 DSH 的工具，不要让它们调用 `generate_image`；也不要编造图片结果。图片产物作为文件链接交给用户。',
    '6. 交付前至少调用一次 role="reviewer" 的 Kimi K3.2 Flash（Kimi Code CLI）做独立审核。给审核员的任务书必须包含原始需求摘要、改动清单或文件链接、测试证据和已知风险。若审核不通过，按意见让对应执行者修复（CLI 审核员如需复审就重新派发），直到关键问题关闭后才向用户汇总。',
    '7. 如果某个角色显示“未就绪”，不要假装它完成了工作，也不要悄悄换成别的模型；直接告诉用户缺少哪个 CLI 命令或 DSH 模型路由。',
    '8. 最终答复用用户的语言说明：做了什么、涉及哪些文件或产物、验证情况、未解决的风险。不要把未经核验的中间结论写成事实。',
  ].join('\n')
}

function inspectIntegrations(tools) {
  let names = []
  try {
    names = tools && typeof tools.getAll === 'function'
      ? tools.getAll().map((definition) => definition.name)
      : []
  } catch {
    names = []
  }
  const imageTools = names.filter((name) => IMAGE_TOOL_NAMES.includes(name))
  const videoTools = names.filter((name) => VIDEO_TOOL_PATTERN.test(name))
  return {
    imageGen: {
      plugin: 'dsh-image-gen',
      available: imageTools.length > 0,
      tools: imageTools,
    },
    videoTools: {
      available: videoTools.length > 0,
      tools: videoTools.slice(0, 12),
    },
  }
}

function appendTail(previous, chunk, limit) {
  const combined = previous + chunk
  return combined.length > limit ? combined.slice(-limit) : combined
}

function truncateUtf8(text, limitBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= limitBytes) return text
  return buffer.subarray(buffer.length - limitBytes).toString('utf8').replace(/^\uFFFD+/, '')
}

function quoteWindowsArgument(value) {
  const text = String(value)
  if (!text) return '""'
  return /[\s"&|<>^()%!]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Spawn an already-resolved CLI. Windows .cmd/.bat shims go through cmd.exe. */
function spawnResolvedCommand(executable, args, options) {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable)) {
    const line = [executable, ...args].map(quoteWindowsArgument).join(' ')
    return spawn(line, { ...options, shell: true })
  }
  return spawn(executable, args, options)
}

/**
 * Translate one worker role into the documented non-interactive CLI call.
 * The prompt is always sent over stdin, never interpolated into a shell line.
 */
export function buildCliInvocation(spec, task) {
  if (spec.cli === 'kimi') {
    return {
      outputKind: 'kimi-stream-json',
      stdin: String(task ?? ''),
      args: [
        '--model', spec.cliModel || 'k3.2-flash',
        '--prompt', '--stdin',
        '--output-format', 'stream-json',
      ],
    }
  }
  if (spec.cli === 'minimax') {
    const args = ['exec', '--input', '-', '--input-format', 'text', '--output-format', 'json']
    if (spec.cliPermission) args.push('--permission', spec.cliPermission)
    if (spec.cliPromptMode) args.push('--prompt-mode', spec.cliPromptMode)
    if (spec.cliModel) args.push('--model', spec.cliModel)
    if (spec.reasoningEffort) args.push('--effort', spec.reasoningEffort)
    return {
      outputKind: 'minimax-json',
      stdin: String(task ?? ''),
      args,
    }
  }
  throw new Error(`不支持的 CLI 角色：${spec.cli}`)
}

/** Parse Kimi Code CLI's stream-json stdout and pick the final assistant text. */
export function parseKimiStreamOutput(stdout) {
  let finalText = ''
  let sessionId = null
  let sawJson = false
  let usage = null
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let event
    try {
      event = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!event || typeof event !== 'object') continue
    sawJson = true
    if (typeof event.session_id === 'string') sessionId = event.session_id
    if (event.usage && typeof event.usage === 'object') {
      usage = normalizeUsage(event.usage) || usage
    }
    if (event.role === 'assistant'
      && typeof event.content === 'string'
      && event.content.trim()
      && !(Array.isArray(event.tool_calls) && event.tool_calls.length > 0)) {
      finalText = event.content
    }
  }
  if (finalText.trim()) return { ok: true, text: finalText.trim(), sessionId, ...(usage ? { usage } : {}) }
  if (!sawJson && String(stdout).trim()) return { ok: true, text: String(stdout).trim(), sessionId, ...(usage ? { usage } : {}) }
  return { ok: false, error: 'Kimi Code CLI 已结束，但没有返回最终助手文本。', sessionId, ...(usage ? { usage } : {}) }
}

/** Parse MiniMax Code CLI's `mcode exec --output-format json` result. */
export function parseMinimaxJsonOutput(stdout) {
  let result
  try {
    result = JSON.parse(String(stdout).trim())
  } catch {
    return { ok: false, error: 'MiniMax Code CLI 的标准输出不是有效 JSON。' }
  }
  if (!result || typeof result !== 'object') {
    return { ok: false, error: 'MiniMax Code CLI 返回了空的执行结果。' }
  }
  const text = typeof result.output === 'string' ? result.output.trim() : ''
  const model = result.model && typeof result.model === 'object'
    ? String(result.model.modelId || result.model.id || result.model.providerId || '')
    : ''
  const usage = normalizeUsage(result.usage)
  if (result.status === 'succeeded') {
    if (!text) return { ok: false, error: 'MiniMax Code CLI 成功结束但没有返回最终文本。', model, usage }
    return { ok: true, text, model, usage }
  }
  let detail = ''
  if (result.error && typeof result.error === 'object') {
    detail = typeof result.error.message === 'string' ? result.error.message : JSON.stringify(result.error)
  } else if (typeof result.error === 'string') {
    detail = result.error
  }
  return {
    ok: false,
    error: `MiniMax Code CLI 返回状态 ${String(result.status || 'unknown')}${detail ? `：${detail}` : ''}`,
    model,
    usage,
  }
}

function kimiDataRoot(env = process.env) {
  return env.KIMI_CODE_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.kimi-code')
}

function findKimiSessionDir(sessionId, env = process.env) {
  if (typeof sessionId !== 'string' || !sessionId || /[\\/]/.test(sessionId) || sessionId.includes('..')) return null
  const root = kimiDataRoot(env)
  const indexFile = join(root, 'session_index.jsonl')
  try {
    if (existsSync(indexFile)) {
      let found = null
      for (const line of readFileSync(indexFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          const entry = JSON.parse(line)
          if (entry && entry.sessionId === sessionId && typeof entry.sessionDir === 'string') {
            const candidate = isAbsolute(entry.sessionDir) ? entry.sessionDir : join(root, entry.sessionDir)
            if (existsSync(candidate)) found = candidate
          }
        } catch {}
      }
      if (found) return found
    }
  } catch {}
  try {
    const sessionsRoot = join(root, 'sessions')
    if (!existsSync(sessionsRoot)) return null
    for (const entry of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const candidate = join(sessionsRoot, entry.name, sessionId)
      if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate
    }
  } catch {}
  return null
}

/**
 * Kimi Code CLI keeps authoritative per-call usage in its session wire log
 * (agents/<name>/wire.jsonl, event type "usage.record"). Read that log after
 * the CLI exits so reviewer token accounting does not depend on stream-json
 * exposing a usage event.
 */
export function readKimiUsageByModel(sessionId, env = process.env) {
  const sessionDir = findKimiSessionDir(sessionId, env)
  if (!sessionDir) return null
  const agentsDir = join(sessionDir, 'agents')
  if (!existsSync(agentsDir)) return null
  const byModel = {}
  try {
    for (const entry of readdirSync(agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const wireFile = join(agentsDir, entry.name, 'wire.jsonl')
      if (!existsSync(wireFile)) continue
      for (const line of readFileSync(wireFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (!event || event.type !== 'usage.record' || !event.usage) continue
        const usage = normalizeUsage(event.usage)
        if (!usage) continue
        const model = typeof event.model === 'string' && event.model.trim() ? event.model.trim() : 'kimi-default'
        byModel[model] = addUsage(byModel[model], usage)
      }
    }
  } catch {
    return null
  }
  const usage = Object.values(byModel).reduce((total, entry) => addUsage(total, entry), null)
  return usage ? { usage, byModel } : null
}

/**
 * Execute one CLI agent as a DSH-compatible external subagent run. The agent
 * uses its own login, tools, MCP configuration and workspace rules.
 */
export function runCliAgent({
  roleId,
  spec,
  task,
  cwd,
  signal,
  executable,
  spawnCommand = spawnResolvedCommand,
  env = process.env,
  timeoutMs = spec.timeoutMs || CLI_DEFAULT_TIMEOUT_MS,
  ledger = null,
  parentSessionId = null,
}) {
  if (signal && signal.aborted) throw new Error('CLI 任务在启动前已被取消。')
  const invocation = buildCliInvocation(spec, task)
  const id = randomUUID()
  const cliName = spec.cli === 'kimi' ? 'Kimi Code CLI' : 'MiniMax Code CLI'
  const initialModel = spec.cli === 'kimi'
    ? (spec.cliModel || 'k3.2-flash')
    : (spec.cliModel || 'cli-default')
  const record = ledger
    ? ledger.startRecord({
        id: `cli-${id}`,
        kind: 'cli_call',
        role: roleId,
        transport: 'cli',
        cli: spec.cli,
        model: initialModel,
        provider: spec.cli === 'kimi' ? 'kimi-cli' : 'minimax-cli',
        providerName: cliName,
        prompt: String(task ?? ''),
        sessionId: parentSessionId,
        parentSessionId,
        agentId: id,
        executable,
      })
    : null
  const recordId = record ? record.id : null

  function recordOutcome(status, extra = {}) {
    if (!ledger || !recordId) return
    try {
      const patch = { status }
      if (extra.error !== undefined) patch.error = extra.error
      if (extra.usage !== undefined && extra.usage !== null) patch.usage = extra.usage
      if (extra.usageByModel) patch.usageByModel = extra.usageByModel
      if (extra.model) patch.model = extra.model
      if (extra.finishReason) patch.finishReason = extra.finishReason
      ledger.finishRecord(recordId, patch)
    } catch {}
  }

  let child
  try {
    child = spawnCommand(executable, invocation.args, {
      cwd,
      env: { ...env, NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (error) {
    const message = `无法启动 ${spec.cli} CLI：${readableError(error)}`
    recordOutcome('failed', { error: message })
    throw new Error(message)
  }

  let settled = false
  let timedOut = false
  let aborted = false
  let cancelledByDispose = false
  let stdout = ''
  let stdoutTruncated = false
  let stderrTail = ''
  let resolveResult
  const result = new Promise((resolve) => { resolveResult = resolve })
  let killIssued = false
  let forceTimer
  let timeoutTimer

  function terminateChild() {
    if (!child || !child.pid) {
      try { child.kill?.() } catch {}
      return
    }
    if (process.platform === 'win32') {
      if (killIssued) return
      killIssued = true
      execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, (error) => {
        if (error) {
          try { child.kill() } catch {}
        }
      })
      return
    }
    if (killIssued) return
    killIssued = true
    try { child.kill('SIGTERM') } catch {}
    forceTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 2000)
    forceTimer.unref?.()
  }

  function finish(code, exitSignal, spawnError) {
    if (settled) return
    settled = true
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (forceTimer) clearTimeout(forceTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    if (spawnError) {
      const diagnostic = truncateUtf8(`启动 ${spec.cli} CLI 失败：${readableError(spawnError)}`, 4000)
      recordOutcome('failed', { error: diagnostic })
      resolveResult({
        output: [],
        stopReason: 'error',
        diagnostic,
      })
      return
    }
    if (aborted || cancelledByDispose) {
      recordOutcome('cancelled', { error: 'CLI 任务已取消。' })
      resolveResult({
        output: [],
        stopReason: 'aborted',
        diagnostic: truncateUtf8('CLI 任务已取消。', 4000),
      })
      return
    }
    if (timedOut) {
      const diagnostic = truncateUtf8(`${spec.cli} CLI 执行超时（${Math.round(timeoutMs / 1000)} 秒）。`, 4000)
      recordOutcome('failed', { error: diagnostic })
      resolveResult({
        output: [],
        stopReason: 'error',
        diagnostic,
      })
      return
    }
    const parsed = invocation.outputKind === 'kimi-stream-json'
      ? parseKimiStreamOutput(stdout)
      : parseMinimaxJsonOutput(stdout)
    let usedModel = initialModel
    if (spec.cli === 'minimax' && parsed.model) usedModel = parsed.model
    let usage = parsed.usage || null
    let usageByModel = null
    if (ledger && invocation.outputKind === 'kimi-stream-json' && parsed.sessionId) {
      const wireUsage = readKimiUsageByModel(parsed.sessionId, env)
      if (wireUsage) {
        usage = wireUsage.usage
        usageByModel = wireUsage.byModel
      }
    }
    if (!usageByModel && usage && usedModel) usageByModel = { [usedModel]: usage }
    const exitInfo = typeof code === 'number' ? `退出码 ${code}` : `终止信号 ${exitSignal || 'unknown'}`
    if (code !== 0) {
      const diagnostic = truncateUtf8(`${spec.cli} CLI 执行失败（${exitInfo}）。${stderrTail.trim() ? `\n${stderrTail.trim()}` : ''}`, 4000)
      recordOutcome('failed', {
        error: diagnostic,
        usage,
        usageByModel,
        model: usedModel,
        finishReason: `exit-${String(code)}`,
      })
      resolveResult({
        output: parsed.ok ? [{ type: 'text', text: parsed.text }] : [],
        stopReason: 'error',
        diagnostic,
      })
      return
    }
    if (!parsed.ok) {
      const extra = stdoutTruncated ? ' CLI 输出过大，已截断解析。' : ''
      const diagnostic = truncateUtf8(`${parsed.error}${extra}${stderrTail.trim() ? `\n${stderrTail.trim()}` : ''}`, 4000)
      recordOutcome('failed', { error: diagnostic, usage, usageByModel, model: usedModel })
      resolveResult({
        output: [],
        stopReason: 'error',
        diagnostic,
      })
      return
    }
    recordOutcome('completed', { usage, usageByModel, model: usedModel, finishReason: 'completed' })
    resolveResult({ output: [{ type: 'text', text: parsed.text }], stopReason: 'completed' })
  }

  const onAbort = () => {
    aborted = true
    terminateChild()
  }
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  }
  child.stdout?.setEncoding?.('utf8')
  child.stderr?.setEncoding?.('utf8')
  child.stdout?.on('data', (chunk) => {
    if (stdout.length >= CLI_OUTPUT_LIMIT) {
      stdoutTruncated = true
      return
    }
    const next = String(chunk)
    if (stdout.length + next.length > CLI_OUTPUT_LIMIT) {
      stdoutTruncated = true
      stdout += next.slice(0, CLI_OUTPUT_LIMIT - stdout.length)
    } else {
      stdout += next
    }
  })
  child.stderr?.on('data', (chunk) => {
    stderrTail = appendTail(stderrTail, String(chunk), CLI_STDERR_LIMIT)
  })
  child.on('error', (error) => finish(null, null, error))
  child.on('close', (code, exitSignal) => finish(code, exitSignal, null))
  child.stdin?.on('error', () => {})
  try {
    child.stdin?.end(invocation.stdin, 'utf8')
  } catch {}

  timeoutTimer = setTimeout(() => {
    timedOut = true
    terminateChild()
  }, timeoutMs)
  timeoutTimer.unref?.()

  const run = {
    id,
    result,
    async dispose() {
      if (!settled) {
        cancelledByDispose = true
        terminateChild()
      }
      await result.catch(() => undefined)
    },
  }
  return run
}

/** DSH external subagent provider backed by one CLI role's non-interactive command. */
export function createCliSubagentProvider({
  roleId,
  spec,
  findCommand = findExecutable,
  spawnCommand = spawnResolvedCommand,
  env = process.env,
  platform = process.platform,
  ledger = null,
}) {
  const command = spec.cli === 'kimi' ? 'kimi' : 'mcode'
  return {
    name: cliProviderName(roleId),
    inheritsParentContext: false,
    capabilities: {
      agentOptions: false,
      agentPreset: false,
      outputSchema: false,
      depthLimit: false,
    },
    async start(request) {
      const executable = findCommand(command, { platform, env })
      if (!executable) throw new Error(`未找到 ${command} CLI，无法启动 ${roleId} 角色。`)
      const task = (request.prompt || [])
        .map((block) => block && block.type === 'text' && typeof block.text === 'string' ? block.text : '')
        .filter(Boolean)
        .join('\n\n')
      return runCliAgent({
        roleId,
        spec,
        task,
        cwd: request.cwd,
        signal: request.signal,
        executable,
        spawnCommand,
        env,
        timeoutMs: spec.timeoutMs || CLI_DEFAULT_TIMEOUT_MS,
        ledger,
        parentSessionId: request.parent ? request.parent.id : null,
      })
    },
  }
}

function makeDelegateTool(ctx, definitions, state) {
  const roles = DELEGATE_ROLES.map((id) => `${id}（${definitions[id].label}）`).join('、')
  const parameters = {
    type: 'object',
    additionalProperties: false,
    properties: {
      role: {
        type: 'string',
        enum: DELEGATE_ROLES,
        description: `要使用的 worker 角色：${roles}。`,
      },
      description: {
        type: 'string',
        description: '3–5 个词的简短任务标题，用于界面显示。',
      },
      task: {
        type: 'string',
        description: '完整、自包含的任务书。worker 只能看到这份文字以及它自己的系统提示/工具（DSH 子会话或独立 CLI Agent）；写明目标、背景、路径、接口、限制、验收标准和回报格式。',
      },
      name: {
        type: 'string',
        description: '可选的子代理名（小写字母、数字、连字符，1–32 字符）；省略时由 DSH 自动命名。',
      },
    },
    required: ['role', 'description', 'task'],
  }
  const outputSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string' },
      name: { type: 'string' },
      role: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
    },
    required: ['kind', 'name', 'role', 'provider', 'model'],
  }
  return {
    name: DELEGATE_TOOL,
    description: `把一项完整任务按角色交给独立的专家 worker。executor 使用 DSH 原生子会话；reviewer 使用 Kimi Code CLI（k3.2-flash），designer/video 使用 MiniMax Code CLI，让它们用自己的 Agent 工具在共享工作区工作。role 可为 ${DELEGATE_ROLES.join(' / ')}。此工具只能由总指挥（顶层会话）调用；worker 看不到当前对话，只会收到 task 文本。完成后系统会送来结果，不需要轮询。`,
    parameters,
    output: {
      schema: outputSchema,
      render(_args, value) {
        return [{
          type: 'text',
          text: `已把 ${value.role} 任务交给 ${value.name}（${value.provider} / ${value.model}）。完成后系统会自动把结果送回；期间可以继续处理其他工作。`,
        }]
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec && exec.agent
      if (!parent) throw new Error('team_delegate 需要由总指挥会话调用。')
      if (!isOrdinaryRootAgent(parent)) {
        throw new Error('team_delegate 只能由顶层总指挥会话调用；子代理请直接完成当前任务并回报。')
      }
      if (!definitions[args.role]) throw new Error(`未知角色：${args.role}`)

      let role = state.roles[args.role]
      if (!role || !role.available) {
        await refreshRoles()
        role = state.roles[args.role]
      }
      if (!role || !role.available) {
        throw new Error(`角色 ${args.role} 尚未就绪：${role ? role.reason : '模型路由或 CLI 未解析'}。`)
      }
      const isCli = role.transport === 'cli'
      let delegationId = null
      if (!isCli) {
        const delegation = state.activity.startRecord({
          kind: 'delegation',
          role: args.role,
          transport: 'dsh',
          model: role.model,
          modelName: role.modelName,
          provider: role.provider,
          providerName: role.providerName,
          prompt: args.task,
          sessionId: parent.id,
          parentSessionId: parent.id,
        })
        delegationId = delegation.id
      }
      const request = isCli
        ? {
            provider: role.subagentProvider,
            label: args.description,
            prompt: [{ type: 'text', text: args.task }],
            parent,
            signal: exec.signal,
            delivery: 'parent',
          }
        : {
            provider: 'spawn',
            label: args.description,
            prompt: [{ type: 'text', text: args.task }],
            parent,
            agentOptions: {
              provider: role.provider,
              model: role.model,
              ...(role.reasoningEffort ? { reasoningEffort: role.reasoningEffort } : {}),
            },
            maxDepth: 1,
            signal: exec.signal,
            delivery: 'parent',
          }
      if (args.name) request.name = args.name
      let started
      try {
        started = await ctx.subagents.startActivation(request)
      } catch (error) {
        const message = `委派给 ${args.role}（${isCli ? role.providerName : 'DSH 原生子代理'}）失败：${readableError(error)}`
        if (delegationId) state.activity.finishRecord(delegationId, { status: 'failed', error: message })
        throw new Error(message)
      }
      if (delegationId) {
        state.activity.updateRecord(delegationId, {
          ...(started.childId ? { agentId: started.childId } : {}),
          ...(started.name ? { name: started.name } : {}),
        })
        if (started.childId) {
          state.workerDelegations.set(started.childId, { role: args.role, delegationId })
          state.activity.assignAgentRole(started.childId, args.role, delegationId)
          state.activity.recomputeDelegationUsage(delegationId)
        }
        if (started.result && typeof started.result.then === 'function') {
          started.result.then((result) => {
            state.activity.recomputeDelegationUsage(delegationId)
            const status = result && result.stopReason === 'completed'
              ? 'completed'
              : result && result.stopReason === 'aborted'
                ? 'cancelled'
                : 'failed'
            state.activity.finishRecord(delegationId, {
              status,
              ...(result && result.stopReason ? { finishReason: result.stopReason } : {}),
              ...(status === 'failed' ? { error: (result && result.diagnostic) || '子代理未成功完成。' } : {}),
            })
          }, (error) => {
            state.activity.finishRecord(delegationId, { status: 'failed', error: readableError(error) })
          })
        }
      }
      return {
        kind: 'activation',
        name: started.name,
        role: args.role,
        provider: role.provider,
        model: role.model,
      }
    },
  }

  async function refreshRoles() {
    if (state.disposed) throw new Error('多模型协作插件已关闭。')
    try {
      await state.refresh()
    } catch (error) {
      throw new Error(`刷新模型/CLI 可用性失败：${readableError(error)}`)
    }
  }
}

function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

const WINDOWS_CLIENT_PROBE = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$startMenuRoots = @(
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
)
$wsh = New-Object -ComObject WScript.Shell
$processes = @(Get-Process -ErrorAction SilentlyContinue)
$uninstallEntries = @(
  Get-ItemProperty -Path @(
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
  ) -ErrorAction SilentlyContinue
)

function Get-ClientInstallState {
  param(
    [string[]]$ProcessNames,
    [string]$ShortcutPattern,
    [string]$ExecutablePattern,
    [string[]]$KnownPaths,
    [string]$UninstallPattern
  )

  $sources = @()
  $running = $false
  $installPath = $null

  foreach ($process in $processes) {
    if ($ProcessNames -contains $process.ProcessName) {
      $running = $true
      $sources += 'process'
      try {
        if (-not $installPath -and $process.Path -and (Test-Path -LiteralPath $process.Path -PathType Leaf)) {
          $installPath = $process.Path
        }
      } catch {}
    }
  }

  foreach ($root in $startMenuRoots) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    foreach ($link in @(Get-ChildItem -LiteralPath $root -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue)) {
      if ($link.BaseName -notmatch $ShortcutPattern) { continue }
      try {
        $target = $wsh.CreateShortcut($link.FullName).TargetPath
        if ($target -and (Split-Path -Leaf $target) -match $ExecutablePattern -and (Test-Path -LiteralPath $target -PathType Leaf)) {
          $sources += 'start-menu'
          if (-not $installPath) { $installPath = $target }
        }
      } catch {}
    }
  }

  foreach ($installed in $uninstallEntries) {
    if ($installed.DisplayName -and $installed.DisplayName -match $UninstallPattern) {
      $sources += 'registry'
    }
  }

  foreach ($candidate in $KnownPaths) {
    if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
      $sources += 'filesystem'
      if (-not $installPath) { $installPath = $candidate }
    }
  }

  $version = $null
  if ($installPath) {
    try { $version = (Get-Item -LiteralPath $installPath).VersionInfo.FileVersion } catch {}
  }

  return [pscustomobject]@{
    installed = ($sources.Count -gt 0)
    running = $running
    installPath = $installPath
    version = $version
    sources = @($sources | Select-Object -Unique)
  }
}

$localAppData = $env:LOCALAPPDATA
$knownKimi = @()
$knownMiniMax = @()
if ($localAppData) {
  $knownKimi += (Join-Path $localAppData 'Programs\Kimi\Kimi.exe')
  $knownKimi += (Join-Path $localAppData 'Kimi\Kimi.exe')
  $knownMiniMax += (Join-Path $localAppData 'Programs\MiniMax Code\MiniMax Code.exe')
  $knownMiniMax += (Join-Path $localAppData 'MiniMax Code\MiniMax Code.exe')
}
if ($env:ProgramFiles) {
  $knownKimi += (Join-Path $env:ProgramFiles 'Kimi\Kimi.exe')
  $knownMiniMax += (Join-Path $env:ProgramFiles 'MiniMax Code\MiniMax Code.exe')
}
$programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
if ($programFilesX86) {
  $knownKimi += (Join-Path $programFilesX86 'Kimi\Kimi.exe')
  $knownMiniMax += (Join-Path $programFilesX86 'MiniMax Code\MiniMax Code.exe')
}

$result = [pscustomobject]@{
  clients = [pscustomobject]@{
    kimi = (Get-ClientInstallState -ProcessNames @('Kimi') -ShortcutPattern '(?i)kimi' -ExecutablePattern '(?i)^kimi\.exe$' -KnownPaths $knownKimi -UninstallPattern '(?i)^kimi(\s+desktop)?$')
    minimax = (Get-ClientInstallState -ProcessNames @('MiniMax Code') -ShortcutPattern '(?i)minimax' -ExecutablePattern '(?i)^minimax(\s+code)?\.exe$' -KnownPaths $knownMiniMax -UninstallPattern '(?i)^minimax(\s+code)?$')
  }
}
$result | ConvertTo-Json -Depth 6 -Compress
`

function unavailableClient() {
  return {
    installed: null,
    running: null,
    installPath: null,
    version: null,
    sources: [],
  }
}

function normalizeDetectedClient(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    installed: typeof source.installed === 'boolean' ? source.installed : false,
    running: source.running === true,
    installPath: nonEmptyString(source.installPath) ?? null,
    version: nonEmptyString(source.version) ?? null,
    sources: Array.isArray(source.sources)
      ? source.sources.filter((entry) => typeof entry === 'string')
      : [],
  }
}

async function runWindowsClientProbe() {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const powershell = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  const encoded = Buffer.from(WINDOWS_CLIENT_PROBE, 'utf16le').toString('base64')
  let stdout
  try {
    const result = await execFileAsync(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024, windowsHide: true },
    )
    stdout = result.stdout
  } catch (error) {
    throw new Error(`Windows 客户端检测执行失败：${readableError(error)}`)
  }

  const text = String(stdout).replace(/^\uFEFF/, '').trim()
  if (!text) throw new Error('Windows 客户端检测没有返回结果。')
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`Windows 客户端检测结果无法解析：${readableError(error)}`)
  }
}

/**
 * Read-only local environment probe for the initialization button. On Windows
 * it looks for the desktop clients through running processes, Start Menu
 * shortcuts, uninstall entries and common install paths. It never installs or
 * changes anything, and it does not read credentials or API configuration.
 */
export async function detectLocalEnvironment({
  platform = process.platform,
  runWindowsProbe = runWindowsClientProbe,
  env = process.env,
  exists = existsSync,
} = {}) {
  const cli = detectCliAgents({ platform, env, exists })
  if (platform !== 'win32') {
    return {
      platform,
      supported: false,
      clients: {
        kimi: unavailableClient(),
        minimax: unavailableClient(),
      },
      cli,
    }
  }

  const raw = await runWindowsProbe()
  if (!raw || typeof raw !== 'object' || !raw.clients || typeof raw.clients !== 'object') {
    throw new Error('Windows 客户端检测结果格式无效。')
  }

  return {
    platform: 'win32',
    supported: true,
    clients: {
      kimi: normalizeDetectedClient(raw.clients.kimi),
      minimax: normalizeDetectedClient(raw.clients.minimax),
    },
    cli,
  }
}

/** Default JSONL ledger lives outside the repository, in the DSH home. */
export function defaultActivityPath(env = process.env) {
  const home = nonEmptyString(env.DSH_HOME)
    || join(nonEmptyString(env.USERPROFILE) || nonEmptyString(env.HOME) || homedir(), '.dsh')
  return join(home, 'chllm-sota', 'activity.jsonl')
}

/**
 * DSH host entry. Called once when the bundle is enabled in the Plugins page
 * and disposed when it is disabled; all runtime effects are owned by ctx.
 */
export async function apply(ctx, rawConfig = {}, options = {}) {
  const definitions = normalizeRoleDefinitions(rawConfig)
  const detectEnvironment = typeof options.detectLocalEnvironment === 'function'
    ? options.detectLocalEnvironment
    : detectLocalEnvironment
  const detectCli = typeof options.detectCliAgents === 'function'
    ? options.detectCliAgents
    : detectCliAgents
  const state = {
    definitions,
    catalog: [],
    cli: {},
    roles: {},
    disposed: false,
    refresh: undefined,
  }
  let refreshSeq = 0
  state.refresh = async function refresh() {
    const seq = ++refreshSeq
    const catalog = await discoverCatalog(ctx.llm)
    const cli = await detectCli()
    const roles = resolveRoles(definitions, catalog, cli)
    if (state.disposed || seq !== refreshSeq) return
    state.catalog = catalog
    state.cli = cli
    state.roles = roles
  }
  try {
    await state.refresh()
  } catch (error) {
    // The host can still load; a status read or the next prompt retries.
    console.warn('chllm-sota: initial model catalog read failed:', readableError(error))
  }

  const managed = new Map()

  function log(level, ...args) {
    try {
      const logger = ctx.logger
      if (logger && typeof logger[level] === 'function') logger[level]('chllm-sota:', ...args)
      else console.warn('chllm-sota:', ...args)
    } catch {}
  }

  const activity = options.activity || new ActivityLog({
    path: Object.prototype.hasOwnProperty.call(options, 'activityPath')
      ? options.activityPath
      : defaultActivityPath(),
    onWriteError: (error) => log('warn', 'activity log write failed:', readableError(error)),
  })
  state.activity = activity
  const activeAttempts = new Map()
  const workerDelegations = new Map()
  state.workerDelegations = workerDelegations

  function disposeManagedAgent(agent, restoreModel) {
    const entry = managed.get(agent.id)
    if (!entry) return
    managed.delete(agent.id)
    for (let index = entry.disposers.length - 1; index >= 0; index -= 1) {
      try { entry.disposers[index]() } catch {}
    }
    if (restoreModel && entry.baseline) {
      try {
        if (sameRoute(agent.model.current(), entry.route)) agent.model.select(entry.baseline)
      } catch (error) {
        log('warn', 'restore model failed:', readableError(error))
      }
    }
  }

  /**
   * Attach the commander prompt and role tool to an ordinary root Session and
   * select the configured Kimi route for its next step. Only runs while this
   * bundle is active. Idempotent per Agent.
   */
  function ensureCommander(agent) {
    if (state.disposed || !isOrdinaryRootAgent(agent)) return false
    const route = state.roles.commander
    if (!route || !route.available) return false
    if (managed.has(agent.id)) return true
    const target = {
      provider: route.provider,
      model: route.model,
      ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    }
    const defaultModel = ctx.get ? ctx.get('agentDefaultModel') : ctx.agentDefaultModel
    const current = agent.model.current()
    const fallback = defaultModel && defaultModel.currentSelection ? defaultModel.currentSelection() : undefined
    // After a DSH restart the in-memory ownership map is gone while the
    // Session log may still carry the Kimi selection we made. Treat that
    // target selection as plugin-owned so disabling restores the real default.
    const baseline = current && !sameRoute(current, target) ? current : (fallback || current)
    const disposers = []
    try {
      disposers.push(agent.ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: PROMPT_ORDER,
        interpolate: false,
        text: () => buildCommanderPrompt(definitions, state.roles),
      }))
      disposers.push(agent.ctx.tools.register(makeDelegateTool(ctx, definitions, state)))
      agent.model.select(target)
      managed.set(agent.id, { baseline, route: target, disposers })
      return true
    } catch (error) {
      for (let index = disposers.length - 1; index >= 0; index -= 1) {
        try { disposers[index]() } catch {}
      }
      log('warn', 'could not attach commander to session:', readableError(error))
      return false
    }
  }

  function roleForAgent(agent) {
    if (isOrdinaryRootAgent(agent)) return { role: 'commander', delegationId: null }
    return workerDelegations.get(agent.id) || { role: 'subagent', delegationId: null }
  }

  // Observe every DSH model attempt (commander and native subagents). CLI
  // agents run outside DSH's LLM loop and are recorded by runCliAgent instead.
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    try {
      if (!agent || !frame || frame.attemptId === undefined) return
      const key = `${agent.id}:${String(frame.attemptId)}`
      if (frame.type === 'start') {
        const previous = activeAttempts.get(key)
        if (previous) {
          activity.finishRecord(previous.recordId, { status: 'interrupted', error: '模型尝试被新的尝试替换。' })
        }
        const selection = agent.model && typeof agent.model.current === 'function' ? agent.model.current() : undefined
        const info = roleForAgent(agent)
        const record = activity.startRecord({
          kind: 'model_call',
          role: info.role,
          transport: 'dsh',
          model: selection && selection.model ? selection.model : 'unknown',
          provider: selection && selection.provider ? selection.provider : null,
          reasoningEffort: selection && selection.reasoningEffort ? selection.reasoningEffort : null,
          sessionId: agent.id,
          parentSessionId: agent.session && agent.session.header ? agent.session.header.parentSession || null : null,
          agentId: agent.id,
          delegationId: info.delegationId || null,
          attemptId: String(frame.attemptId),
          turn: frame.turn,
          step: frame.step,
        })
        activeAttempts.set(key, {
          recordId: record.id,
          usage: null,
          finishReason: null,
          failureMessage: null,
        })
        return
      }
      const active = activeAttempts.get(key)
      if (!active) return
      if (frame.type === 'chunk') {
        const chunk = frame.chunk
        if (chunk && chunk.type === 'usage') {
          active.usage = normalizeUsage(chunk.usage) || active.usage
        } else if (chunk && chunk.type === 'finish') {
          active.finishReason = chunk.reason && chunk.reason.kind ? chunk.reason.kind : 'unknown'
          if (chunk.reason && chunk.reason.failure && chunk.reason.failure.message) {
            active.failureMessage = chunk.reason.failure.message
          }
        }
        return
      }
      if (frame.type !== 'end') return
      activeAttempts.delete(key)
      let status = 'completed'
      if (active.finishReason === 'error') status = 'failed'
      else if (active.finishReason === 'aborted') status = 'cancelled'
      else if (active.finishReason === 'max-tokens') status = 'completed'
      else if (frame.outcome && frame.outcome.kind === 'abandoned') status = 'cancelled'
      else if (frame.outcome && frame.outcome.eventType === 'assistant/attempt' && !active.finishReason) status = 'failed'
      const error = status === 'failed'
        ? (active.failureMessage || '模型调用失败或未产生可用结果。')
        : (status === 'cancelled' ? active.failureMessage || null : null)
      activity.finishRecord(active.recordId, {
        status,
        ...(active.usage ? { usage: active.usage } : {}),
        ...(active.finishReason ? { finishReason: active.finishReason } : {}),
        ...(error ? { error } : {}),
      })
      const info = workerDelegations.get(agent.id)
      if (info && info.delegationId && active.usage) {
        activity.addUsage(info.delegationId, active.usage)
      }
    } catch (error) {
      log('warn', 'activity stream hook failed:', readableError(error))
    }
  })

  ctx.on('agent/created', async ({ agent }) => {
    if (!isOrdinaryRootAgent(agent)) return
    try { await state.refresh() } catch (error) { log('warn', 'catalog refresh failed:', readableError(error)) }
    ensureCommander(agent)
  })

  // A user prompt in an already-open ordinary Session is also a new turn for
  // the collaboration mode after the bundle is enabled. The listener runs
  // before the waking step captures its model selection.
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isOrdinaryRootAgent(agent) || !isHumanMessage(message)) return
    ensureCommander(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    const entry = managed.get(agent.id)
    if (!entry) return
    managed.delete(agent.id)
    for (let index = entry.disposers.length - 1; index >= 0; index -= 1) {
      try { entry.disposers[index]() } catch {}
    }
  })

  ctx.on('llm/adapters-updated', () => {
    state.refresh().catch((error) => log('warn', 'catalog refresh failed:', readableError(error)))
  })

  for (const roleId of DELEGATE_ROLES) {
    const spec = definitions[roleId]
    if (spec.transport !== 'cli') continue
    const provider = createCliSubagentProvider({
      roleId,
      spec,
      ...(typeof options.cliFindCommand === 'function' ? { findCommand: options.cliFindCommand } : {}),
      ...(typeof options.cliSpawnCommand === 'function' ? { spawnCommand: options.cliSpawnCommand } : {}),
      ...(options.cliEnv ? { env: options.cliEnv } : {}),
      ...(options.cliPlatform ? { platform: options.cliPlatform } : {}),
      ledger: activity,
    })
    ctx.effect(
      () => ctx.subagents.registerProvider(provider),
      `chllm-sota: ${roleId} CLI subagent provider`,
    )
  }

  ctx.effect(() => () => {
    state.disposed = true
    refreshSeq += 1
    for (const agent of ctx.agents.list()) {
      if (managed.has(agent.id)) disposeManagedAgent(agent, true)
    }
    managed.clear()
    for (const active of activeAttempts.values()) {
      try {
        activity.finishRecord(active.recordId, {
          status: 'interrupted',
          ...(active.usage ? { usage: active.usage } : {}),
          error: '多模型协作插件已停用，未收到模型结束事件。',
        })
      } catch {}
    }
    activeAttempts.clear()
  }, 'chllm-sota: managed sessions')

  // Read-only status for the plugin page's configuration checks. It contains
  // no credentials and never calls a model.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return undefined
        }
        return (async () => {
          try { await state.refresh() } catch (error) { log('warn', 'status catalog refresh failed:', readableError(error)) }
          writeJson(res, 200, {
            ok: true,
            plugin: PLUGIN_NAME,
            version: PLUGIN_VERSION,
            enabled: !state.disposed,
            updatedAt: new Date().toISOString(),
            roles: state.roles,
            cli: state.cli,
            integrations: inspectIntegrations(ctx.tools),
          })
        })()
      },
    }), 'chllm-sota: status route')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: RECORDS_PATH,
      handler: (req, res) => {
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return undefined
        }
        let url
        try {
          url = new URL(req.url || '/', 'http://dsh.local')
        } catch {
          writeJson(res, 400, { ok: false, error: 'invalid-url' })
          return undefined
        }
        const id = url.searchParams.get('id')
        if (id) {
          const record = activity.get(id)
          if (!record) {
            writeJson(res, 404, { ok: false, error: 'record-not-found' })
            return undefined
          }
          writeJson(res, 200, { ok: true, plugin: PLUGIN_NAME, version: PLUGIN_VERSION, record })
          return undefined
        }
        const limitParam = Number.parseInt(url.searchParams.get('limit') || '100', 10)
        const offsetParam = Number.parseInt(url.searchParams.get('offset') || '0', 10)
        const limit = Number.isFinite(limitParam) ? Math.min(500, Math.max(1, limitParam)) : 100
        const offset = Number.isFinite(offsetParam) ? Math.max(0, offsetParam) : 0
        const filters = {
          limit,
          offset,
          kind: url.searchParams.get('kind') || undefined,
          role: url.searchParams.get('role') || undefined,
          model: url.searchParams.get('model') || undefined,
          status: url.searchParams.get('status') || undefined,
          sessionId: url.searchParams.get('sessionId') || undefined,
        }
        writeJson(res, 200, {
          ok: true,
          plugin: PLUGIN_NAME,
          version: PLUGIN_VERSION,
          generatedAt: new Date().toISOString(),
          storagePath: activity.path,
          persistenceError: activity.persistenceError,
          summary: activity.summary(),
          totalRecords: activity.records.size,
          records: activity.list(filters),
        })
        return undefined
      },
    }), 'chllm-sota: activity records route')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: INITIALIZE_PATH,
      handler: (req, res) => {
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return undefined
        }
        return (async () => {
          try {
            const environment = await detectEnvironment()
            const cli = environment && environment.cli ? environment.cli : await detectCli()
            writeJson(res, 200, {
              ok: true,
              plugin: PLUGIN_NAME,
              version: PLUGIN_VERSION,
              updatedAt: new Date().toISOString(),
              environment: { ...environment, cli },
            })
          } catch (error) {
            log('warn', 'environment detection failed:', readableError(error))
            writeJson(res, 500, {
              ok: false,
              plugin: PLUGIN_NAME,
              error: 'environment-detection-failed',
              message: readableError(error),
            })
          }
        })()
      },
    }), 'chllm-sota: initialize route')
  })
}
