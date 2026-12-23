import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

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
export const PLUGIN_NAME = '@local/chllm-sota'
export const PLUGIN_VERSION = '0.2.0'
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
    provider: 'auto',
    model: 'kimi-k3.1-pro',
    models: ['kimi-k3.1-pro'],
    providers: ['moonshotai-cn', 'moonshotai', 'kimi-coding'],
    reasoningEffort: 'max',
  },
  reviewer: {
    label: '审核',
    purpose: '独立审核实现、接口、测试证据和最终交付。',
    provider: 'auto',
    model: 'kimi-k3.2-flash',
    models: ['kimi-k3.2-flash', 'kimi-k3.2'],
    providers: ['moonshotai-cn', 'moonshotai'],
    reasoningEffort: 'high',
  },
  executor: {
    label: '执行者',
    purpose: '后端和代码实现、运行测试并交付可验证结果。',
    provider: 'auto',
    model: 'deepseek-flash',
    models: ['deepseek-flash', 'deepseek-v4.1-flash'],
    providers: ['deepseek-account', 'deepseek-official', 'deepseek'],
    reasoningEffort: 'high',
  },
  designer: {
    label: '前端设计',
    purpose: '前端界面设计、视觉实现与验收；可按需使用已安装的千问生图工具。',
    provider: 'auto',
    model: 'MiniMax-M4',
    models: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
    providers: ['minimax-cn', 'minimax'],
    reasoningEffort: 'high',
  },
  video: {
    label: '视频生成',
    purpose: '视频生成、剪辑或动效方案及视频产出。',
    provider: 'auto',
    model: 'MiniMax-M4',
    models: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'],
    providers: ['minimax-cn', 'minimax'],
    reasoningEffort: 'high',
  },
})

const DELEGATE_ROLES = ['executor', 'reviewer', 'designer', 'video']
const IMAGE_TOOL_NAMES = ['generate_image', 'generate_images', 'edit_image']
const VIDEO_TOOL_PATTERN = /video/i

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Merge optional plugin config over the built-in role table. */
export function normalizeRoleDefinitions(rawConfig = {}) {
  const rawRoles = rawConfig && typeof rawConfig === 'object' && rawConfig.roles && typeof rawConfig.roles === 'object'
    ? rawConfig.roles
    : {}
  const roles = {}
  for (const [id, defaults] of Object.entries(DEFAULT_ROLES)) {
    const raw = rawRoles[id] && typeof rawRoles[id] === 'object' ? rawRoles[id] : {}
    const explicitModel = nonEmptyString(raw.model)
    roles[id] = {
      ...defaults,
      ...raw,
      label: nonEmptyString(raw.label) || defaults.label,
      purpose: nonEmptyString(raw.purpose) || defaults.purpose,
      provider: nonEmptyString(raw.provider) || defaults.provider,
      model: explicitModel || defaults.model,
      models: explicitModel ? [explicitModel] : defaults.models,
      providers: defaults.providers,
      reasoningEffort: raw.reasoningEffort === null
        ? undefined
        : nonEmptyString(raw.reasoningEffort) || defaults.reasoningEffort,
    }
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

/** Resolve one role against the live DSH model catalog. */
export function resolveRole(id, spec, catalog) {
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
export function resolveRoles(definitions, catalog) {
  const roles = {}
  for (const [id, spec] of Object.entries(definitions)) {
    roles[id] = resolveRole(id, spec, catalog)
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
      : `未就绪（目标 ${spec.model}；必须先补齐模型路由）`
    lines.push(`- role="${id}"（${spec.label}，${routing}）：${spec.purpose}`)
  }
  return [
    '你目前是这个 DSH 多模型协作会话的**总指挥**，对用户的目标和最终结果负责。插件已启用分工模式；即便你亲自使用工具，也不要忘记先拆解、分派、验收。',
    '',
    '可用角色（通过 `team_delegate` 的 role 参数选择）：',
    ...lines,
    '',
    '工作规则：',
    '1. 你拥有当前 DSH 会话提供的全部工具（文件系统、PowerShell、搜索、网页、目标/待办、原生 subagent 等）。需要事实时先读仓库或调用工具核实，不要臆造文件、测试结果或命令输出。跨模型分工时优先用 `team_delegate`，它会为指定角色启动独立的 DSH 子会话，并把结果通过系统的完成通知送回。',
    '2. 只有你能调用 `team_delegate`。调用前写一份完整、自包含的任务书（task 参数）：目标、已确认背景与事实、涉及路径、接口/数据结构契约、写入边界、验收标准、测试方式和交付格式。子代理看不到本对话，也不会自动读取你脑中的全局计划；不要把任务拆解成一句口号。不要把 API Key、令牌等秘密写进任务书。',
    '3. 小问题可直接回答；非平凡任务按需分派。独立的子任务可在同一轮并行调用 `team_delegate`。派发后继续做可以并行做的事，或者结束本轮等待系统通知；系统会在子代理完成后唤醒你，不要轮询。需要补充要求或返工时，可对返回的子代理名使用 `send_message`。',
    '4. 默认流水线：你规划并写任务书；role="executor" 的 DeepSeek V4.1 Flash 负责后端/代码实现与测试；role="designer" 的 MiniMax 负责前端设计和界面实现；role="video" 的 MiniMax 负责视频生成与产出。给前端/视频的任务书必须写清页面或视频目标、素材、验收标准。',
    '5. 生图通过已安装的 dsh-image-gen 插件（千问）完成：由需要图片的 worker 调用 `generate_image` / `generate_images` / `edit_image`，不要让总指挥绕过该插件直接调用生图 API，也不要编造图片结果。图片产物作为文件链接交给用户。',
    '6. 交付前至少调用一次 role="reviewer" 的 Kimi K3.2 Flash 做独立审核。给审核员的任务书必须包含原始需求摘要、改动清单或文件链接、测试证据和已知风险。若审核不通过，按意见让对应执行者修复，再送审；直到关键问题关闭后才向用户汇总。',
    '7. 如果某个角色显示“未就绪”，不要假装它完成了工作，也不要悄悄换成别的模型；直接告诉用户缺少哪个模型路由或配置。',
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
        description: '完整、自包含的任务书。worker 只能看到这份文字以及它自己的 DSH 系统提示/工具；写明目标、背景、路径、接口、限制、验收标准和回报格式。',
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
    description: `把一项完整任务按角色委派给使用固定模型的独立 DSH 子会话。role 可为 ${DELEGATE_ROLES.join(' / ')}：executor 执行代码，reviewer 审核，designer 负责前端设计，video 负责视频产出。此工具只能由总指挥（顶层会话）调用；worker 看不到当前对话，只会收到 task 文本。完成后系统会送来结果，不需要轮询。`,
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
        throw new Error(`角色 ${args.role} 尚未就绪：${role ? role.reason : '模型路由未解析'}。请先在 DSH 的模型设置中配置对应模型。`)
      }
      const agentOptions = { provider: role.provider, model: role.model }
      if (role.reasoningEffort) agentOptions.reasoningEffort = role.reasoningEffort
      const request = {
        provider: 'spawn',
        label: args.description,
        prompt: [{ type: 'text', text: args.task }],
        parent,
        agentOptions,
        maxDepth: 1,
        signal: exec.signal,
        delivery: 'parent',
      }
      if (args.name) request.name = args.name
      let started
      try {
        started = await ctx.subagents.startActivation(request)
      } catch (error) {
        throw new Error(`委派给 ${args.role} 失败：${readableError(error)}`)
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
      throw new Error(`读取 DSH 模型目录失败：${readableError(error)}`)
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
} = {}) {
  if (platform !== 'win32') {
    return {
      platform,
      supported: false,
      clients: {
        kimi: unavailableClient(),
        minimax: unavailableClient(),
      },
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
  }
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
  const state = {
    definitions,
    catalog: [],
    roles: {},
    disposed: false,
    refresh: undefined,
  }
  let refreshSeq = 0
  state.refresh = async function refresh() {
    const seq = ++refreshSeq
    const catalog = await discoverCatalog(ctx.llm)
    const roles = resolveRoles(definitions, catalog)
    if (state.disposed || seq !== refreshSeq) return
    state.catalog = catalog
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

  ctx.effect(() => () => {
    state.disposed = true
    refreshSeq += 1
    for (const agent of ctx.agents.list()) {
      if (managed.has(agent.id)) disposeManagedAgent(agent, true)
    }
    managed.clear()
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
            integrations: inspectIntegrations(ctx.tools),
          })
        })()
      },
    }), 'chllm-sota: status route')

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
            writeJson(res, 200, {
              ok: true,
              plugin: PLUGIN_NAME,
              version: PLUGIN_VERSION,
              updatedAt: new Date().toISOString(),
              environment,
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
