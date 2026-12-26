import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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
export const WORKFLOWS_PATH = '/plugins/chllm-sota/workflows'
export const RECORDS_PATH = '/plugins/chllm-sota/records'
export const SESSION_STATUS_PATH = '/plugins/chllm-sota/session-status'
export const CLI_INSTALL_PATH = '/plugins/chllm-sota/cli/install'
export const PLUGIN_NAME = '@local/chllm-sota'
export const PLUGIN_VERSION = '0.8.0'
export const inject = ['llm', 'tools', 'subagents', 'agents']

const DELEGATE_TOOL = 'team_delegate'
const REQUIREMENTS_TOOL = 'confirm_requirements'
const PROMPT_SECTION = 'chllm-sota:commander'
const PROMPT_ORDER = 650
const WORKFLOW_STORE_VERSION = 1
const WORKFLOW_PROMPT_LIMIT = 6000
const execFileAsync = promisify(execFile)

export const DEFAULT_KIMI_CLI_MODEL = 'kimi-code/k3.2-flash'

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
    cliModel: DEFAULT_KIMI_CLI_MODEL,
    reasoningEffort: 'high',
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

/**
 * Installation guidance attached to the initial environment check. Desktop
 * apps and the workflow CLIs are separate products: having the Chat / Code
 * GUI open does not make `kimi` or `mcode` available on the command line.
 */
export const CLI_GUIDES = Object.freeze({
  kimi: Object.freeze({
    name: 'Kimi Code CLI',
    command: 'kimi',
    docsUrl: 'https://www.kimi.ai/zh-hans/help/kimi-code/cli-getting-started',
    install: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
    npm: 'npm install -g @moonshot-ai/kimi-code',
    login: 'kimi login',
    note: 'Windows 首次使用前还需安装 Git for Windows。',
    noteEn: 'On Windows, install Git for Windows before the first run.',
  }),
  minimax: Object.freeze({
    name: 'MiniMax Code CLI',
    command: 'mcode',
    docsUrl: 'https://code.minimax.cn/docs/cli/quick-start',
    install: 'irm https://filecdn.minimax.chat/public/install.ps1 | iex',
    npm: 'npm install -g @minimax-ai/code',
    login: 'mcode login',
    note: '安装后通常需要重新打开终端并登录。',
    noteEn: 'After installing, open a new terminal and sign in.',
  }),
})

export const DEFAULT_WORKFLOW_ID = 'standard'

/**
 * Presentation metadata for the five agent roles. A workflow assigns these
 * agents to the manager, requirements, backend, frontend, reviewer and video
 * slots; the base specs above remain the source of truth for routing.
 */
export const WORKFLOW_AGENT_META = Object.freeze({
  commander: Object.freeze({
    name: 'Kimi K3.1 Pro',
    short: 'K3.1 Pro',
    family: 'kimi',
    description: '负责项目规划、拆解任务、统筹管理与最终验收，是整个工作流的总指挥。',
    descriptionEn: 'Plans the project, breaks down work, coordinates the team, and owns final acceptance.',
  }),
  executor: Object.freeze({
    name: 'DeepSeek V4.1 Flash',
    short: 'V4.1 Flash',
    family: 'deepseek',
    description: '擅长后端、代码实现与严谨分析，适合做冷静可靠的执行者与需求参谋。',
    descriptionEn: 'Strong at backend engineering, coding, and rigorous analysis; a calm requirements partner and executor.',
  }),
  reviewer: Object.freeze({
    name: 'Kimi K3.2 Flash',
    short: 'K3.2 Flash',
    family: 'kimi',
    description: '独立审查实现、接口、测试证据与风险，只向总指挥反馈修改建议。',
    descriptionEn: 'Reviews implementation, interfaces, test evidence, and risks, and reports changes only to the lead.',
  }),
  designer: Object.freeze({
    name: 'MiniMax M4',
    short: 'MiniMax M4',
    family: 'minimax',
    description: '负责前端设计、界面实现与交互体验，通过 MiniMax Code CLI 执行。',
    descriptionEn: 'Owns frontend design, interface implementation, and interaction quality through the MiniMax Code CLI.',
  }),
  video: Object.freeze({
    name: 'MiniMax M4 · 视频',
    nameEn: 'MiniMax M4 · Video',
    short: 'M4 视频',
    family: 'minimax',
    description: '负责视频脚本、生成、剪辑或动效方案，通过 MiniMax Code CLI 执行。',
    descriptionEn: 'Owns video scripts, generation, editing, and motion concepts through the MiniMax Code CLI.',
  }),
})

/** Worker slots that can be offered to the manager through team_delegate. */
export const WORKFLOW_SLOT_SPECS = Object.freeze([
  Object.freeze({
    slot: 'backend',
    roleId: 'executor',
    label: '后端实现',
    labelEn: 'Backend',
    purpose: '负责后端与代码实现、接口、测试和可验证交付。',
    purposeEn: 'Backend and code implementation, interfaces, tests, and verifiable delivery.',
  }),
  Object.freeze({
    slot: 'frontend',
    roleId: 'designer',
    label: '前端实现',
    labelEn: 'Frontend',
    purpose: '负责前端设计、界面实现与交互体验。',
    purposeEn: 'Frontend design, interface implementation, and interaction quality.',
  }),
  Object.freeze({
    slot: 'reviewer',
    roleId: 'reviewer',
    label: '独立审查',
    labelEn: 'Review',
    purpose: '独立审核实现、接口、测试证据与风险，并把修改建议直接反馈给总指挥。',
    purposeEn: 'Independently reviews implementation, tests, and risks, then reports suggested changes directly to the lead.',
  }),
  Object.freeze({
    slot: 'video',
    roleId: 'video',
    label: '视频生成',
    labelEn: 'Video',
    purpose: '负责视频生成、剪辑或动效方案及视频产出。',
    purposeEn: 'Video generation, editing, and motion deliverables.',
  }),
])

const WORKFLOW_SLOT_LABELS = Object.freeze({
  manager: '项目总指挥',
  requirements: '需求澄清',
  backend: '后端实现',
  frontend: '前端实现',
  reviewer: '独立审查',
  video: '视频生成',
})

const WORKFLOW_SLOT_LABELS_EN = Object.freeze({
  manager: 'Project lead',
  requirements: 'Requirements',
  backend: 'Backend',
  frontend: 'Frontend',
  reviewer: 'Review',
  video: 'Video',
})

const BUILTIN_WORKFLOW_DRAFTS = [
  {
    id: 'standard',
    name: '标准协作',
    nameEn: 'Standard collaboration',
    tagline: '先厘清需求，再由 Kimi 统筹双线交付',
    taglineEn: 'Clarify first, then ship in parallel',
    description: '默认工作流：DeepSeek V4.1 Flash 先与你确认需求，Kimi K3.1 Pro 接手规划管理；DeepSeek 做后端、MiniMax M4 做前端并行开工，DeepSeek V4.1 Flash 独立审查并把修改意见直接反馈给总指挥。',
    descriptionEn: 'The default: DeepSeek V4.1 Flash clarifies requirements first, then Kimi K3.1 Pro plans and coordinates. DeepSeek builds the backend while MiniMax M4 builds the frontend in parallel, and DeepSeek V4.1 Flash independently reviews and reports directly to the lead.',
    manager: 'commander',
    requirements: 'executor',
    backend: 'executor',
    frontend: 'designer',
    reviewer: 'executor',
    video: null,
    parallel: true,
  },
  {
    id: 'ds-lead',
    name: 'DeepSeek 主理',
    nameEn: 'DeepSeek-led duo',
    tagline: 'DS 管全局也写后端，MiniMax 做前端',
    taglineEn: 'DeepSeek runs the show and the backend; MiniMax builds the frontend',
    description: '轻量二人组：DeepSeek V4.1 Flash 先与你确认需求，再兼任项目管理与后端实现；MiniMax M4 负责前端。关闭独立审查和视频，适合方向清晰、需要快速落地的项目。',
    descriptionEn: 'A lean pair: DeepSeek V4.1 Flash confirms requirements, then leads the project and builds the backend while MiniMax M4 builds the frontend. No separate review or video, good for focused projects with a clear direction.',
    manager: 'executor',
    requirements: 'self',
    backend: 'self',
    frontend: 'designer',
    reviewer: null,
    video: null,
    parallel: true,
  },
  {
    id: 'video',
    name: '视频生成',
    nameEn: 'Video production',
    tagline: '先和 DeepSeek 聊清楚，再交给 MiniMax 制作',
    taglineEn: 'Talk it through with DeepSeek, then let MiniMax produce it',
    description: '先由 DeepSeek V4.1 Flash 与你讨论并确认视频内容、制作要求与验收标准；确认后由 DeepSeek 统筹，把具体制作交给 MiniMax M4 视频角色通过 MiniMax Code CLI 完成并产出成片。',
    descriptionEn: 'DeepSeek V4.1 Flash first discusses and confirms the video concept, production brief, and acceptance criteria with you; DeepSeek then coordinates and hands the actual production to MiniMax M4 (video role) through the MiniMax Code CLI.',
    manager: 'executor',
    requirements: 'executor',
    backend: null,
    frontend: null,
    reviewer: null,
    video: 'video',
    parallel: false,
  },
  {
    id: 'minimax-lead',
    name: 'MiniMax 主导',
    nameEn: 'MiniMax-led',
    tagline: 'MiniMax 负责规划，DeepSeek 负责生成',
    taglineEn: 'MiniMax plans, DeepSeek generates',
    description: 'MiniMax M4（CLI Agent）担任规划与管理主导，先给出方案、拆解任务与验收标准；DeepSeek 作为执行主持承接，并把具体生成与实现交给 DeepSeek V4.1 Flash worker 落地。',
    descriptionEn: 'MiniMax M4 (CLI Agent) leads planning and management with a concrete plan and acceptance criteria; DeepSeek hosts the execution and delegates the actual generation and implementation to a DeepSeek V4.1 Flash worker.',
    manager: 'designer',
    requirements: null,
    backend: 'executor',
    frontend: null,
    reviewer: null,
    video: null,
    parallel: false,
  },
]

const DELEGATE_ROLES = ['executor', 'reviewer', 'designer', 'video']
const IMAGE_TOOL_NAMES = ['generate_image', 'generate_images', 'edit_image']
const VIDEO_TOOL_PATTERN = /video/i
// Long coding delegates can legitimately run for a while. A 30 minute hard
// cutoff used to kill MiniMax mid-task. Keep the public deadline at 60
// minutes and make CLIs stop themselves a little earlier so their runtime can
// flush and shut down cleanly instead of being force-killed.
const CLI_DEFAULT_TIMEOUT_MS = 60 * 60 * 1000
const CLI_COOPERATIVE_TIMEOUT_MARGIN_MS = 30 * 1000
const WINDOWS_GRACEFUL_STOP_GRACE_MS = 10 * 1000
const WINDOWS_CONSOLE_SIGNAL_SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  'scripts',
  'console-signal.ps1',
)
const CLI_OUTPUT_LIMIT = 16 * 1024 * 1024
const CLI_STDERR_LIMIT = 8000

/**
 * Reasoning levels exposed by the tuning panel. Native DSH roles accept the
 * generic effort names; Kimi Code CLI maps low/high/max; MiniMax M4 advertises
 * low/medium/high/xhigh/max in its model catalog.
 */
export const EFFORT_OPTIONS = Object.freeze({
  commander: Object.freeze(['low', 'high', 'max']),
  reviewer: Object.freeze(['low', 'high', 'max']),
  executor: Object.freeze(['low', 'medium', 'high', 'max']),
  designer: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
  video: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
})

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function splitSearchPath(value, platform) {
  return String(value || '')
    .split(platform === 'win32' ? ';' : ':')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

/**
 * Directories worth probing when a CLI was installed after DSH started and its
 * installer widened the user PATH. DSH keeps the environment it launched with,
 * so a fresh status read should still find the standard install locations.
 */
export function commonCliDirectories({
  platform = process.platform,
  env = process.env,
} = {}) {
  const dirs = []
  const add = (...segments) => {
    if (segments.every((segment) => typeof segment === 'string' && segment.trim())) {
      dirs.push(join(...segments))
    }
  }
  const managedCli = defaultManagedCliHome(env)
  add(managedCli, 'kimi', 'bin')
  add(managedCli, 'kimi')
  add(managedCli, 'minimax')
  add(managedCli, 'minimax', 'bin')
  const home = nonEmptyString(env.USERPROFILE) || nonEmptyString(env.HOME) || homedir()
  const appData = nonEmptyString(env.APPDATA)
  const localAppData = nonEmptyString(env.LOCALAPPDATA)
  if (platform === 'win32') {
    if (appData) add(appData, 'npm')
    if (localAppData) {
      add(localAppData, 'pnpm')
      add(localAppData, 'Yarn', 'bin')
      add(localAppData, 'Microsoft', 'WinGet', 'Links')
      add(localAppData, 'Programs', 'Kimi Code', 'bin')
      add(localAppData, 'Programs', 'MiniMax Code CLI', 'bin')
    }
    add(home, '.kimi-code', 'bin')
    add(home, '.kimi-code')
    add(home, '.minimax-code', 'bin')
    add(home, '.minimax-code')
    add(home, '.bun', 'bin')
    add(home, '.local', 'bin')
    add(home, '.volta', 'bin')
    add(home, 'scoop', 'shims')
    if (nonEmptyString(env.ProgramData)) add(env.ProgramData, 'chocolatey', 'bin')
  } else {
    add(home, '.kimi-code', 'bin')
    add(home, '.kimi-code')
    add(home, '.minimax-code', 'bin')
    add(home, '.minimax-code')
    add(home, '.local', 'bin')
    add(home, '.npm-global', 'bin')
    add(home, '.bun', 'bin')
    add('/usr/local/bin')
    if (platform === 'darwin') add('/opt/homebrew/bin')
  }
  if (nonEmptyString(env.NPM_CONFIG_PREFIX)) {
    add(env.NPM_CONFIG_PREFIX)
    add(env.NPM_CONFIG_PREFIX, 'bin')
  }
  if (nonEmptyString(env.PNPM_HOME)) add(env.PNPM_HOME)
  if (nonEmptyString(env.BUN_INSTALL)) add(env.BUN_INSTALL, 'bin')
  if (nonEmptyString(env.VOLTA_HOME)) add(env.VOLTA_HOME, 'bin')
  if (nonEmptyString(env.KIMI_INSTALL_DIR)) add(env.KIMI_INSTALL_DIR, 'bin')
  if (nonEmptyString(env.MCODE_INSTALL_DIR)) add(env.MCODE_INSTALL_DIR)
  return [...new Set(dirs)]
}

function locateExecutable(command, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  extraDirs,
} = {}) {
  const requested = nonEmptyString(command)
  if (!requested) return { path: null, source: null }
  const hasDirectory = isAbsolute(requested) || requested.includes('/') || requested.includes('\\')
  if (hasDirectory) {
    return exists(requested) ? { path: requested, source: 'explicit' } : { path: null, source: null }
  }

  const fromPath = splitSearchPath(env.PATH || env.Path || env.path, platform)
  const extras = extraDirs === undefined
    ? commonCliDirectories({ platform, env })
    : Array.from(extraDirs || [])
  const search = []
  const seen = new Set()
  for (const [source, directories] of [['path', fromPath], ['common', extras]]) {
    for (const directory of directories) {
      const key = platform === 'win32' ? String(directory).toLowerCase() : String(directory)
      if (!key || seen.has(key)) continue
      seen.add(key)
      search.push({ directory, source })
    }
  }
  const extensions = platform === 'win32'
    ? (nonEmptyString(env.PATHEXT) || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : ['']
  const names = platform === 'win32' && !extname(requested)
    ? [requested, ...extensions.map((extension) => requested + extension.toLowerCase())]
    : [requested]
  for (const { directory, source } of search) {
    for (const name of names) {
      const candidate = join(directory, name)
      if (exists(candidate)) return { path: candidate, source }
    }
  }
  return { path: null, source: null }
}

/** Resolve a CLI command on PATH or a standard install directory without a shell. */
export function findExecutable(command, options = {}) {
  return locateExecutable(command, options).path || null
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
  extraDirs,
} = {}) {
  const kimi = locateExecutable('kimi', { platform, env, exists, extraDirs })
  const minimax = locateExecutable('mcode', { platform, env, exists, extraDirs })
  return {
    kimi: {
      command: 'kimi',
      available: Boolean(kimi.path),
      path: kimi.path || null,
      source: kimi.source || null,
    },
    minimax: {
      command: 'mcode',
      available: Boolean(minimax.path),
      path: minimax.path || null,
      source: minimax.source || null,
    },
  }
}

function userHomeDirectory(env) {
  return nonEmptyString(env.USERPROFILE) || nonEmptyString(env.HOME) || homedir()
}

/** Login command for PowerShell users; managed CLIs are deliberately not on PATH. */
export function buildCliLoginCommand(executable, command) {
  const target = nonEmptyString(executable)
  return target ? `& "${target}" login` : `${command} login`
}

function parseKimiConfigAliases(text) {
  const models = []
  let defaultModel = null
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (!line) continue
    const section = line.match(/^\[models\.(?:"([^"]+)"|'([^']+)'|([^\]\s]+))\]$/)
    if (section) {
      const alias = section[1] || section[2] || section[3]
      if (alias && !models.includes(alias)) models.push(alias)
      continue
    }
    const assignment = line.match(/^default_model\s*=\s*["']([^"']+)["']\s*$/)
    if (assignment) defaultModel = assignment[1]
  }
  return { models, defaultModel }
}

/**
 * Kimi Code CLI keeps its login-managed providers/models in
 * ~/.kimi-code/config.toml. Installing the binary alone is not enough: before
 * `kimi login` the config is empty and `kimi --model ...` fails. Parse only the
 * alias names/default_model (never credentials) for readiness diagnostics.
 */
export function inspectKimiCliConfig({
  env = process.env,
  exists = existsSync,
  readText = (path) => readFileSync(path, 'utf8'),
} = {}) {
  const home = nonEmptyString(env.KIMI_CODE_HOME) || join(userHomeDirectory(env), '.kimi-code')
  const configPath = join(home, 'config.toml')
  if (!exists(configPath)) {
    return {
      configPath,
      configured: false,
      defaultModel: null,
      models: [],
      reason: 'Kimi Code CLI 已安装，但尚未登录：未找到 CLI 配置文件。请先在终端运行 `kimi login`，再点「重新检测」。',
    }
  }
  let text = ''
  try {
    text = readText(configPath)
  } catch {
    return {
      configPath,
      configured: false,
      defaultModel: null,
      models: [],
      reason: 'Kimi Code CLI 的配置文件存在但无法读取；请检查 config.toml 权限后重新检测。',
    }
  }
  const { models, defaultModel } = parseKimiConfigAliases(text)
  const configured = Boolean(defaultModel) && models.length > 0
  return {
    configPath,
    configured,
    defaultModel,
    models,
    ...(configured
      ? {}
      : { reason: 'Kimi Code CLI 已安装，但尚未登录或尚未配置模型：请先在终端运行 `kimi login`（完成后 config.toml 会有 default_model 与模型别名），再点「重新检测」。' }),
  }
}

/**
 * MiniMax CLI stores its login/config under ~/.minimax (or a legacy
 * ~/.minimax-code profile). Its auth directory or config.yaml is created by
 * `mcode login`; without either, a fresh binary cannot run a workflow worker.
 */
export function inspectMinimaxCliConfig({
  env = process.env,
  exists = existsSync,
} = {}) {
  const home = userHomeDirectory(env)
  const roots = [
    nonEmptyString(env.MINIMAX_HOME) || join(home, '.minimax'),
    join(home, '.minimax-code'),
  ]
  for (const root of roots) {
    const authDir = join(root, 'auth')
    const configPath = join(root, 'config.yaml')
    if (exists(authDir) || exists(configPath)) {
      return { configured: true, configPath, authDir }
    }
  }
  return {
    configured: false,
    configPath: join(roots[0], 'config.yaml'),
    authDir: join(roots[0], 'auth'),
    reason: 'MiniMax Code CLI 已安装，但尚未登录或未配置模型：请先在终端运行 `mcode login`（或导入可用 provider），再点「重新检测」。',
  }
}

/**
 * Runtime CLI discovery: command lookup plus login/model readiness for the two
 * CLI agents. Tests and embedders can inject `detectCliAgents` to bypass local
 * CLI state; the legacy `detectCliAgents` export keeps its path-only shape.
 */
export function detectCliAgentsWithReadiness({
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  extraDirs,
  readText,
} = {}) {
  const cli = detectCliAgents({ platform, env, exists, extraDirs })
  if (cli.kimi && cli.kimi.available) {
    const state = inspectKimiCliConfig({ env, exists, ...(readText ? { readText } : {}) })
    const loginCommand = buildCliLoginCommand(cli.kimi.path, 'kimi')
    cli.kimi = {
      ...cli.kimi,
      ready: state.configured === true,
      configured: state.configured === true,
      configPath: state.configPath,
      defaultModel: state.defaultModel,
      models: state.models,
      loginCommand,
      ...(state.configured
        ? {}
        : { reason: `Kimi Code CLI 已安装，但尚未登录或尚未配置模型。请先运行：${loginCommand}（即 kimi login），完成后点「重新检测」。` }),
    }
  }
  if (cli.minimax && cli.minimax.available) {
    const state = inspectMinimaxCliConfig({ env, exists })
    const loginCommand = buildCliLoginCommand(cli.minimax.path, 'mcode')
    cli.minimax = {
      ...cli.minimax,
      ready: state.configured === true,
      configured: state.configured === true,
      configPath: state.configPath,
      loginCommand,
      ...(state.configured
        ? {}
        : { reason: `MiniMax Code CLI 已安装，但尚未登录或尚未配置模型。请先运行：${loginCommand}（即 mcode login），完成后点「重新检测」。` }),
    }
  }
  return cli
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

function effortAllowed(roleId, effort) {
  return Boolean(nonEmptyString(effort) && (EFFORT_OPTIONS[roleId] || []).includes(effort))
}

function normalizeEffortOverrides(raw, baseEfforts = {}) {
  const result = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const roleId of Object.keys(DEFAULT_ROLES)) {
    const value = raw[roleId]
    if (!effortAllowed(roleId, value) || value === baseEfforts[roleId]) continue
    result[roleId] = value
  }
  return result
}

function applyEffortOverrides(definitions, overrides = {}, baseEfforts = {}) {
  for (const roleId of Object.keys(DEFAULT_ROLES)) {
    if (!definitions[roleId]) continue
    const value = overrides[roleId] || baseEfforts[roleId]
    if (value) definitions[roleId].reasoningEffort = value
    else delete definitions[roleId].reasoningEffort
  }
}

function workflowText(value, field, limit) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new Error(`工作流字段 ${field} 必须是文本。`)
  const text = value.trim()
  if (text.length > limit) throw new Error(`工作流字段 ${field} 不能超过 ${limit} 个字符。`)
  return text
}

function workflowAssignment(value, slot, {
  definitions = DEFAULT_ROLES,
  allowNone = true,
  allowSelf = true,
  requireDsh = false,
} = {}) {
  const label = WORKFLOW_SLOT_LABELS[slot] || slot
  if (value === undefined || value === null || value === false || value === '') {
    if (allowNone) return null
    throw new Error(`请为“${label}”选择一个角色。`)
  }
  if (value === 'self') {
    if (allowSelf) return 'self'
    throw new Error(`“${label}”不能由总指挥兼任。`)
  }
  if (typeof value !== 'string' || !definitions[value]) {
    throw new Error(`“${label}”引用了未知的角色：${String(value)}。`)
  }
  if (requireDsh && definitions[value].transport !== 'dsh') {
    throw new Error(`“${label}”必须使用 DSH 原生模型路由，不能选择 CLI Agent。`)
  }
  return value
}

/**
 * Validate and normalize one workflow draft. Built-in templates and saved
 * custom workflows share this shape. The requirements slot is always
 * DSH-native because it drives the root Session directly. The manager may be
 * either a DSH-native agent or a CLI Agent; a CLI manager plans through the
 * subagent provider while a DSH-native execution host drives the root Session.
 */
export function normalizeWorkflowDefinition(raw, {
  id,
  builtin = false,
  definitions = DEFAULT_ROLES,
  createdAt,
  updatedAt,
} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('工作流定义必须是对象。')
  }
  const manager = workflowAssignment(raw.manager, 'manager', {
    definitions,
    allowNone: false,
    allowSelf: false,
  })
  const requirements = workflowAssignment(raw.requirements, 'requirements', {
    definitions,
    allowNone: true,
    allowSelf: true,
    requireDsh: true,
  })
  const backend = workflowAssignment(raw.backend, 'backend', { definitions })
  const frontend = workflowAssignment(raw.frontend, 'frontend', { definitions })
  const reviewer = workflowAssignment(raw.reviewer, 'reviewer', { definitions })
  const video = workflowAssignment(raw.video, 'video', { definitions })
  if (raw.parallel !== undefined && typeof raw.parallel !== 'boolean') {
    throw new Error('工作流字段 parallel 必须是布尔值。')
  }
  if (definitions[manager] && definitions[manager].transport === 'cli') {
    const selfAssigned = [
      ['requirements', requirements],
      ['backend', backend],
      ['frontend', frontend],
      ['reviewer', reviewer],
      ['video', video],
    ].filter(([, value]) => value === 'self').map(([slot]) => WORKFLOW_SLOT_LABELS[slot] || slot)
    if (selfAssigned.length) {
      throw new Error(
        `总指挥由 CLI Agent 担任时，${selfAssigned.join('、')} 不能选择“总指挥兼任”；请改为具体的 DSH 原生角色或未启用。`,
      )
    }
  }

  const name = workflowText(raw.name, 'name', 80)
  if (!name) throw new Error('请填写工作流名称。')
  const nameEn = workflowText(raw.nameEn, 'nameEn', 100) || name
  const tagline = workflowText(raw.tagline, 'tagline', 160)
  const taglineEn = workflowText(raw.taglineEn, 'taglineEn', 200) || tagline
  const description = workflowText(raw.description, 'description', 600)
  const descriptionEn = workflowText(raw.descriptionEn, 'descriptionEn', 800) || description
  const customPrompt = workflowText(raw.customPrompt, 'customPrompt', WORKFLOW_PROMPT_LIMIT)

  const suppliedId = nonEmptyString(id) || nonEmptyString(raw.id)
  const resolvedId = suppliedId || `custom-${randomUUID().slice(0, 8)}`
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(resolvedId)) {
    throw new Error('工作流 id 只能包含字母、数字、点、短横线和下划线，且不超过 64 个字符。')
  }
  if (builtin && !suppliedId) throw new Error('内置工作流必须有固定 id。')

  const normalized = {
    id: resolvedId,
    name,
    nameEn,
    tagline,
    taglineEn,
    description,
    descriptionEn,
    manager,
    requirements,
    backend,
    frontend,
    reviewer,
    video,
    parallel: raw.parallel !== false,
    customPrompt,
    builtin: Boolean(builtin),
  }
  const created = nonEmptyString(createdAt) || nonEmptyString(raw.createdAt)
  const updated = nonEmptyString(updatedAt) || nonEmptyString(raw.updatedAt)
  if (created) normalized.createdAt = created
  if (updated) normalized.updatedAt = updated
  return normalized
}

export const BUILTIN_WORKFLOWS = Object.freeze(BUILTIN_WORKFLOW_DRAFTS.map((raw) =>
  Object.freeze(normalizeWorkflowDefinition(raw, { id: raw.id, builtin: true }))))

/** Build a workflow lookup from the immutable built-ins plus saved custom drafts. */
export function createWorkflowRegistry(customWorkflows = [], { definitions = DEFAULT_ROLES } = {}) {
  const workflows = new Map(BUILTIN_WORKFLOWS.map((workflow) => [workflow.id, workflow]))
  const customs = []
  for (const raw of Array.isArray(customWorkflows) ? customWorkflows : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    if (!nonEmptyString(raw.id) || workflows.has(raw.id)) continue
    try {
      const workflow = normalizeWorkflowDefinition(raw, {
        id: raw.id,
        builtin: false,
        definitions,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
      })
      if (workflow.builtin || !workflow.id.startsWith('custom-') || workflows.has(workflow.id)) continue
      workflows.set(workflow.id, workflow)
      customs.push(workflow)
    } catch {
      // A stale or hand-edited custom workflow should not prevent the plugin
      // from loading; it is skipped until a valid draft replaces it.
    }
  }
  return { workflows, customWorkflows: customs }
}

export function workflowRequirementsAgentId(workflow) {
  if (!workflow || !workflow.requirements) return null
  return workflow.requirements === 'self' ? workflow.manager : workflow.requirements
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

/**
 * Canonical forms for tolerant model matching. DSH provider bundles differ in
 * how they spell the same model (`kimi-k3.1-pro` vs a `kimi-coding` provider's
 * `k3.1-pro`, or a display name like "Kimi K3.1 Pro"). Exact ids still win;
 * vendor prefixes, separators and display-name spacing are only tie-breakers.
 */
function modelKeyForms(value) {
  const raw = nonEmptyString(value)
  if (!raw) return []
  const lower = raw.toLowerCase()
  const tail = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower
  const hyphenated = tail.replace(/[_/\s]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  const compact = tail.replace(/[^a-z0-9]+/g, '')
  const vendor = /^(?:kimi|moonshotai|moonshot|deepseek|minimax)[-_]?/
  const forms = new Set()
  for (const form of [tail, hyphenated, compact]) {
    if (!form) continue
    forms.add(form)
    const withoutVendor = form.replace(vendor, '')
    if (withoutVendor) forms.add(withoutVendor)
  }
  return [...forms]
}

function matchModelCandidate(specModel, model) {
  const requested = String(specModel || '').trim().toLowerCase()
  const id = String(model && model.id || '').trim().toLowerCase()
  const name = String(model && model.name || '').trim().toLowerCase()
  if (!requested || !id) return null
  if (requested === id || (name && requested === name)) return { rank: 0, kind: 'exact' }
  const requestedForms = modelKeyForms(specModel)
  const idForms = new Set(modelKeyForms(id))
  if (requestedForms.some((form) => idForms.has(form))) return { rank: 1, kind: 'alias' }
  const nameForms = new Set(modelKeyForms(name))
  if (name && requestedForms.some((form) => nameForms.has(form))) return { rank: 2, kind: 'alias' }
  return null
}

function pickModel(spec, catalog) {
  const requestedModels = [...new Set(spec.models || [])]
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
    let best
    for (const model of provider.models || []) {
      for (const specModel of requestedModels) {
        const match = matchModelCandidate(specModel, model)
        if (!match) continue
        if (!best || match.rank < best.rank) best = { ...match, model, matchedSpecModel: specModel }
      }
    }
    if (best) {
      return { provider, model: best.model, matchedBy: best.kind, matchedSpecModel: best.matchedSpecModel }
    }
  }
  return undefined
}

/** Provider name used for one CLI role in the DSH subagent registry. */
export function cliProviderName(roleId) {
  return `chllm-sota-cli-${roleId}`
}

/**
 * CLI plans are delegated through a dedicated provider so their ledger role is
 * `manager` (the planning stage) rather than the CLI agent's worker slot. A
 * CLI agent can therefore plan in one workflow and build in another without
 * confusing stage inference.
 */
export function cliManagerProviderName(roleId) {
  return `chllm-sota-cli-manager-${roleId}`
}

function isCliManagerWorkflow(workflow, agentRoles = {}) {
  const manager = workflow ? agentRoles[workflow.manager] : null
  return Boolean(manager && manager.transport === 'cli')
}

/**
 * The DSH-native role that drives an ordinary root Session. It is the manager
 * itself for normal workflows. When a CLI Agent leads the planning, a DSH
 * "execution host" takes the root Session and follows the CLI plan.
 */
export function workflowDriverAgentId(workflow, agentRoles = {}) {
  if (!workflow) return null
  const manager = agentRoles[workflow.manager]
  if (manager && manager.transport === 'dsh') return workflow.manager
  const candidates = []
  const add = (id) => {
    if (id && id !== 'self' && !candidates.includes(id)) candidates.push(id)
  }
  for (const slot of ['backend', 'frontend', 'reviewer', 'video', 'requirements']) {
    add(workflow[slot])
  }
  // Prefer a DSH-native agent that already has a job in this workflow. If the
  // declared host (for example DeepSeek in MiniMax-led) is down, report that
  // host as not ready instead of silently swapping in a different model.
  const assignedDsh = candidates.filter((id) => agentRoles[id] && agentRoles[id].transport === 'dsh')
  if (assignedDsh.length) {
    return assignedDsh.find((id) => agentRoles[id].available) || assignedDsh[0]
  }
  add('executor')
  add('commander')
  for (const id of Object.keys(agentRoles)) add(id)
  const dsh = candidates.filter((id) => agentRoles[id] && agentRoles[id].transport === 'dsh')
  return dsh.find((id) => agentRoles[id].available) || dsh[0] || null
}

function workflowManagerRouteRole(workflow, agentRoles = {}) {
  const manager = workflow ? agentRoles[workflow.manager] : null
  if (!manager) return null
  if (manager.transport === 'dsh') return manager
  const driverId = workflowDriverAgentId(workflow, agentRoles)
  return driverId ? agentRoles[driverId] || null : null
}

function resolveCliRole(id, spec, cli) {
  const detection = cli && cli[spec.cli]
  const command = spec.cli === 'kimi' ? 'kimi' : 'mcode'
  const providerName = spec.cli === 'kimi' ? 'Kimi Code CLI' : 'MiniMax Code CLI'
  const provider = spec.cli === 'kimi' ? 'kimi-cli' : 'minimax-cli'
  const model = spec.cli === 'kimi'
    ? (spec.cliModel || DEFAULT_KIMI_CLI_MODEL)
    : (spec.cliModel || 'cli-default')
  const modelName = spec.cli === 'kimi'
    ? ((model === 'k3.2-flash' || model === DEFAULT_KIMI_CLI_MODEL) ? 'Kimi K3.2 Flash (CLI)' : `Kimi CLI · ${model}`)
    : (spec.cliModel || 'MiniMax Code CLI')
  const base = {
    id,
    label: spec.label,
    purpose: spec.purpose,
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
  }
  if (detection && detection.available) {
    let reason
    if (detection.ready === false || detection.configured === false) {
      reason = detection.reason || (
        spec.cli === 'kimi'
          ? 'Kimi Code CLI 已安装，但尚未登录或尚未配置模型：请先在终端运行 `kimi login`，再点「重新检测」。'
          : 'MiniMax Code CLI 已安装，但尚未登录或尚未配置模型：请先在终端运行 `mcode login`，再点「重新检测」。'
      )
    } else if (spec.cli === 'kimi' && Array.isArray(detection.models) && detection.models.length > 0
      && !detection.models.includes(model)) {
      reason = `Kimi Code CLI 已配置，但没有模型别名 ${model}。请运行 kimi 并用 /model 确认，或在插件配置里修改 reviewer.cliModel（当前 CLI 登录后的别名形如 kimi-code/k3.2-flash）。`
    }
    if (!reason) return { ...base, available: true, executable: detection.path || command }
    return { ...base, available: false, reason }
  }
  return {
    ...base,
    available: false,
    reason: `未找到 ${providerName}：请安装对应的命令行 Agent（${command}）；桌面客户端不能替代 CLI，确认 ${command} --version 可用后点「重新检测」。`,
  }
}

function unavailableRole(id, spec, catalog, reason) {
  return {
    id,
    label: spec.label,
    purpose: spec.purpose,
    available: false,
    transport: 'dsh',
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
      transport: 'dsh',
      requestedProvider: spec.provider,
      provider: selected.provider.id,
      providerName: selected.provider.name,
      model: selected.model.id,
      modelName: selected.model.name,
      acceptedModels: [...spec.models],
      matchedBy: selected.matchedBy || 'exact',
      matchedSpecModel: selected.matchedSpecModel || selected.model.id,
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

/**
 * Derived worker roles for one workflow snapshot. Slot ids stay stable
 * (`executor` = backend, `designer` = frontend, `reviewer`, `video`) so the
 * existing subagent plumbing works no matter which agent fills each slot.
 */
export function workflowDelegateRoles(workflow, agentRoles = {}) {
  const roles = {}
  const managerAgent = workflow ? agentRoles[workflow.manager] : null
  if (managerAgent && managerAgent.transport === 'cli') {
    // A CLI "manager" is the planning lead, not the DSH root Session. The root
    // is driven by workflowDriverAgentId(); this delegate role asks the CLI
    // Agent for a plan that the host and workers follow.
    roles.manager = {
      ...managerAgent,
      id: 'manager',
      agentId: workflow.manager,
      agentLabel: WORKFLOW_AGENT_META[workflow.manager]?.name || managerAgent.label || workflow.manager,
      slot: 'manager',
      label: '规划与管理',
      purpose: '主导项目规划：把目标拆成可执行步骤、任务书与验收标准，并指导执行主持和 worker 落地。',
      subagentProvider: cliManagerProviderName(workflow.manager),
    }
  }
  for (const spec of WORKFLOW_SLOT_SPECS) {
    const assignment = workflow[spec.slot]
    if (!assignment || assignment === 'self') continue
    const agent = agentRoles[assignment]
    if (!agent) continue
    roles[spec.roleId] = {
      ...agent,
      id: spec.roleId,
      agentId: assignment,
      agentLabel: WORKFLOW_AGENT_META[assignment]?.name || agent.label || assignment,
      slot: spec.slot,
      label: spec.label,
      purpose: spec.purpose,
    }
  }
  return roles
}

/** Availability summary for a workflow against the current resolved agents. */
export function workflowReadiness(workflow, agentRoles = {}) {
  const issues = []
  const check = (slot, agentId) => {
    if (!agentId || agentId === 'self') return
    const role = agentRoles[agentId]
    if (role && role.available) return
    issues.push({
      slot,
      agentId,
      label: WORKFLOW_SLOT_LABELS[slot] || slot,
      agent: agentDisplayName(agentId, role),
      reason: role?.reason || '模型路由或 CLI 未就绪。',
    })
  }
  check('manager', workflow.manager)
  if (workflow.manager && agentRoles[workflow.manager]?.transport === 'cli') {
    const driverId = workflowDriverAgentId(workflow, agentRoles)
    const driverRole = driverId ? agentRoles[driverId] : null
    if (!driverRole || !driverRole.available) {
      issues.push({
        slot: 'manager',
        agentId: driverId || 'executor',
        label: '执行主持',
        agent: driverId ? agentDisplayName(driverId, driverRole) : 'DSH 原生模型',
        reason: driverRole?.reason || 'CLI 主导的规划需要一位已就绪的 DSH 原生模型作为执行主持。',
      })
    }
  }
  if (workflow.requirements) {
    const requirementsId = workflowRequirementsAgentId(workflow)
    if (requirementsId !== workflow.manager) check('requirements', requirementsId)
  }
  for (const spec of WORKFLOW_SLOT_SPECS) check(spec.slot, workflow[spec.slot])
  return { ready: issues.length === 0, issues }
}

function agentDisplayName(agentId, role) {
  return WORKFLOW_AGENT_META[agentId]?.name
    || (role && (role.agentLabel || role.label))
    || agentId
    || '未知角色'
}

function agentRoutingText(agentId, role) {
  if (!role) return '未找到模型路由'
  if (!role.available) return `未就绪：${role.reason || '模型路由或 CLI 未就绪'}`
  if (role.transport === 'cli') {
    const command = role.command || role.cli || 'CLI'
    const effort = role.reasoningEffort ? ` · ${role.reasoningEffort}` : ''
    return `${role.providerName || 'CLI Agent'} · ${command}${effort}`
  }
  const effort = role.reasoningEffort ? ` · ${role.reasoningEffort}` : ''
  return `${role.providerName || role.provider || 'DSH'} / ${role.modelName || role.model || 'unknown'}${effort}`
}

function isVideoFocusedWorkflow(workflow) {
  return Boolean(
    workflow &&
      workflow.video &&
      workflow.video !== 'self' &&
      !workflow.backend &&
      !workflow.frontend
  )
}

export function buildRequirementsPrompt(workflow, agentRoles = {}) {
  const requirementsId = workflowRequirementsAgentId(workflow) || workflow.manager
  const requirementsRole = agentRoles[requirementsId]
  const managerRole = agentRoles[workflow.manager]
  const requirementsName = agentDisplayName(requirementsId, requirementsRole)
  const managerName = agentDisplayName(workflow.manager, managerRole)
  const managerIsCli = Boolean(managerRole && managerRole.transport === 'cli')

  const lines = [
    `你是工作流“${workflow.name}”的**需求澄清官**（${requirementsName}；${agentRoutingText(requirementsId, requirementsRole)}）。本轮是需求澄清阶段，不是实施阶段。`,
    '',
    managerIsCli
      ? `你的唯一目标：通过对话把用户想要的东西问清楚；用户确认后，把明确的需求交给项目总指挥（${managerName}）主导规划，由执行主持落地。`
      : `你的唯一目标：通过对话把用户想要的东西问清楚；用户确认后，把明确的需求交给项目总指挥（${managerName}）接管。`,
    '',
    '需求澄清阶段规则：',
    '1. 先判断用户已经提供了什么，再聚焦缺失信息：目标、交付物、范围边界、关键约束、验收标准、优先级，以及已有的项目或文件上下文。',
    '2. 必要时先读取仓库或现有文件来理解现状；一次只问最关键的 1–3 个问题，并尽量给出推荐默认值。不要盘问用户能合理假设的小细节。',
    '3. 不要写实现代码、不要修改文件、不要安装依赖、不要调用 `team_delegate`。当前阶段对 `team_delegate` 的调用会被系统拒绝；你只负责需求讨论。',
    '4. 当你认为关键需求已经明确时，先用简洁的“需求确认单”向用户复述：目标、交付物、范围边界、约束、验收标准、仍未决定的事项（如有），并请用户确认。',
    managerIsCli
      ? `5. 只有用户确认后，才调用 \`${REQUIREMENTS_TOOL}\` 工具，把确认单写进 summary 参数提交。不要提前调用。提交后，系统会进入规划阶段：由项目总指挥（${managerName}）主导规划并安排执行。`
      : `5. 只有用户确认后，才调用 \`${REQUIREMENTS_TOOL}\` 工具，把确认单写进 summary 参数提交。不要提前调用。提交后，系统会把控制权交给项目总指挥（${managerName}）进入规划阶段。`,
    '6. 如果仍有会显著改变方案的关键未知项，继续澄清，不要擅自替用户做决定。用用户的语言沟通。',
  ]
  if (isVideoFocusedWorkflow(workflow)) {
    lines.push(
      '',
      '本工作流以视频生成为核心交付：先与用户讨论清楚视频内容（主题/脚本或分镜、受众、时长、画幅、风格、素材、配音/字幕、交付格式与验收标准），把这些写进需求确认单；确认后交给总指挥安排 MiniMax 具体制作，不要在本阶段制作视频。',
    )
  }
  if (workflow.customPrompt) {
    lines.push('', '该工作流附带了用户自定义指令：', workflow.customPrompt)
  }
  return lines.join('\n')
}

export function buildManagerPrompt(workflow, agentRoles = {}, options = {}) {
  const delegateRoles = workflowDelegateRoles(workflow, agentRoles)
  const roleIds = Object.keys(delegateRoles)
  const managerRole = agentRoles[workflow.manager]
  const managerName = agentDisplayName(workflow.manager, managerRole)
  const managerIsCli = Boolean(managerRole && managerRole.transport === 'cli')
  const driverId = managerIsCli ? workflowDriverAgentId(workflow, agentRoles) : workflow.manager
  const driverRole = driverId ? agentRoles[driverId] : null
  const driverName = agentDisplayName(driverId, driverRole)
  const requirementsId = workflowRequirementsAgentId(workflow)
  const requirementsName = requirementsId
    ? agentDisplayName(requirementsId, agentRoles[requirementsId])
    : null
  const requirementsOutcome = options.requirementsOutcome
    || (workflow.requirements ? 'completed' : 'none')

  const lines = managerIsCli
    ? [
        `你是工作流“${workflow.name}”的**执行主持**（${driverName}；${agentRoutingText(driverId, driverRole)}）。本工作流的规划与管理由 ${managerName}（${agentRoutingText(workflow.manager, managerRole)}）主导；你负责承接它的规划、组织生成、核对验收并完成最终交付。`,
        '',
      ]
    : [
        `你是工作流“${workflow.name}”的**项目总指挥**（${managerName}；${agentRoutingText(workflow.manager, managerRole)}）。你对项目规划、任务收发、验收和最终交付负责。`,
        '',
      ]
  if (workflow.description) lines.push(`工作流说明：${workflow.description}`, '')

  if (requirementsOutcome === 'completed' && requirementsName) {
    lines.push(managerIsCli
      ? `需求澄清阶段已由 ${requirementsName} 完成。需求确认单已在对话记录中${options.requirementsSummary ? '（摘要见下）' : ''}；不要重复询问已经确认的内容。接下来由 ${managerName} 主导规划，你作为执行主持负责组织落地。`
      : `需求澄清阶段已由 ${requirementsName} 完成。需求确认单已在对话记录中${options.requirementsSummary ? '（摘要见下）' : ''}；不要重复询问已经确认的内容，直接进入项目规划与管理。`)
    if (options.requirementsSummary) {
      lines.push('', '需求确认单摘要：', options.requirementsSummary)
    }
    lines.push('')
  } else if (requirementsOutcome === 'unavailable' && requirementsName) {
    lines.push(managerIsCli
      ? `本工作流安排 ${requirementsName} 负责需求澄清，但该角色当前未就绪。请先用尽量少的问题确认关键需求，并在回复中说明该角色缺失；信息足够后进入规划安排。`
      : `本工作流安排 ${requirementsName} 负责需求澄清，但该角色当前未就绪。请先用尽量少的问题确认关键需求，再进入规划，并在回复中说明该角色缺失。`, '')
  } else {
    lines.push(managerIsCli
      ? '本工作流没有独立的需求澄清阶段。开始前，快速核对用户的目标、范围、约束和验收标准；信息不足时先问最少量的问题，信息足够时进入规划安排。'
      : '本工作流没有独立的需求澄清阶段。开始规划前，快速核对用户的目标、范围、约束和验收标准；信息不足时先问最少量的问题，信息足够时直接进入规划。', '')
  }

  if (roleIds.length) {
    lines.push(managerIsCli
      ? '你可以通过 `team_delegate` 委派的角色：'
      : '你可以通过 `team_delegate` 委派的 worker 角色：')
    for (const roleId of roleIds) {
      const role = delegateRoles[roleId]
      lines.push(`- role="${roleId}"（${role.label} · ${agentDisplayName(role.agentId, role)}；${agentRoutingText(role.agentId, role)}）：${role.purpose}`)
    }
  } else {
    lines.push('当前工作流没有配置可委派的 worker 角色；你将亲自使用 DSH 工具完成全部工作。')
  }
  lines.push('')

  if (managerIsCli) {
    const executionIds = roleIds.filter((id) => id !== 'manager')
    lines.push(`规划先行（必须执行）：本工作流的规划与管理由 ${managerName} 主导（role="manager"）。收到用户目标后，你的第一步必须通过 \`team_delegate\` 把目标、背景、约束与可用上下文写成完整任务书，派发 role="manager"，请 ${managerName} 给出完整规划、任务拆解、生成任务书和验收标准；在拿到规划之前不要开始生成或修改文件，也不要自行改写方案。`)
    lines.push('')
    if (executionIds.length) {
      lines.push(`规划返回后，按规划把实际生成/实现任务交给对应 worker（${executionIds.map((id) => `role="${id}"`).join('、')}）执行；你负责协调、核对产物、验收与最终交付，不要用自己的文字代替 worker 的实际产出。如果执行中发现计划与事实冲突，再次派发 role="manager" 请求修订规划。`, '')
    } else {
      lines.push('规划返回后，由你按规划亲自完成生成与实现，并逐项核对验收标准。', '')
    }
  } else if (isVideoFocusedWorkflow(workflow)) {
    lines.push('视频制作安排：视频生成是本工作流的核心交付。先与用户讨论清楚视频内容（主题/脚本或分镜、受众、时长、画幅、风格、素材、配音/字幕、交付格式与验收标准），把完整创作与制作要求写成任务书，派发 role="video" 交给 MiniMax M4 具体制作与产出；不要由你代替 MiniMax 直接制作视频或编造视频产物。收到结果后核对可播放性、画面/声音/时长等验收要点，有缺口就写清反馈重新派发 role="video" 返工。', '')
  }

  const dutyLines = []
  if (workflow.backend === 'self') dutyLines.push('后端实现由你亲自负责，不需要委派。')
  else if (!workflow.backend) dutyLines.push('当前工作流没有安排独立的后端实现。')
  if (workflow.frontend === 'self') dutyLines.push('前端实现由你亲自负责，不需要委派。')
  else if (!workflow.frontend) dutyLines.push('当前工作流没有安排独立的前端实现。')
  if (workflow.reviewer === 'self') dutyLines.push('独立审查由你亲自完成；交付前要逐项核对需求、测试、边界情况和已知风险。')
  else if (!workflow.reviewer) dutyLines.push('当前工作流没有启用独立审查角色；交付前请自行核对测试、边界和风险。')
  if (workflow.video === 'self') dutyLines.push('视频生成由你亲自负责。')
  if (dutyLines.length) {
    lines.push('分工边界：')
    for (const line of dutyLines) lines.push(`- ${line}`)
    lines.push('')
  }

  lines.push('工作规则：')
  let n = 0
  const rule = (text) => {
    n += 1
    lines.push(`${n}. ${text}`)
  }
  rule(managerIsCli
    ? '你是当前会话的执行主持，也是唯一可以调用 `team_delegate` 的顶层会话；worker 看不到当前对话，只会收到 task 文本。你同时拥有当前 DSH 会话的全部工具，负责核实事实、审查产物和最终验收。'
    : '你是唯一可以调用 `team_delegate` 的顶层会话；worker 看不到当前对话，只会收到 task 文本。你同时拥有当前 DSH 会话的全部工具，负责核实事实、审查产物和最终验收。')
  rule('委派前写完整、自包含的任务书：目标、已确认的背景与事实、涉及路径、接口或数据结构契约、写入边界、验收标准、测试方式和交付格式。不要臆造文件、命令或测试结果；不要把 API Key、令牌等秘密写进任务书。')

  const backendAssigned = Boolean(workflow.backend)
  const frontendAssigned = Boolean(workflow.frontend)
  if (backendAssigned && frontendAssigned) {
    const backendWorker = workflow.backend !== 'self'
    const frontendWorker = workflow.frontend !== 'self'
    if (workflow.parallel) {
      if (backendWorker && frontendWorker) {
        rule(`并行开工（必须执行）：完成规划和任务书后，在同一轮里同时调用 \`team_delegate\` 派发 role="executor"（后端）和 role="designer"（前端），让前后端一起开始，不要等一方完成再启动另一方。确有硬性依赖时，先说明原因并采用最小必要的串行。`)
      } else if (backendWorker && !frontendWorker) {
        rule('并行开工：后端与前端要同时启动。派发 role="executor"（后端）后，你立即开始亲自负责的前端实现，两边一起推进。')
      } else if (!backendWorker && frontendWorker) {
        rule('并行开工：后端与前端要同时启动。你亲自开始后端实现的同时，在同一轮派发 role="designer"（前端），让 MiniMax 一起开工。')
      } else {
        rule('并行开工：后端与前端都由你亲自负责，请同时推进两边，不要无故串行拖延。')
      }
    } else {
      rule('本工作流关闭了前后端并行启动。请按你规划中的依赖顺序逐个派发或实施，不要同时启动前后端。')
    }
  }

  rule('你负责收发任务与验收：派发后继续做可以并行的事，或者结束本轮等待系统的完成通知，不要轮询。每名 worker 的结果都会回到你这里；你要核对产物、测试和验收标准，有缺口就写新的任务书返工。CLI worker 是一次性进程，不支持 `send_message`，返工要重新 `team_delegate` 并附上上一轮反馈和完整任务书。')

  if (delegateRoles.reviewer) {
    rule('独立审核是交付前的门槛：至少调用一次 role="reviewer" 的独立审查，审核实现、接口、测试证据和已知风险。审核结果只会直接反馈给你（总指挥），不会直接到执行者那里；你要阅读审核意见、分类决定修改项，再派给对应的执行者修复。修复完成后再次派发 reviewer 复审，直到关键问题关闭才向用户交付。')
  } else if (workflow.reviewer === 'self') {
    rule('独立审查由你亲自完成；在交付前核对实现、接口、测试证据和已知风险，并记录你检查过的范围。')
  } else {
    rule('本工作流没有独立审查角色；交付前仍要自行核对实现、接口、测试证据和风险。')
  }

  rule('生图通过已安装的 dsh-image-gen 插件（千问）完成：需要图片时由你自己（或 DSH 原生 worker）调用 `generate_image` / `generate_images` / `edit_image`，再把生成结果的路径或文件链接写进给 CLI worker 的任务书。外部 CLI Agent 看不到 DSH 的工具，不要让它们调用 generate_image；也不要编造图片结果。')
  rule('如果某个角色显示“未就绪”，不要假装它完成了工作，也不要悄悄换成别的模型；直接告诉用户缺少哪个 CLI 命令或 DSH 模型路由，并说明可以换工作流或修复配置。')
  rule('最终答复用用户的语言说明：做了什么、涉及哪些文件或产物、验证情况、未解决的风险。不要把未经核验的中间结论写成事实。')

  if (workflow.customPrompt) {
    lines.push('', '该工作流附带了用户自定义指令：', workflow.customPrompt)
  }
  return lines.join('\n')
}

export function buildWorkflowPromptPreview(workflow, agentRoles = {}) {
  const requirementsId = workflowRequirementsAgentId(workflow)
  return {
    requirements: requirementsId ? buildRequirementsPrompt(workflow, agentRoles) : null,
    manager: buildManagerPrompt(workflow, agentRoles, {
      requirementsOutcome: workflow.requirements ? 'completed' : 'none',
    }),
  }
}

/** Client-facing agent roster with live availability from the DSH catalog. */
export function buildWorkflowAgentCatalog(agentRoles = {}) {
  return ['commander', 'executor', 'reviewer', 'designer', 'video'].map((agentId) => {
    const role = agentRoles[agentId]
    const meta = WORKFLOW_AGENT_META[agentId]
    if (!role || !meta) return null
    return {
      id: agentId,
      name: meta.name,
      nameEn: meta.nameEn || meta.name,
      short: meta.short,
      family: meta.family,
      kind: role.transport === 'cli' ? 'cli' : 'dsh',
      native: role.transport === 'dsh',
      description: meta.description,
      descriptionEn: meta.descriptionEn,
      baseRole: role.label || null,
      provider: role.provider || null,
      providerName: role.providerName || null,
      model: role.model || null,
      modelName: role.modelName || role.model || null,
      command: role.command || null,
      reasoningEffort: role.reasoningEffort || null,
      available: role.available === true,
      reason: role.available ? null : (role.reason || '模型路由或 CLI 未就绪。'),
    }
  }).filter(Boolean)
}

/** Slot metadata for the workflow builder. */
export function buildWorkflowSlotCatalog() {
  const leading = [
    {
      id: 'manager',
      roleId: null,
      label: '项目总指挥',
      labelEn: 'Project lead',
      purpose: '负责项目规划、拆解任务、统筹管理、验收与最终交付；可选 DSH 原生模型，也可选 CLI Agent（由 DSH 执行主持按规划落地）。',
      purposeEn: 'Plans, coordinates, and owns final acceptance and delivery. Pick a DSH-native model or a CLI Agent; a DSH execution host follows the CLI plan.',
      nativeOnly: false,
      worker: false,
      allowNone: false,
      allowSelf: false,
    },
    {
      id: 'requirements',
      roleId: null,
      label: '需求澄清',
      labelEn: 'Requirements',
      purpose: '先与用户讨论明确需求；设为总指挥兼任时，由同一个模型先澄清再继续管理。',
      purposeEn: 'Clarifies requirements before delivery; can be handled by the lead or skipped entirely.',
      nativeOnly: true,
      worker: false,
      allowNone: true,
      allowSelf: true,
    },
  ]
  const workers = WORKFLOW_SLOT_SPECS.map((spec) => ({
    id: spec.slot,
    roleId: spec.roleId,
    label: spec.label,
    labelEn: spec.labelEn,
    purpose: spec.purpose,
    purposeEn: spec.purposeEn,
    nativeOnly: false,
    worker: true,
    allowNone: true,
    allowSelf: true,
  }))
  return [...leading, ...workers]
}

/**
 * Step keys a workflow passes through. They are deliberately transport- and
 * language-neutral: the client localizes the labels and the public API only
 * publishes these keys.
 */
export function workflowStageKeys(workflow) {
  if (!workflow) return []
  const steps = []
  if (workflow.requirements) steps.push('requirements')
  steps.push('plan')
  if (workflow.backend || workflow.frontend) steps.push('build')
  if (workflow.reviewer) steps.push('review')
  if (workflow.video) steps.push('video')
  steps.push('deliver')
  return steps
}

const PULSE_STEP_FOR_WORKER_ROLE = Object.freeze({
  manager: 'plan',
  executor: 'build',
  designer: 'build',
  reviewer: 'review',
  video: 'video',
})

function recordStartedAt(record) {
  const value = Date.parse(record && record.startedAt)
  return Number.isFinite(value) ? value : 0
}

function recordFinishedAt(record) {
  const value = Date.parse(record && (record.finishedAt || record.startedAt))
  return Number.isFinite(value) ? value : 0
}

function isRootLeadCall(record) {
  return Boolean(
    record &&
      record.kind === 'model_call' &&
      record.role === 'commander' &&
      !record.delegationId
  )
}

/**
 * Whether a running activity belongs to the displayed stage. A plain DSH
 * model call is commander work while planning/delivering (and the requirements
 * agent before handoff); during build/review/video only the matching workers
 * count, so a commander model call after a worker finished never paints that
 * worker's stage as still running.
 */
export function stepHasRunningActivity(step, records = []) {
  if (!step) return false
  for (const record of Array.isArray(records) ? records : []) {
    if (!record || record.status !== 'running') continue
    if (record.kind === 'model_call' && !record.delegationId) {
      if (step === 'requirements' || step === 'plan' || step === 'deliver') return true
      continue
    }
    if (PULSE_STEP_FOR_WORKER_ROLE[record.role] === step) return true
  }
  return false
}

/**
 * Thin, read-only inference used by the composer pulse. Requirements and
 * handoff are exact (`phase`); inside the manager phase the latest delegation
 * or CLI call is the most trustworthy hint available. A completed build with
 * no reviewer keeps "build" as the last reached step and points to the next
 * configured step, which keeps "next" honest without inventing completion.
 *
 * When the worker stage immediately before `deliver` is complete and the lead
 * has started a fresh root-level model call afterwards, the lead is closing
 * out (or delivering), so the displayed step advances to `deliver`. This is
 * the only way the terminal stage can be reached; without that signal we stay
 * honest and keep the last worker stage.
 */
export function inferWorkflowStage(workflow, phase, records = []) {
  const steps = workflowStageKeys(workflow)
  if (!workflow || !steps.length) return { steps, step: null, nextStep: null, inferred: false, completed: false }
  if (!phase) return { steps, step: null, nextStep: steps[0] || null, inferred: false, completed: false }
  if (phase === 'requirements' && steps.includes('requirements')) {
    return { steps, step: 'requirements', nextStep: steps[1] || null, inferred: false, completed: false }
  }
  if (phase !== 'manager') return { steps, step: null, nextStep: steps[0] || null, inferred: false, completed: false }

  const allRecords = Array.isArray(records) ? records : []
  const workers = allRecords
    .map((record, index) => ({ record, index }))
    .filter(({ record }) => record && (record.kind === 'delegation' || record.kind === 'cli_call'))
    .sort((a, b) => (recordStartedAt(b.record) - recordStartedAt(a.record)) || (a.index - b.index))
    .map(({ record }) => record)

  let step = 'plan'
  if (workers.length) {
    const running = workers.filter((record) => record.status === 'running')
    const candidates = running.length ? running : [workers[0]]
    let bestIndex = -1
    for (const record of candidates) {
      const candidate = PULSE_STEP_FOR_WORKER_ROLE[record.role]
      if (!candidate || !steps.includes(candidate)) continue
      const index = steps.indexOf(candidate)
      if (index > bestIndex) {
        bestIndex = index
        step = candidate
      }
    }
    if (bestIndex < 0) step = steps.includes('build') ? 'build' : 'plan'
  }
  if (!steps.includes(step)) step = 'plan'
  let index = steps.indexOf(step)
  let nextStep = index >= 0 ? steps[index + 1] || null : null
  let completed = false

  if (nextStep === 'deliver' && workers.length && !workers.some((record) => record.status === 'running')) {
    const latestEnd = Math.max(...workers.map(recordFinishedAt), 0)
    const workerPositions = workers.map((record) => allRecords.indexOf(record)).filter((position) => position >= 0)
    const newestWorkerPosition = workerPositions.length ? Math.min(...workerPositions) : -1
    // `activity.list()` returns newest-first. Timestamps can land in the same
    // millisecond in tests/fast machines, so use that order as a tie-breaker.
    const isLeadAfterLatestWorker = (record) => {
      if (!isRootLeadCall(record)) return false
      const startedAt = recordStartedAt(record)
      if (startedAt > latestEnd) return true
      if (startedAt < latestEnd) return false
      const position = allRecords.indexOf(record)
      return position >= 0 && (newestWorkerPosition < 0 || position < newestWorkerPosition)
    }
    const leadAfter = allRecords.some(isLeadAfterLatestWorker)
    if (leadAfter) {
      step = 'deliver'
      index = steps.indexOf('deliver')
      nextStep = null
      completed =
        !allRecords.some((record) => record.status === 'running') &&
        allRecords.some((record) => isLeadAfterLatestWorker(record) && record.status === 'completed')
    }
  }

  return { steps, step, nextStep, inferred: true, completed }
}

function summarizeSessionActivity(records) {
  let calls = 0
  let delegations = 0
  let running = 0
  let totalTokens = 0
  let durationMs = 0
  for (const record of records) {
    if (record.status === 'running') running += 1
    if (record.kind === 'delegation') {
      delegations += 1
      continue
    }
    if (record.kind !== 'model_call' && record.kind !== 'cli_call') continue
    calls += 1
    if (Number.isFinite(record.durationMs)) durationMs += record.durationMs
    if (record.usage && Number.isFinite(record.usage.totalTokens)) totalTokens += record.usage.totalTokens
  }
  return { records: records.length, calls, delegations, running, totalTokens, durationMs }
}

/** Default durable location for the chosen workflow and per-session phases. */
export function defaultWorkflowStorePath(env = process.env) {
  const home = nonEmptyString(env.DSH_HOME) || join(homedir(), '.dsh')
  const profile = (nonEmptyString(env.DSH_PROFILE) || 'default')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 40)
  return join(home, 'plugin-data', 'chllm-sota', `workflows-${profile}.json`)
}

/**
 * Tiny atomic JSON store for plugin-owned workflow data. It stores only
 * workflow choices/phases, never conversation content or credentials.
 */
export function createFileWorkflowStore(filePath) {
  if (!nonEmptyString(filePath)) throw new Error('工作流状态存储路径不能为空。')
  return {
    path: filePath,
    async load() {
      let text
      try {
        text = await readFile(filePath, 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') return null
        throw error
      }
      try {
        return JSON.parse(text)
      } catch (error) {
        throw new Error(`工作流状态文件不是有效 JSON：${readableError(error)}`)
      }
    },
    async save(value) {
      const payload = JSON.stringify(value, null, 2)
      await mkdir(dirname(filePath), { recursive: true })
      const temp = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}.tmp`
      await writeFile(temp, payload, 'utf8')
      try {
        await rename(temp, filePath)
      } catch (error) {
        try {
          await writeFile(filePath, payload, 'utf8')
          await unlink(temp)
        } catch {
          throw error
        }
      }
    },
  }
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
 * Compatibility helper for callers of the 0.3 API. The live host now builds
 * prompts from a workflow snapshot; this returns the manager prompt for the
 * default workflow after its requirements phase.
 */
export function buildCommanderPrompt(_definitions, roles) {
  const standard = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === DEFAULT_WORKFLOW_ID)
  return buildManagerPrompt(standard, roles, { requirementsOutcome: 'completed' })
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
export function buildCliInvocation(spec, task, options = {}) {
  if (spec.cli === 'kimi') {
    return {
      outputKind: 'kimi-stream-json',
      stdin: String(task ?? ''),
      args: [
        '--model', spec.cliModel || DEFAULT_KIMI_CLI_MODEL,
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
    const limit = options && Number(options.timeoutMs)
    if (Number.isFinite(limit) && limit > CLI_COOPERATIVE_TIMEOUT_MARGIN_MS + 1000) {
      // Let `mcode exec` own the deadline first: it aborts the run, returns a
      // structured timeout result, removes its runtime lease and exits. The
      // wrapper's hard timer stays as the last-resort process-tree reaper.
      args.push('--timeout', `${Math.floor((limit - CLI_COOPERATIVE_TIMEOUT_MARGIN_MS) / 1000)}s`)
    }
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
    ...(result.status === 'timeout' ? { timedOut: true } : {}),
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

function powershellExecutable(env = process.env) {
  const root = nonEmptyString(env.SystemRoot) || nonEmptyString(env.windir) || nonEmptyString(process.env.SystemRoot) || 'C:\\Windows'
  const candidate = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(candidate) ? candidate : 'powershell.exe'
}

/**
 * Send Ctrl+C to a Windows CLI's console so `mcode exec` (and other Node
 * CLIs that handle SIGINT) can abort, shut down their runtime and release
 * owner leases instead of being force-killed. Returns false when the target
 * has no console, no helper is available, or the console is shared with the
 * host / another process; the caller then falls back to taskkill /T /F.
 */
function signalWindowsConsoleTree(pid, env = process.env) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) {
      resolve(false)
      return
    }
    if (!existsSync(WINDOWS_CONSOLE_SIGNAL_SCRIPT)) {
      resolve(false)
      return
    }
    try {
      execFile(
        powershellExecutable(env),
        [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', WINDOWS_CONSOLE_SIGNAL_SCRIPT,
          '-TargetPid', String(pid),
          '-HostPid', String(process.pid),
        ],
        { windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 },
        (error) => resolve(!error),
      )
    } catch {
      resolve(false)
    }
  })
}

/** Runtime owner-lease directories mcode may use for the current profile. */
export function minimaxOwnerLeaseDirs(env = process.env) {
  const home = nonEmptyString(env.USERPROFILE) || nonEmptyString(env.HOME) || homedir()
  // An explicit MINIMAX_DATA_DIR isolates this CLI from the desktop app's
  // default data directory; only inspect that directory in that case.
  const roots = nonEmptyString(env.MINIMAX_DATA_DIR)
    ? [env.MINIMAX_DATA_DIR]
    : [join(home, '.minimax'), join(home, '.minimax-code')]
  return [...new Set(roots.map((root) => join(root, 'v2', 'runtime-owner-leases')))]
}

/** Snapshot the `.owner` lease files present before a MiniMax CLI run. */
export function snapshotMinimaxOwnerLeases(env = process.env) {
  const files = new Set()
  for (const dir of minimaxOwnerLeaseDirs(env)) {
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.owner')) files.add(join(dir, entry.name))
      }
    } catch {}
  }
  return files
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

/**
 * After a MiniMax CLI run, remove only NEW `.owner` leases whose owner PID is
 * already dead. This is a safety net for force-kill fallbacks: normal
 * `mcode` shutdown (including --timeout and Ctrl+C) removes its own lease.
 * Existing leases and leases owned by a live runtime are never touched.
 */
export function cleanupMinimaxStaleOwnerLeases(before, env = process.env) {
  if (!(before instanceof Set)) return []
  const removed = []
  for (const dir of minimaxOwnerLeaseDirs(env)) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.owner')) continue
      const file = join(dir, entry.name)
      if (before.has(file)) continue
      let ownerPid = null
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (parsed && Number.isInteger(parsed.pid)) ownerPid = parsed.pid
      } catch {}
      if (ownerPid && isProcessAlive(ownerPid)) continue
      try {
        unlinkSync(file)
        removed.push(file)
      } catch {}
    }
  }
  return removed
}

async function inspectWindowsProcess(pid) {
  const script = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue`,
    'if ($p) {',
    '  [pscustomobject]@{',
    '    pid = [int]$p.ProcessId',
    '    cmd = [string]$p.CommandLine',
    '    created = ([DateTime]$p.CreationDate).ToUniversalTime().ToString("o")',
    '  } | ConvertTo-Json -Compress',
    '}',
  ].join('\n')
  try {
    const { stdout } = await execFileAsync(
      powershellExecutable(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 128 * 1024 },
    )
    const text = String(stdout || '').trim()
    if (!text) return null
    const info = JSON.parse(text)
    return info && typeof info === 'object' ? info : null
  } catch {
    return null
  }
}

function isExpectedStaleCliWorker(record, info) {
  if (!record || !info) return false
  if (info.pid !== undefined && Number(info.pid) !== record.workerPid) return false
  const commandLine = String(info.cmd || info.commandLine || '')
  if (!commandLine) return false
  const matches = record.cli === 'minimax'
    ? /mcode(?:\.cmd|\.exe)?/i.test(commandLine) && /\bexec\b/i.test(commandLine)
    : record.cli === 'kimi'
      ? /kimi(?:\.exe|\.cmd)?/i.test(commandLine) && /(?:--prompt|--stdin|stream-json)/i.test(commandLine)
      : /mcode|kimi/i.test(commandLine)
  if (!matches) return false
  const created = Date.parse(info.created || info.createdAt || '')
  const started = Date.parse(record.startedAt || '')
  if (!Number.isFinite(created) || !Number.isFinite(started)) return false
  // Guard against PID reuse: a worker recorded by this run must have been
  // created around the time the run started (not hours before/after it).
  return created >= started - 120000 && created <= started + 300000
}

function killWindowsProcessTree(pid) {
  return new Promise((resolve) => {
    try {
      execFile('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, timeout: 15000 }, (error) => {
        resolve(!error)
      })
    } catch {
      resolve(false)
    }
  })
}

/**
 * On plugin startup, look for CLI records that a previous host crash left as
 * `interrupted` and reap their worker if it is still alive. Only Windows is
 * handled; a process is killed only if its command line still looks like the
 * recorded CLI and its creation time matches the recorded start (avoiding PID
 * reuse). Tests can inject `inspectProcess` / `killProcessTree`.
 */
export async function cleanupStaleCliWorkers(activity, options = {}) {
  const platform = options.platform || process.platform
  if (platform !== 'win32' || !activity || typeof activity.list !== 'function') return []
  let records = []
  try {
    records = activity.list({ kind: 'cli_call', limit: 500 })
  } catch {
    return []
  }
  const inspect = typeof options.inspectProcess === 'function' ? options.inspectProcess : inspectWindowsProcess
  const kill = typeof options.killProcessTree === 'function' ? options.killProcessTree : killWindowsProcessTree
  const reaped = []
  for (const record of records) {
    if (!record || record.kind !== 'cli_call' || record.status !== 'interrupted') continue
    if (record.staleWorkerReaped === true) continue
    if (!Number.isInteger(record.workerPid) || record.workerPid <= 0) continue
    let info = null
    try {
      info = await inspect(record.workerPid)
    } catch {
      info = null
    }
    if (!isExpectedStaleCliWorker(record, info)) continue
    let killed = false
    try {
      killed = await kill(record.workerPid)
    } catch {
      killed = false
    }
    if (!killed) continue
    reaped.push(record.workerPid)
    try {
      activity.updateRecord(record.id, {
        staleWorkerReaped: true,
        staleWorkerReapedAt: new Date().toISOString(),
        error: `${record.error || '上次运行在记录结束前中断。'}\n上次崩溃遗留的 CLI 进程（PID ${record.workerPid}）已回收。`,
      })
    } catch {}
  }
  return reaped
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
  const invocation = buildCliInvocation(spec, task, { timeoutMs })
  const id = randomUUID()
  const cliName = spec.cli === 'kimi' ? 'Kimi Code CLI' : 'MiniMax Code CLI'
  const initialModel = spec.cli === 'kimi'
    ? (spec.cliModel || DEFAULT_KIMI_CLI_MODEL)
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
        timeoutMs,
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

  // MiniMax keeps a runtime owner lease while mcode runs. Normal shutdown
  // removes it; if a force-kill fallback ever runs, only leases created during
  // this run and owned by a dead PID are swept below.
  const ownerLeasesBefore = spec.cli === 'minimax' ? snapshotMinimaxOwnerLeases(env) : null

  let child
  try {
    child = spawnCommand(executable, invocation.args, {
      cwd,
      env: {
        ...env,
        NO_COLOR: '1',
        ...(spec.cli === 'kimi' && nonEmptyString(spec.reasoningEffort)
          ? { KIMI_MODEL_THINKING_EFFORT: spec.reasoningEffort }
          : {}),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // On POSIX make the CLI the leader of a new process group, so an abort
      // can terminate the whole worker tree rather than leaving grandchildren
      // behind. Windows uses taskkill /T below.
      detached: process.platform !== 'win32',
    })
  } catch (error) {
    const message = `无法启动 ${spec.cli} CLI：${readableError(error)}`
    recordOutcome('failed', { error: message })
    throw new Error(message)
  }
  if (ledger && recordId) {
    try {
      ledger.updateRecord(recordId, {
        workerPid: Number.isInteger(child.pid) ? child.pid : null,
      })
    } catch {}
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
    if (!child) return
    if (!child.pid) {
      if (killIssued) return
      killIssued = true
      try { child.kill?.() } catch {}
      return
    }
    if (killIssued) return
    killIssued = true
    if (process.platform === 'win32') {
      const killTree = () => {
        if (settled) return
        try {
          execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, (error) => {
            if (error) {
              try { child.kill() } catch {}
            }
          })
        } catch {
          try { child.kill() } catch {}
        }
      }
      // Prefer letting mcode handle SIGINT so it can flush and shut down its
      // runtime. If it cannot receive Ctrl+C (no console / shared console),
      // fall back to the process-tree reaper immediately.
      void signalWindowsConsoleTree(child.pid, env).then((signalled) => {
        if (settled) return
        if (!signalled) {
          killTree()
          return
        }
        forceTimer = setTimeout(() => {
          forceTimer = null
          if (!settled) killTree()
        }, WINDOWS_GRACEFUL_STOP_GRACE_MS)
        forceTimer.unref?.()
      }).catch(() => {
        if (!settled) killTree()
      })
      return
    }
    const signalTree = (sig) => {
      try { process.kill(-child.pid, sig) } catch { try { child.kill(sig) } catch {} }
    }
    signalTree('SIGTERM')
    forceTimer = setTimeout(() => { signalTree('SIGKILL') }, 5000)
    forceTimer.unref?.()
  }

  function finish(code, exitSignal, spawnError) {
    if (settled) return
    settled = true
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (forceTimer) clearTimeout(forceTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    if (ownerLeasesBefore) {
      // Wait a moment for the dying runtime to release its own lease; retry a
      // few times only when a new dead-owner lease is still present.
      let attempts = 0
      const sweep = () => {
        attempts += 1
        let removed = []
        try { removed = cleanupMinimaxStaleOwnerLeases(ownerLeasesBefore, env) } catch {}
        if (removed.length === 0 && attempts < 6) {
          const timer = setTimeout(sweep, 500)
          timer.unref?.()
        }
      }
      const timer = setTimeout(sweep, 500)
      timer.unref?.()
    }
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
    if (timedOut) {
      const tail = stderrTail.trim() ? `\n${stderrTail.trim()}` : ''
      const diagnostic = truncateUtf8(`${spec.cli} CLI 执行超时（${Math.max(1, Math.round(timeoutMs / 1000))} 秒）；已停止并回收其进程树。${tail}`, 4000)
      recordOutcome('failed', {
        error: diagnostic,
        usage,
        usageByModel,
        model: usedModel,
        finishReason: 'timeout',
      })
      resolveResult({
        output: [],
        stopReason: 'error',
        diagnostic,
      })
      return
    }
    const exitInfo = typeof code === 'number' ? `退出码 ${code}` : `终止信号 ${exitSignal || 'unknown'}`
    if (code !== 0) {
      if (spec.cli === 'minimax' && parsed.timedOut) {
        const detail = [parsed.error, stderrTail.trim()].filter(Boolean).join('\n')
        const taskLimitSeconds = Math.max(1, Math.round(timeoutMs / 1000))
        const cooperativeSeconds = Math.max(1, Math.round((timeoutMs - CLI_COOPERATIVE_TIMEOUT_MARGIN_MS) / 1000))
        const diagnostic = truncateUtf8(
          `MiniMax CLI 执行超时（任务上限 ${taskLimitSeconds} 秒，内置截止 ${cooperativeSeconds} 秒）；已按内置超时自行停止并退出。${detail ? `\n${detail}` : ''}`,
          4000,
        )
        recordOutcome('failed', {
          error: diagnostic,
          usage,
          usageByModel,
          model: usedModel,
          finishReason: 'timeout',
        })
        resolveResult({
          output: [],
          stopReason: 'error',
          diagnostic,
        })
        return
      }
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
  providerName = cliProviderName(roleId),
  findCommand = findExecutable,
  spawnCommand = spawnResolvedCommand,
  env = process.env,
  platform = process.platform,
  ledger = null,
  onRun = null,
}) {
  const command = spec.cli === 'kimi' ? 'kimi' : 'mcode'
  return {
    name: providerName,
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
      const run = runCliAgent({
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
      try { if (typeof onRun === 'function') onRun(run) } catch {}
      return run
    },
  }
}

function routeSelection(role) {
  return {
    provider: role.provider,
    model: role.model,
    ...(role.reasoningEffort ? { reasoningEffort: role.reasoningEffort } : {}),
  }
}

async function refreshStateRoles(state) {
  if (state.disposed) throw new Error('多模型协作插件已关闭。')
  try {
    await state.refresh()
  } catch (error) {
    throw new Error(`刷新模型/CLI 可用性失败：${readableError(error)}`)
  }
}

function once(fn) {
  let called = false
  return () => {
    if (called) return
    called = true
    try { fn() } catch {}
  }
}

function makeDelegateTool(ctx, entry, state) {
  const initialRoles = workflowDelegateRoles(entry.workflow, state.roles)
  const roleIds = Object.keys(initialRoles)
  const roleSummary = roleIds
    .map((id) => `${id}（${initialRoles[id].label} · ${initialRoles[id].agentLabel}）`)
    .join('、')
  const parameters = {
    type: 'object',
    additionalProperties: false,
    properties: {
      role: {
        type: 'string',
        enum: roleIds,
        description: `要使用的 worker 角色：${roleSummary || '当前工作流未启用 worker'}。`,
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
    description: `把一项完整任务按当前工作流的角色交给独立的专家 worker。可用角色：${roleSummary || '无'}。DSH 原生角色使用子会话，CLI 角色使用各自的 Agent 工具在共享工作区工作。此工具只能由项目总指挥在规划/实施阶段调用；需求澄清阶段调用会被拒绝。worker 看不到当前对话，只会收到 task 文本；完成后系统会送来结果，不需要轮询。`,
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
      if (!parent) throw new Error('team_delegate 需要由项目总指挥会话调用。')
      if (!isOrdinaryRootAgent(parent)) {
        throw new Error('team_delegate 只能由顶层总指挥会话调用；子代理请直接完成当前任务并回报。')
      }
      if (entry.phase !== 'manager') {
        throw new Error('当前仍处于需求澄清阶段。请先与用户确认需求，调用 confirm_requirements 完成交接，再使用 team_delegate。')
      }
      if (!args || typeof args.role !== 'string' || !roleIds.includes(args.role)) {
        throw new Error(`当前工作流没有启用的 worker 角色：${args && args.role ? args.role : '未知'}。`)
      }

      let role = workflowDelegateRoles(entry.workflow, state.roles)[args.role]
      if (!role || !role.available) {
        await refreshStateRoles(state)
        role = workflowDelegateRoles(entry.workflow, state.roles)[args.role]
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
}

function makeRequirementsTool(ctx, entry, state) {
  return {
    name: REQUIREMENTS_TOOL,
    description: '需求澄清已经完成、且用户明确确认后调用：提交需求确认单并将会话移交给项目总指挥。只有当前处于需求澄清阶段时才能调用；提交后你不再负责规划和实施。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        summary: {
          type: 'string',
          description: '需求确认单（Markdown）：目标、交付物、范围边界、关键约束、验收标准、未决事项（如有）。将直接交给项目总指挥。',
        },
      },
      required: ['summary'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string' },
          manager: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['kind', 'manager', 'summary'],
      },
      render(_args, value) {
        const managerIsCli = state.roles[entry.workflow.manager]?.transport === 'cli'
        return [{
          type: 'text',
          text: managerIsCli
            ? `需求已确认并归档。以下是交给项目总指挥 ${value.manager} 的需求确认单：\n\n${value.summary}\n\n接下来由项目总指挥 ${value.manager} 主导规划；你现在是执行主持，请通过 team_delegate 派发 role="manager"，请其基于需求确认单给出完整规划。`
            : `需求已确认并归档。以下是交给项目总指挥 ${value.manager} 的需求确认单：\n\n${value.summary}\n\n请项目总指挥基于此直接进入项目规划与管理。`,
        }]
      },
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec && exec.agent
      if (!agent) throw new Error('confirm_requirements 需要由需求澄清会话调用。')
      if (!isOrdinaryRootAgent(agent)) throw new Error('confirm_requirements 只能由顶层需求澄清会话调用。')
      if (entry.phase !== 'requirements') throw new Error('当前不在需求澄清阶段，不能再次提交需求确认单。')

      const summary = args && nonEmptyString(args.summary)
      if (!summary) throw new Error('需求确认单 summary 不能为空。')
      if (summary.length > 20000) throw new Error('需求确认单 summary 过长（最多 20000 字符）。')

      let managerRole = state.roles[entry.workflow.manager]
      if (!managerRole || !managerRole.available) {
        await refreshStateRoles(state)
        managerRole = state.roles[entry.workflow.manager]
      }
      if (!managerRole || !managerRole.available) {
        throw new Error(`项目总指挥 ${entry.workflow.manager} 尚未就绪：${managerRole ? managerRole.reason : '模型路由未解析'}。`)
      }
      let targetRole = workflowManagerRouteRole(entry.workflow, state.roles)
      if (!targetRole || !targetRole.available || targetRole.transport !== 'dsh') {
        await refreshStateRoles(state)
        managerRole = state.roles[entry.workflow.manager]
        targetRole = workflowManagerRouteRole(entry.workflow, state.roles)
      }
      if (!targetRole || !targetRole.available || targetRole.transport !== 'dsh') {
        const driverId = managerRole && managerRole.transport === 'cli'
          ? workflowDriverAgentId(entry.workflow, state.roles)
          : null
        throw new Error(driverId
          ? `执行主持 ${driverId} 尚未就绪：${targetRole ? targetRole.reason : 'DSH 原生模型路由未解析'}。`
          : `项目总指挥 ${entry.workflow.manager} 尚未就绪：${targetRole ? targetRole.reason : '模型路由未解析'}。`)
      }
      const target = routeSelection(targetRole)
      const previous = {
        phase: entry.phase,
        outcome: entry.requirementsOutcome,
        summary: entry.requirementsSummary,
        route: entry.route,
      }
      entry.phase = 'manager'
      entry.requirementsOutcome = 'completed'
      entry.requirementsSummary = summary
      entry.route = target
      try {
        agent.model.select(target)
      } catch (error) {
        entry.phase = previous.phase
        entry.requirementsOutcome = previous.outcome
        entry.requirementsSummary = previous.summary
        entry.route = previous.route
        throw new Error(`切换规划阶段模型失败：${readableError(error)}`)
      }

      if (entry.confirmToolDisposer) entry.confirmToolDisposer()
      try {
        if (typeof state.persistSession === 'function') await state.persistSession(entry)
      } catch (error) {
        if (state.log) state.log('warn', 'could not persist requirements handoff:', readableError(error))
      }
      return {
        kind: 'requirements-confirmed',
        manager: agentDisplayName(entry.workflow.manager, managerRole),
        summary,
      }
    },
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
  const cli = detectCliAgentsWithReadiness({ platform, env, exists })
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

function normalizeSessionRoute(raw) {
  if (!raw || typeof raw !== 'object') return null
  const provider = nonEmptyString(raw.provider)
  const model = nonEmptyString(raw.model)
  if (!provider || !model) return null
  const reasoningEffort = nonEmptyString(raw.reasoningEffort)
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

/**
 * Identity for "is this still the same collaboration plan?" — two snapshots
 * with the same id can differ when a built-in preset or a custom workflow is
 * revised. Metadata/prompt text may refresh in place, but role assignments and
 * prompt controls changing require a fresh plan for the Session.
 */
function sameWorkflowPlan(left, right) {
  if (!left || !right || left.id !== right.id) return false
  return JSON.stringify([
    left.manager || null,
    left.requirements || null,
    left.backend || null,
    left.frontend || null,
    left.reviewer || null,
    left.video || null,
    left.parallel !== false,
    left.customPrompt || '',
  ]) === JSON.stringify([
    right.manager || null,
    right.requirements || null,
    right.backend || null,
    right.frontend || null,
    right.reviewer || null,
    right.video || null,
    right.parallel !== false,
    right.customPrompt || '',
  ])
}

/** Persisted markers that scope stage inference to the current workflow run. */
function runMarkersOf(source) {
  const markers = {}
  if (source && typeof source.runStartedAt === 'string' && source.runStartedAt) {
    markers.runStartedAt = source.runStartedAt
  }
  if (source && typeof source.runAfterRecordId === 'string' && source.runAfterRecordId) {
    markers.runAfterRecordId = source.runAfterRecordId
  }
  return markers
}

/**
 * Keep only the records produced by the current collaboration run. `afterId`
 * is the newest record at reset time, so timestamp ties cannot leak old build
 * or review records into a newly selected workflow. Ordinary-chat root model
 * calls made while collaboration was off are marked workflowRelevant:false.
 */
function workflowRecordsForSession(allRecords, source) {
  const list = (Array.isArray(allRecords) ? allRecords : [])
    .filter((record) => record && record.workflowRelevant !== false)
  const afterId = source && typeof source.runAfterRecordId === 'string' ? source.runAfterRecordId : null
  if (afterId) {
    const index = list.findIndex((record) => record.id === afterId)
    if (index >= 0) return list.slice(0, index)
  }
  const cutoff = source && typeof source.runStartedAt === 'string' ? Date.parse(source.runStartedAt) : NaN
  if (!Number.isFinite(cutoff)) return list
  return list.filter((record) => recordStartedAt(record) >= cutoff)
}

function normalizeWorkflowSessions(rawSessions, definitions) {
  const sessions = {}
  if (!rawSessions || typeof rawSessions !== 'object' || Array.isArray(rawSessions)) return sessions
  for (const [sessionId, item] of Object.entries(rawSessions)) {
    if (typeof sessionId !== 'string' || !sessionId || !item || typeof item !== 'object') continue
    if (!item.workflow || typeof item.workflow !== 'object') continue
    try {
      let workflow = normalizeWorkflowDefinition(item.workflow, {
        id: item.workflow.id,
        builtin: Boolean(item.workflow.builtin),
        definitions,
        createdAt: item.workflow.createdAt,
        updatedAt: item.workflow.updatedAt,
      })
      // A blank Session cannot have any user-visible stake in an old preset
      // snapshot: follow the current built-in so a revised Standard (DeepSeek
      // review) or removed requirements phase takes effect on startup.
      const blankHasSummary = typeof item.requirementsSummary === 'string'
        && item.requirementsSummary.trim() !== ''
      // A requirements-phase fallback (old Standard without DeepSeek) can leave
      // a blank session in manager mode with no handoff summary; treat that as
      // untouched too, but never reset a real handoff that has a summary.
      const untouchedBlank = item.hasUserInput !== true && (
        item.phase !== 'manager'
        || !item.workflow.requirements
        || !blankHasSummary
      )
      const currentBuiltin = untouchedBlank && item.workflow.builtin === true
        ? BUILTIN_WORKFLOWS.find((entry) => entry.id === workflow.id)
        : null
      let phase
      let outcome
      if (currentBuiltin) {
        workflow = currentBuiltin
        phase = workflow.requirements ? 'requirements' : 'manager'
        outcome = phase === 'requirements' ? 'pending' : 'none'
      } else {
        const requirementsId = workflowRequirementsAgentId(workflow)
        phase = item.phase === 'requirements' ? 'requirements' : 'manager'
        if (!requirementsId) phase = 'manager'
        if (['pending', 'completed', 'none', 'unavailable'].includes(item.requirementsOutcome)) {
          outcome = item.requirementsOutcome
        }
        if (phase === 'requirements') outcome = 'pending'
        if (!workflow.requirements || !requirementsId) outcome = 'none'
        if (!outcome) outcome = phase === 'requirements' ? 'pending' : 'completed'
      }
      const baseline = normalizeSessionRoute(item.baseline)

      sessions[sessionId] = {
        workflow,
        phase,
        requirementsOutcome: outcome,
        hasUserInput: item.hasUserInput === true,
        ...(item.collaboration === false ? { collaboration: false } : {}),
        ...(baseline ? { baseline } : {}),
        ...(typeof item.requirementsSummary === 'string' ? { requirementsSummary: item.requirementsSummary } : {}),
        ...(typeof item.updatedAt === 'string' ? { updatedAt: item.updatedAt } : {}),
        ...runMarkersOf(item),
      }
    } catch {
      // Ignore a stale session snapshot; the Session will be picked up again
      // and attached using the currently active workflow.
    }
  }
  return sessions
}

function readJsonRequestBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (error) => {
      if (done) return
      done = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (done) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > limitBytes) {
        fail(new Error('请求内容过大。'))
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (done) return
      done = true
      if (size === 0) {
        resolve({})
        return
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('请求体必须是 JSON 对象。')
        }
        resolve(value)
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', fail)
  })
}

/** Default JSONL ledger lives outside the repository, in the DSH home. */
export function defaultActivityPath(env = process.env) {
  const home = nonEmptyString(env.DSH_HOME)
    || join(nonEmptyString(env.USERPROFILE) || nonEmptyString(env.HOME) || homedir(), '.dsh')
  return join(home, 'chllm-sota', 'activity.jsonl')
}

/** Plugin-managed CLI installation root (kept outside system PATH). */
export function defaultManagedCliHome(env = process.env) {
  const home = nonEmptyString(env.DSH_HOME)
    || join(nonEmptyString(env.USERPROFILE) || nonEmptyString(env.HOME) || homedir(), '.dsh')
  return join(home, 'plugin-data', 'chllm-sota', 'cli')
}

export const MANAGED_CLI_TOOLS = Object.freeze(['kimi', 'minimax'])
const CLI_INSTALL_URLS = Object.freeze({
  kimi: 'https://code.kimi.com/kimi-code/install.ps1',
  minimax: 'https://filecdn.minimax.chat/public/install.ps1',
})
const CLI_NPM_MIRROR = 'https://registry.npmmirror.com'
const CLI_INSTALL_TIMEOUT_MS = 15 * 60 * 1000

async function registryReachable(url, timeoutMs = 2500) {
  if (typeof fetch !== 'function' || typeof AbortSignal === 'undefined' || typeof AbortSignal.timeout !== 'function') {
    return true
  }
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) })
    return response.status >= 200 && response.status < 500
  } catch {
    return false
  }
}

function stripTerminalControls(text) {
  return String(text || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
}

function environmentWithPrependedPath(env, directories) {
  const key = Object.keys(env).find((name) => name.toLowerCase() === 'path') || 'Path'
  const current = env[key] || ''
  return { ...env, [key]: [...directories, current].filter(Boolean).join(';') }
}

function windowsPowerShellPath(env) {
  const root = nonEmptyString(env.SystemRoot) || nonEmptyString(env.WINDIR) || 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

function runPowerShellInstaller({
  url,
  env,
  onLine,
  spawnImpl = spawn,
  timeoutMs = CLI_INSTALL_TIMEOUT_MS,
}) {
  return new Promise((resolve) => {
    const command = [
      "$ErrorActionPreference='Stop'",
      "$ProgressPreference='SilentlyContinue'",
      'try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}',
      `$r = Invoke-WebRequest -UseBasicParsing -Uri '${url}' -TimeoutSec 120`,
      '$t = if ($r.Content -is [byte[]]) { [Text.Encoding]::UTF8.GetString($r.Content) } else { [string]$r.Content }',
      'Invoke-Expression $t',
    ].join('; ')
    let child
    try {
      child = spawnImpl(
        windowsPowerShellPath(env),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
        {
          env,
          cwd: nonEmptyString(env.USERPROFILE) || process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        },
      )
    } catch (error) {
      resolve({ ok: false, code: null, error: readableError(error), log: '' })
      return
    }
    let log = ''
    let stderrText = ''
    const buffers = { stdout: '', stderr: '' }
    let settled = false
    function flush(stream) {
      let index
      while ((index = buffers[stream].indexOf('\n')) >= 0) {
        const line = buffers[stream].slice(0, index).replace(/\r$/, '').trim()
        buffers[stream] = buffers[stream].slice(index + 1)
        if (line) {
          if (stream === 'stderr') stderrText += `${line}\n`
          try { onLine?.(line, stream === 'stderr') } catch {}
        }
      }
    }
    function feed(chunk, stream) {
      const text = stripTerminalControls(String(chunk))
      log = (log + text).slice(-16000)
      buffers[stream] += text
      flush(stream)
    }
    child.stdout?.on('data', (chunk) => feed(chunk, 'stdout'))
    child.stderr?.on('data', (chunk) => feed(chunk, 'stderr'))
    const timer = setTimeout(() => {
      if (settled) return
      try { execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => {}) } catch {}
      try { child.kill() } catch {}
      settled = true
      resolve({ ok: false, code: null, error: `安装超时（${Math.round(timeoutMs / 1000)} 秒）。`, log })
    }, timeoutMs)
    timer.unref?.()
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: false, code: null, error: readableError(error), log })
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const stream of ['stdout', 'stderr']) {
        const tail = buffers[stream].trim()
        if (tail) {
          if (stream === 'stderr') stderrText += `${tail}\n`
          try { onLine?.(tail, stream === 'stderr') } catch {}
        }
      }
      if (code === 0) {
        resolve({ ok: true, code: 0, error: null, log })
        return
      }
      const lines = stderrText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      const detail = lines.at(-1) || (code === null ? '安装进程被终止。' : `安装进程退出码 ${code}。`)
      resolve({ ok: false, code, error: detail.slice(0, 500), log })
    })
  })
}

/**
 * Install the official CLIs into the plugin-managed directory. Nothing is
 * written to the system PATH: official installers are started with their
 * no-modify-path switch and the plugin's own resolver searches this directory.
 * If the official npm registry is unreachable, MiniMax retries through a
 * public mirror before reporting failure.
 */
export async function installManagedCliTools({
  tools = MANAGED_CLI_TOOLS,
  root = defaultManagedCliHome(),
  env = process.env,
  platform = process.platform,
  onEvent = () => {},
  spawnImpl = spawn,
  exists = existsSync,
} = {}) {
  const targets = [...new Set(Array.isArray(tools) ? tools : [])].filter((tool) => MANAGED_CLI_TOOLS.includes(tool))
  const results = {}
  if (platform !== 'win32') {
    return { ok: false, error: 'CLI 自动安装目前只支持 Windows。', results }
  }
  const pathDirs = [
    join(root, 'kimi', 'bin'),
    join(root, 'kimi'),
    join(root, 'minimax'),
    join(root, 'minimax', 'bin'),
  ]
  const emit = (event) => {
    try { onEvent(event) } catch {}
  }
  for (const tool of targets) {
    const guide = CLI_GUIDES[tool]
    const installDir = join(root, tool === 'kimi' ? 'kimi' : 'minimax')
    const baseEnv = {
      ...env,
      ...(tool === 'kimi'
        ? { KIMI_INSTALL_DIR: installDir, KIMI_NO_MODIFY_PATH: '1' }
        : { MCODE_INSTALL_DIR: installDir, MCODE_NO_MODIFY_PATH: '1' }),
      NO_COLOR: '1',
    }
    const baseRunEnv = environmentWithPrependedPath(baseEnv, pathDirs)
    const mirror = nonEmptyString(env.CHLLM_NPM_MIRROR) || CLI_NPM_MIRROR
    const attempts = []
    if (tool === 'minimax' && !nonEmptyString(env.MCODE_NPM_REGISTRY)) {
      const mirrorEnv = { ...baseRunEnv, MCODE_NPM_REGISTRY: mirror }
      const officialReachable = await registryReachable('https://registry.npmjs.org/@minimax-ai%2fcode')
      if (officialReachable) {
        attempts.push({ env: baseRunEnv, label: 'official' })
        attempts.push({ env: mirrorEnv, label: 'mirror', retryMessage: '官方 npm 源不可用，正在切换镜像重试…' })
      } else {
        attempts.push({ env: mirrorEnv, label: 'mirror' })
        attempts.push({ env: baseRunEnv, label: 'official', retryMessage: '镜像源不可用，正在切换官方 npm 源重试…' })
      }
    } else {
      attempts.push({ env: baseRunEnv, label: 'official' })
    }
    emit({ type: 'tool-start', tool, message: `正在安装 ${guide.name}…` })
    let outcome = { ok: false, error: '安装失败。', log: '' }
    try {
      for (let index = 0; index < attempts.length; index += 1) {
        const attempt = attempts[index]
        if (index > 0) {
          emit({ type: 'tool-retry', tool, message: attempt.retryMessage || '正在重试…' })
        }
        const logTail = (line) => {
          const text = String(line || '').trim()
          if (!text) return
          emit({ type: 'tool-progress', tool, message: text.slice(0, 280), line: text.slice(0, 1200) })
        }
        const run = await runPowerShellInstaller({
          url: CLI_INSTALL_URLS[tool],
          env: attempt.env,
          onLine: logTail,
          spawnImpl,
        })
        if (run.ok) {
          const executable = findExecutable(guide.command, {
            platform,
            env: attempt.env,
            exists,
            extraDirs: pathDirs,
          })
          if (executable) {
            outcome = { ok: true, path: executable, log: run.log || '' }
            break
          }
          outcome = {
            ok: false,
            error: `安装脚本已结束，但仍未找到 ${guide.command} 命令。`,
            log: run.log || '',
          }
          break
        }
        outcome = { ok: false, error: run.error || '安装失败。', log: run.log || '' }
        const next = attempts[index + 1]
        if (!next) break
        const retryable = /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|registry\.npmjs\.org/i
          .test(`${run.error || ''}\n${run.log || ''}`)
        if (!retryable) break
      }
    } catch (error) {
      outcome = { ok: false, error: readableError(error), log: outcome.log || '' }
    }
    results[tool] = outcome
    if (outcome.ok) {
      emit({
        type: 'tool-complete',
        tool,
        path: outcome.path,
        message: `${guide.name} 已安装`,
        logTail: String(outcome.log || '').slice(-6000),
      })
    } else {
      emit({
        type: 'tool-failed',
        tool,
        error: outcome.error,
        message: `${guide.name} 安装失败`,
        logTail: String(outcome.log || '').slice(-8000),
      })
    }
  }
  return { ok: targets.length > 0 && targets.every((tool) => results[tool] && results[tool].ok), results }
}

/**
 * DSH host entry. Called once when the bundle is enabled in the Plugins page
 * and disposed when it is disabled; all runtime effects are owned by ctx.
 */
export async function apply(ctx, rawConfig = {}, options = {}) {
  const definitions = normalizeRoleDefinitions(rawConfig)
  const baseEfforts = {}
  for (const roleId of Object.keys(DEFAULT_ROLES)) {
    baseEfforts[roleId] = definitions[roleId]?.reasoningEffort
  }
  const detectEnvironment = typeof options.detectLocalEnvironment === 'function'
    ? options.detectLocalEnvironment
    : detectLocalEnvironment
  const detectCli = typeof options.detectCliAgents === 'function'
    ? options.detectCliAgents
    : detectCliAgentsWithReadiness
  const workflowStore = options.workflowStore === false
    ? null
    : (options.workflowStore || createFileWorkflowStore(defaultWorkflowStorePath()))
  const state = {
    definitions,
    catalog: [],
    cli: {},
    roles: {},
    disposed: false,
    refresh: undefined,
    workflows: new Map(BUILTIN_WORKFLOWS.map((workflow) => [workflow.id, workflow])),
    customWorkflows: [],
    activeWorkflowId: DEFAULT_WORKFLOW_ID,
    activeWorkflow: BUILTIN_WORKFLOWS.find((workflow) => workflow.id === DEFAULT_WORKFLOW_ID),
    sessionStates: {},
    effortOverrides: {},
    workflowStore,
    log: undefined,
    persistSession: undefined,
  }

  function log(level, ...args) {
    try {
      const logger = ctx.logger
      if (logger && typeof logger[level] === 'function') logger[level]('chllm-sota:', ...args)
      else console.warn('chllm-sota:', ...args)
    } catch {}
  }
  state.log = log

  // Workflow choice and per-Session phases are plugin-owned state. They live
  // outside the Session log because they are not conversation content.
  if (workflowStore) {
    try {
      const stored = await workflowStore.load()
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        const registry = createWorkflowRegistry(stored.customWorkflows, { definitions })
        state.customWorkflows = registry.customWorkflows
        state.workflows = registry.workflows
        const storedActive = nonEmptyString(stored.activeWorkflowId)
        if (storedActive && state.workflows.has(storedActive)) state.activeWorkflowId = storedActive
        state.sessionStates = normalizeWorkflowSessions(stored.sessions, definitions)
        state.effortOverrides = normalizeEffortOverrides(stored.effortOverrides, baseEfforts)
        applyEffortOverrides(definitions, state.effortOverrides, baseEfforts)
        if (stored.version !== undefined && stored.version !== WORKFLOW_STORE_VERSION) {
          log('warn', `workflow state version ${String(stored.version)} read as version ${WORKFLOW_STORE_VERSION}.`)
        }
      }
    } catch (error) {
      log('warn', 'workflow state load failed; continuing with defaults:', readableError(error))
    }
  }
  state.activeWorkflow = state.workflows.get(state.activeWorkflowId)
    || state.workflows.get(DEFAULT_WORKFLOW_ID)
  state.activeWorkflowId = state.activeWorkflow.id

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

  const installCliTools = typeof options.installCliTools === 'function'
    ? options.installCliTools
    : installManagedCliTools
  const cliInstallRoot = nonEmptyString(options.cliInstallRoot) || defaultManagedCliHome()
  const cliInstallJobs = new Map()
  let activeCliInstallJob = null

  function applyCliInstallEvent(job, event) {
    if (!event || typeof event !== 'object') return
    const step = job.steps.find((item) => item.id === event.tool)
    if (!step) return
    if (event.type === 'tool-start') {
      step.status = 'running'
      step.message = event.message || '正在安装…'
      job.message = step.message
    } else if (event.type === 'tool-retry') {
      step.status = 'running'
      step.message = event.message || '正在重试…'
      job.message = step.message
    } else if (event.type === 'tool-progress') {
      step.status = 'running'
      if (event.message) step.message = event.message
      if (event.line) step.logTail = `${step.logTail || ''}${event.line}\n`.slice(-6000)
      if (step.message) job.message = step.message
    } else if (event.type === 'tool-complete') {
      step.status = 'completed'
      step.message = event.message || '已安装'
      step.path = event.path || null
      step.error = null
      if (event.logTail) step.logTail = String(event.logTail).slice(-6000)
      job.message = step.message
    } else if (event.type === 'tool-failed') {
      step.status = 'failed'
      step.message = event.message || '安装失败'
      step.error = event.error || step.message
      if (event.logTail) step.logTail = String(event.logTail).slice(-8000)
      job.message = step.message
    }
  }

  function startCliInstallJob(tools) {
    const job = {
      id: `cli-install-${randomUUID()}`,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      message: '准备安装 CLI…',
      error: null,
      steps: tools.map((tool) => ({
        id: tool,
        name: CLI_GUIDES[tool] ? CLI_GUIDES[tool].name : tool,
        status: 'pending',
        message: '等待安装',
        path: null,
        error: null,
        logTail: '',
      })),
    }
    cliInstallJobs.set(job.id, job)
    activeCliInstallJob = job
    for (const [id, old] of cliInstallJobs) {
      if (cliInstallJobs.size <= 8) break
      if (old.status !== 'running') cliInstallJobs.delete(id)
    }
    void (async () => {
      try {
        const result = await installCliTools({
          tools,
          root: cliInstallRoot,
          env: options.cliEnv || process.env,
          platform: process.platform,
          onEvent: (event) => applyCliInstallEvent(job, event),
        })
        if (result && result.ok) {
          job.status = 'completed'
          job.message = 'CLI 已配齐，正在重新检测…'
        } else {
          job.status = 'failed'
          const firstError = tools.map((tool) => result && result.results && result.results[tool] && result.results[tool].error).find(Boolean)
          job.error = (result && result.error) || firstError || '部分 CLI 安装失败，请查看日志后重试。'
          job.message = 'CLI 安装未完成'
        }
      } catch (error) {
        job.status = 'failed'
        job.error = readableError(error)
        job.message = 'CLI 安装失败'
      } finally {
        try { await state.refresh() } catch {}
        job.finishedAt = new Date().toISOString()
        if (activeCliInstallJob === job) activeCliInstallJob = null
      }
    })()
    return job
  }

  let persistChain = Promise.resolve()
  function storedWorkflowState() {
    return JSON.parse(JSON.stringify({
      version: WORKFLOW_STORE_VERSION,
      activeWorkflowId: state.activeWorkflowId,
      customWorkflows: state.customWorkflows,
      sessions: state.sessionStates,
      effortOverrides: state.effortOverrides,
    }))
  }
  function queuePersist() {
    if (!workflowStore) return Promise.resolve()
    const snapshot = storedWorkflowState()
    const next = persistChain.then(() => workflowStore.save(snapshot))
    persistChain = next.catch(() => {})
    return next
  }
  state.persistSession = async function persistSession(entry) {
    const baseline = normalizeSessionRoute(entry.baseline)
    state.sessionStates[entry.sessionId] = {
      workflow: entry.workflow,
      phase: entry.phase,
      requirementsOutcome: entry.requirementsOutcome,
      hasUserInput: entry.hasUserInput === true,
      ...(entry.collaboration === false ? { collaboration: false } : {}),
      ...(baseline ? { baseline } : {}),
      ...(entry.requirementsSummary !== undefined ? { requirementsSummary: entry.requirementsSummary } : {}),
      ...runMarkersOf(entry),
      updatedAt: new Date().toISOString(),
    }
    await queuePersist()
  }

  function workflowList() {
    return [...BUILTIN_WORKFLOWS, ...state.customWorkflows]
  }
  function rebuildWorkflowIndex(customs = state.customWorkflows) {
    state.workflows = new Map([...BUILTIN_WORKFLOWS, ...customs].map((workflow) => [workflow.id, workflow]))
  }
  function syncActiveWorkflow() {
    state.activeWorkflow = state.workflows.get(state.activeWorkflowId)
      || state.workflows.get(DEFAULT_WORKFLOW_ID)
    state.activeWorkflowId = state.activeWorkflow.id
  }
  function freshCustomId() {
    let id
    do {
      id = `custom-${randomUUID().slice(0, 8)}`
    } while (state.workflows.has(id))
    return id
  }

  function effortCatalogPayload() {
    return {
      hasOverrides: Object.keys(state.effortOverrides).length > 0,
      roles: Object.keys(DEFAULT_ROLES).map((roleId) => ({
        id: roleId,
        current: definitions[roleId]?.reasoningEffort || null,
        default: baseEfforts[roleId] || null,
        options: [...(EFFORT_OPTIONS[roleId] || [])],
        overridden: Object.prototype.hasOwnProperty.call(state.effortOverrides, roleId),
      })),
    }
  }

  function workflowCatalogPayload() {
    const workflows = workflowList().map((workflow) => ({
      ...workflow,
      readiness: workflowReadiness(workflow, state.roles),
    }))
    return {
      ok: true,
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      updatedAt: new Date().toISOString(),
      defaultWorkflowId: DEFAULT_WORKFLOW_ID,
      activeWorkflowId: state.activeWorkflowId,
      workflows,
      agents: buildWorkflowAgentCatalog(state.roles),
      efforts: effortCatalogPayload(),
      slots: buildWorkflowSlotCatalog(),
      cli: state.cli,
      integrations: inspectIntegrations(ctx.tools),
    }
  }

  function workflowPickerCatalog() {
    return workflowList().map((workflow) => ({
      id: workflow.id,
      name: workflow.name,
      nameEn: workflow.nameEn,
      tagline: workflow.tagline,
      taglineEn: workflow.taglineEn,
      builtin: workflow.builtin,
      readiness: workflowReadiness(workflow, state.roles),
    }))
  }

  function workflowFailure(statusCode, error, message) {
    return { statusCode, payload: { ok: false, plugin: PLUGIN_NAME, error, message } }
  }

  /**
   * A workflow is usable when its manager is ready; a CLI manager additionally
   * needs a ready DSH-native execution host for the root Session.
   */
  function workflowLeadReadiness(workflow) {
    const managerRole = workflow ? state.roles[workflow.manager] : null
    if (!workflow || !managerRole || !managerRole.available) {
      return { ready: false, kind: workflow ? 'manager' : 'missing', managerRole }
    }
    if (managerRole.transport === 'cli') {
      const driverId = workflowDriverAgentId(workflow, state.roles)
      const driverRole = driverId ? state.roles[driverId] || null : null
      if (!driverRole || !driverRole.available || driverRole.transport !== 'dsh') {
        return { ready: false, kind: 'driver', managerRole, driverId, detail: driverRole?.reason }
      }
    }
    return { ready: true, managerRole }
  }

  /**
   * Start a fresh activity scope for a workflow run and remember the newest
   * existing record so old build/review records cannot leak into stage
   * inference after a reset or a switch.
   */
  function currentRunMarker(sessionId) {
    let latestId = null
    try {
      const records = state.activity && typeof state.activity.list === 'function'
        ? state.activity.list({ sessionId, limit: 1 })
        : []
      if (records[0] && typeof records[0].id === 'string') latestId = records[0].id
    } catch {}
    return {
      runStartedAt: new Date().toISOString(),
      ...(latestId ? { runAfterRecordId: latestId } : {}),
    }
  }

  function liveAgentForSession(sessionId) {
    try {
      const list = ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : []
      return list.find((agent) => isOrdinaryRootAgent(agent) && sessionIdOf(agent) === sessionId) || null
    } catch {
      return null
    }
  }

  /**
   * Resolve the model that should be restored when collaboration is turned
   * off. A selection the user made manually after the plugin took ownership
   * is always newer than the persisted baseline; otherwise keep the stored
   * baseline (important across host reloads).
   */
  function effectiveSessionBaseline(agent, entry, saved) {
    const stored = normalizeSessionRoute((entry && entry.baseline) || (saved && saved.baseline))
    if (!agent || !agent.model || typeof agent.model.current !== 'function') return stored
    let current
    try {
      current = agent.model.current()
    } catch {
      return stored
    }
    if (!current) return stored
    if (entry && sameRoute(current, entry.route)) return stored
    return normalizeSessionRoute(current) || stored
  }

  async function handleWorkflowAction(body) {
    const action = nonEmptyString(body && body.action)
    if (![
      'apply', 'save', 'delete', 'reset', 'preview',
      'set-effort', 'reset-effort', 'set-collaboration', 'select-workflow',
    ].includes(action)) {
      return workflowFailure(400, 'unknown-action', '未知的工作流操作。')
    }
    if (action !== 'preview') {
      try { await state.refresh() } catch (error) { log('warn', 'workflow catalog refresh failed:', readableError(error)) }
    }

    if (action === 'set-collaboration') {
      const sessionId = nonEmptyString(body && body.sessionId)
      if (!sessionId) return workflowFailure(400, 'missing-session-id', '缺少 sessionId，无法切换协作。')
      if (typeof body.enabled !== 'boolean') {
        return workflowFailure(400, 'invalid-enabled', 'enabled 必须是 true 或 false。')
      }
      const enabled = body.enabled
      const liveAgent = liveAgentForSession(sessionId)
      const liveEntry = liveAgent ? managed.get(liveAgent.id) || null : null
      const saved = state.sessionStates[sessionId] || null
      const workflow = (liveEntry && liveEntry.workflow) || (saved && saved.workflow) || state.activeWorkflow
      const hasUserInput = liveEntry ? liveEntry.hasUserInput === true : Boolean(saved && saved.hasUserInput)
      const baseline = effectiveSessionBaseline(liveAgent, liveEntry, saved)
      const previousSessions = { ...state.sessionStates }

      if (!enabled) {
        const initial = initialWorkflowPhase(workflow, { hasUserInput })
        const next = {
          workflow,
          phase: liveEntry ? liveEntry.phase : (saved ? saved.phase : initial.phase),
          requirementsOutcome: liveEntry ? liveEntry.requirementsOutcome : (saved ? saved.requirementsOutcome : initial.requirementsOutcome),
          hasUserInput,
          collaboration: false,
          ...(baseline ? { baseline } : {}),
          ...runMarkersOf(liveEntry || saved),
          updatedAt: new Date().toISOString(),
          ...((liveEntry && liveEntry.requirementsSummary !== undefined)
            ? { requirementsSummary: liveEntry.requirementsSummary }
            : (saved && saved.requirementsSummary !== undefined ? { requirementsSummary: saved.requirementsSummary } : {})),
        }
        state.sessionStates[sessionId] = next
        try {
          await queuePersist()
        } catch (error) {
          state.sessionStates = previousSessions
          return workflowFailure(500, 'collaboration-save-failed', `保存协作开关失败：${readableError(error)}`)
        }
        if (liveEntry && liveAgent) disposeManagedAgent(liveAgent, true)
        return {
          statusCode: 200,
          payload: {
            ...workflowCatalogPayload(),
            action,
            sessionId,
            collaborationEnabled: false,
            attached: false,
            session: sessionStatusPayload(sessionId),
          },
        }
      }

      // Enabling collaboration attaches or resumes the Session workflow. Its
      // manager must be ready; requirements handoff availability is handled by
      // the normal ensureWorkflowSession fallback. A CLI manager also needs
      // its DSH-native execution host.
      const lead = workflowLeadReadiness(workflow)
      if (!lead.ready) {
        return workflowFailure(409, 'workflow-not-ready', !workflow
          ? '当前没有可用的工作流，暂时无法开启协作。'
          : lead.kind === 'driver'
            ? `当前工作流「${workflow.name}」的执行主持尚未就绪，暂时无法开启协作。`
            : `当前工作流「${workflow.name}」的总指挥尚未就绪，暂时无法开启协作。`)
      }
      const initial = initialWorkflowPhase(workflow, { hasUserInput })
      const next = saved
        ? {
            workflow: saved.workflow,
            phase: saved.phase,
            requirementsOutcome: saved.requirementsOutcome,
            hasUserInput: hasUserInput || saved.hasUserInput === true,
            ...(baseline ? { baseline } : {}),
            ...(saved.requirementsSummary !== undefined ? { requirementsSummary: saved.requirementsSummary } : {}),
            ...runMarkersOf(saved),
            updatedAt: new Date().toISOString(),
          }
        : {
            workflow,
            phase: initial.phase,
            requirementsOutcome: initial.requirementsOutcome,
            hasUserInput,
            ...(baseline ? { baseline } : {}),
            ...currentRunMarker(sessionId),
            updatedAt: new Date().toISOString(),
          }
      state.sessionStates[sessionId] = next
      let attached = Boolean(liveEntry)
      if (liveAgent && !liveEntry) attached = ensureWorkflowSession(liveAgent)
      if (liveAgent && !attached) {
        state.sessionStates = previousSessions
        try { await queuePersist() } catch {}
        return workflowFailure(409, 'workflow-attach-failed', '无法把工作流接入当前会话，请刷新后重试。')
      }
      try {
        await queuePersist()
      } catch (error) {
        state.sessionStates = previousSessions
        // ensureWorkflowSession() may already have installed the prompt/tools
        // and selected the workflow route before this save failed. Undo that
        // in-memory attachment too, otherwise the next poll would report an
        // enabled Session even though the API returned an error.
        if (liveAgent && !liveEntry && attached) {
          try { disposeManagedAgent(liveAgent, true) } catch {}
        }
        try { await queuePersist() } catch {}
        return workflowFailure(500, 'collaboration-save-failed', `保存协作开关失败：${readableError(error)}`)
      }
      return {
        statusCode: 200,
        payload: {
          ...workflowCatalogPayload(),
          action,
          sessionId,
          collaborationEnabled: true,
          attached: Boolean(liveAgent ? managed.has(liveAgent.id) : false),
          session: sessionStatusPayload(sessionId),
        },
      }
    }

    if (action === 'select-workflow') {
      const sessionId = nonEmptyString(body && body.sessionId)
      if (!sessionId) return workflowFailure(400, 'missing-session-id', '缺少 sessionId，无法选择工作流。')
      const workflowId = nonEmptyString(body && body.workflowId)
      if (!workflowId) return workflowFailure(400, 'missing-workflow-id', '缺少 workflowId。')
      const workflow = state.workflows.get(workflowId)
      if (!workflow) return workflowFailure(404, 'workflow-not-found', `找不到工作流：${workflowId}。`)
      const lead = workflowLeadReadiness(workflow)
      if (!lead.ready) {
        return workflowFailure(409, 'workflow-not-ready', lead.kind === 'driver'
          ? `工作流「${workflow.name}」的执行主持尚未就绪，无法选择。`
          : `工作流「${workflow.name}」的总指挥尚未就绪，无法选择。`)
      }

      const liveAgent = liveAgentForSession(sessionId)
      const liveEntry = liveAgent ? managed.get(liveAgent.id) || null : null
      const saved = state.sessionStates[sessionId] || null
      const hasUserInput = liveEntry ? liveEntry.hasUserInput === true : Boolean(saved && saved.hasUserInput)
      const currentlyEnabled = liveEntry ? true : (saved ? saved.collaboration !== false : true)
      const currentWorkflow = liveEntry ? liveEntry.workflow : (saved ? saved.workflow : null)
      // Compare the plan structure, not just the id: a revised built-in (for
      // example the new standard collaboration with DeepSeek review) or an
      // edited custom workflow must replace an outdated Session snapshot.
      const sameWorkflow = sameWorkflowPlan(currentWorkflow, workflow)
      const baseline = effectiveSessionBaseline(liveAgent, liveEntry, saved)
      const previous = {
        activeWorkflowId: state.activeWorkflowId,
        activeWorkflow: state.activeWorkflow,
        sessionStates: { ...state.sessionStates },
      }
      state.activeWorkflowId = workflow.id
      state.activeWorkflow = workflow
      let resetSession = false
      try {
        if (!sameWorkflow || !saved) {
          // A different workflow starts a fresh collaboration plan for this
          // Session: blank Sessions begin with requirements, while Sessions
          // that already have user history continue under the new lead
          // without asking for another requirements handoff.
          const initial = initialWorkflowPhase(workflow, { hasUserInput })
          state.sessionStates[sessionId] = {
            workflow,
            phase: initial.phase,
            requirementsOutcome: initial.requirementsOutcome,
            hasUserInput,
            ...(currentlyEnabled ? {} : { collaboration: false }),
            ...(baseline ? { baseline } : {}),
            ...currentRunMarker(sessionId),
            updatedAt: new Date().toISOString(),
          }
          resetSession = true
        } else {
          // Same plan shape: refresh name/description/custom prompt text in
          // place without losing phase, summaries or user history.
          state.sessionStates[sessionId] = { ...saved, workflow, updatedAt: new Date().toISOString() }
          if (liveEntry) liveEntry.workflow = workflow
        }
        if (currentlyEnabled && liveAgent) {
          let attached
          if (liveEntry && !resetSession) {
            attached = true
          } else if (liveEntry) {
            const previousBaseline = baseline
            disposeManagedAgent(liveAgent, false)
            attached = ensureWorkflowSession(
              liveAgent,
              previousBaseline ? { baseline: previousBaseline } : {},
            )
          } else {
            attached = ensureWorkflowSession(liveAgent)
          }
          if (!attached) throw new Error('无法把所选工作流接入当前会话。')
        }
        await queuePersist()
      } catch (error) {
        state.activeWorkflowId = previous.activeWorkflowId
        state.activeWorkflow = previous.activeWorkflow
        state.sessionStates = previous.sessionStates
        if (liveAgent) {
          const currentEntry = managed.get(liveAgent.id)
          if (currentEntry) disposeManagedAgent(liveAgent, false)
          if (currentlyEnabled) {
            try { ensureWorkflowSession(liveAgent) } catch {}
          }
        }
        try { await queuePersist() } catch {}
        return workflowFailure(409, 'workflow-switch-failed', `切换工作流失败：${readableError(error)}`)
      }
      // Other blank Sessions follow the new default. The current Session was
      // handled explicitly above (including its preserved baseline).
      rebindUnstartedSessions(sessionId)
      return {
        statusCode: 200,
        payload: {
          ...workflowCatalogPayload(),
          action,
          sessionId,
          workflowId: workflow.id,
          activeWorkflowId: state.activeWorkflowId,
          session: sessionStatusPayload(sessionId),
        },
      }
    }

    if (action === 'set-effort' || action === 'reset-effort') {
      const previousOverrides = { ...state.effortOverrides }
      const previousEfforts = {}
      for (const id of Object.keys(definitions)) previousEfforts[id] = definitions[id].reasoningEffort
      let nextOverrides = { ...state.effortOverrides }
      let roleId = null
      let effort = null
      if (action === 'set-effort') {
        roleId = nonEmptyString(body && body.roleId)
        if (!roleId || !definitions[roleId] || !Object.prototype.hasOwnProperty.call(DEFAULT_ROLES, roleId)) {
          return workflowFailure(400, 'invalid-role', `未知的模型角色：${roleId || '未指定'}。`)
        }
        const raw = body.effort
        if (raw === null || raw === undefined || raw === '' || raw === 'default') {
          delete nextOverrides[roleId]
        } else {
          const value = nonEmptyString(raw)
          if (!effortAllowed(roleId, value)) {
            return workflowFailure(400, 'invalid-effort', `角色 ${roleId} 不支持思考强度 ${String(raw)}；可选：${(EFFORT_OPTIONS[roleId] || []).join(' / ') || '无'}。`)
          }
          effort = value
          if (value === baseEfforts[roleId]) delete nextOverrides[roleId]
          else nextOverrides[roleId] = value
        }
      } else {
        nextOverrides = {}
      }
      state.effortOverrides = nextOverrides
      applyEffortOverrides(definitions, state.effortOverrides, baseEfforts)
      try {
        await state.refresh()
        await queuePersist()
      } catch (error) {
        state.effortOverrides = previousOverrides
        for (const id of Object.keys(previousEfforts)) {
          if (definitions[id]) definitions[id].reasoningEffort = previousEfforts[id]
        }
        try { await state.refresh() } catch {}
        return workflowFailure(500, 'effort-save-failed', `保存思考强度失败：${readableError(error)}`)
      }
      syncManagedRoutesToEffort()
      return {
        statusCode: 200,
        payload: {
          ...workflowCatalogPayload(),
          action,
          ...(roleId ? { roleId, effort } : {}),
        },
      }
    }

    if (action === 'preview') {
      const raw = body.workflow
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return workflowFailure(400, 'invalid-workflow', '缺少 workflow 对象。')
      }
      const previewId = nonEmptyString(raw.id) || 'preview-draft'
      try {
        const workflow = normalizeWorkflowDefinition(raw, {
          id: previewId,
          builtin: BUILTIN_WORKFLOWS.some((item) => item.id === previewId),
          definitions,
        })
        return {
          statusCode: 200,
          payload: {
            ok: true,
            plugin: PLUGIN_NAME,
            version: PLUGIN_VERSION,
            workflow,
            readiness: workflowReadiness(workflow, state.roles),
            prompts: buildWorkflowPromptPreview(workflow, state.roles),
          },
        }
      } catch (error) {
        return workflowFailure(400, 'invalid-workflow', readableError(error))
      }
    }

    if (action === 'apply') {
      const workflowId = nonEmptyString(body.workflowId)
      const workflow = workflowId ? state.workflows.get(workflowId) : undefined
      if (!workflow) {
        return workflowFailure(404, 'workflow-not-found', `找不到工作流：${workflowId || '未指定'}。`)
      }
      const lead = workflowLeadReadiness(workflow)
      if (!lead.ready) {
        return workflowFailure(409, 'workflow-not-ready', lead.kind === 'driver'
          ? `当前工作流「${workflow.name}」的执行主持尚未就绪，无法应用。`
          : `当前工作流「${workflow.name}」的总指挥尚未就绪，无法应用。`)
      }
      const previous = {
        activeWorkflowId: state.activeWorkflowId,
        activeWorkflow: state.activeWorkflow,
      }
      state.activeWorkflowId = workflow.id
      state.activeWorkflow = workflow
      try {
        await queuePersist()
      } catch (error) {
        state.activeWorkflowId = previous.activeWorkflowId
        state.activeWorkflow = previous.activeWorkflow
        return workflowFailure(500, 'workflow-save-failed', `保存工作流选择失败：${readableError(error)}`)
      }
      // An explicit apply always re-binds blank Sessions to the applied
      // workflow, even when it was already the default; this also refreshes
      // blank snapshots left from an older preset revision.
      rebindUnstartedSessions()
      return { statusCode: 200, payload: { ...workflowCatalogPayload(), action: 'apply' } }
    }

    if (action === 'save') {
      const raw = body.workflow
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return workflowFailure(400, 'invalid-workflow', '缺少 workflow 对象。')
      }
      const requestedId = nonEmptyString(raw.id)
      if (requestedId && BUILTIN_WORKFLOWS.some((workflow) => workflow.id === requestedId)) {
        return workflowFailure(400, 'builtin-read-only', '内置工作流不可覆盖；请复制为自定义工作流后再编辑。')
      }
      const existing = requestedId
        ? state.customWorkflows.find((workflow) => workflow.id === requestedId)
        : undefined
      let targetId
      if (existing) {
        targetId = existing.id
      } else if (requestedId) {
        if (!requestedId.startsWith('custom-')) {
          return workflowFailure(400, 'invalid-workflow-id', '自定义工作流 id 必须以 custom- 开头。')
        }
        targetId = requestedId
      } else {
        targetId = freshCustomId()
      }
      if (!existing && state.customWorkflows.length >= 50) {
        return workflowFailure(400, 'workflow-limit', '最多只能保存 50 个自定义工作流。')
      }
      const now = new Date().toISOString()
      let normalized
      try {
        normalized = normalizeWorkflowDefinition(raw, {
          id: targetId,
          builtin: false,
          definitions,
          createdAt: existing ? existing.createdAt : now,
          updatedAt: now,
        })
      } catch (error) {
        return workflowFailure(400, 'invalid-workflow', readableError(error))
      }
      const willActivate = body.activate === true || state.activeWorkflowId === targetId
      // Explicit "save & apply" must have a usable lead. Saving an already
      // active custom workflow without activate:true is allowed (for example
      // to fix its notes while a CLI is temporarily unavailable); it updates
      // the definition in place without detaching blank Sessions below.
      if (body.activate === true) {
        const lead = workflowLeadReadiness(normalized)
        if (!lead.ready) {
          return workflowFailure(409, 'workflow-not-ready', lead.kind === 'driver'
            ? `工作流「${normalized.name}」的执行主持尚未就绪，无法激活。`
            : `工作流「${normalized.name}」的总指挥尚未就绪，无法激活。`)
        }
      }
      const nextCustoms = existing
        ? state.customWorkflows.map((workflow) => (workflow.id === targetId ? normalized : workflow))
        : [...state.customWorkflows, normalized]
      const previous = {
        customWorkflows: state.customWorkflows,
        workflows: state.workflows,
        activeWorkflowId: state.activeWorkflowId,
        activeWorkflow: state.activeWorkflow,
      }
      state.customWorkflows = nextCustoms
      rebuildWorkflowIndex(nextCustoms)
      if (willActivate) state.activeWorkflowId = targetId
      syncActiveWorkflow()
      try {
        await queuePersist()
      } catch (error) {
        state.customWorkflows = previous.customWorkflows
        state.workflows = previous.workflows
        state.activeWorkflowId = previous.activeWorkflowId
        state.activeWorkflow = previous.activeWorkflow
        return workflowFailure(500, 'workflow-save-failed', `保存工作流失败：${readableError(error)}`)
      }
      if (state.activeWorkflow !== previous.activeWorkflow
        && workflowLeadReadiness(state.activeWorkflow).ready) {
        rebindUnstartedSessions()
      }
      return {
        statusCode: 200,
        payload: { ...workflowCatalogPayload(), action: 'save', savedWorkflowId: targetId },
      }
    }

    if (action === 'delete') {
      const workflowId = nonEmptyString(body.workflowId)
      if (workflowId && BUILTIN_WORKFLOWS.some((workflow) => workflow.id === workflowId)) {
        return workflowFailure(400, 'builtin-read-only', '内置工作流不可删除。')
      }
      const existing = workflowId
        ? state.customWorkflows.find((workflow) => workflow.id === workflowId)
        : undefined
      if (!existing) {
        return workflowFailure(404, 'workflow-not-found', `找不到自定义工作流：${workflowId || '未指定'}。`)
      }
      const previous = {
        customWorkflows: state.customWorkflows,
        workflows: state.workflows,
        activeWorkflowId: state.activeWorkflowId,
        activeWorkflow: state.activeWorkflow,
      }
      const nextCustoms = state.customWorkflows.filter((workflow) => workflow.id !== existing.id)
      state.customWorkflows = nextCustoms
      rebuildWorkflowIndex(nextCustoms)
      if (state.activeWorkflowId === existing.id) state.activeWorkflowId = DEFAULT_WORKFLOW_ID
      syncActiveWorkflow()
      try {
        await queuePersist()
      } catch (error) {
        state.customWorkflows = previous.customWorkflows
        state.workflows = previous.workflows
        state.activeWorkflowId = previous.activeWorkflowId
        state.activeWorkflow = previous.activeWorkflow
        return workflowFailure(500, 'workflow-save-failed', `删除工作流失败：${readableError(error)}`)
      }
      if (state.activeWorkflow !== previous.activeWorkflow
        && workflowLeadReadiness(state.activeWorkflow).ready) {
        rebindUnstartedSessions()
      }
      return {
        statusCode: 200,
        payload: { ...workflowCatalogPayload(), action: 'delete', deletedWorkflowId: existing.id },
      }
    }

    if (action === 'reset') {
      const previous = {
        customWorkflows: state.customWorkflows,
        workflows: state.workflows,
        activeWorkflowId: state.activeWorkflowId,
        activeWorkflow: state.activeWorkflow,
      }
      state.customWorkflows = []
      rebuildWorkflowIndex([])
      state.activeWorkflowId = DEFAULT_WORKFLOW_ID
      syncActiveWorkflow()
      try {
        await queuePersist()
      } catch (error) {
        state.customWorkflows = previous.customWorkflows
        state.workflows = previous.workflows
        state.activeWorkflowId = previous.activeWorkflowId
        state.activeWorkflow = previous.activeWorkflow
        return workflowFailure(500, 'workflow-save-failed', `重置工作流失败：${readableError(error)}`)
      }
      // Reset explicitly returns to Standard; re-bind blank Sessions when the
      // default lead is usable (otherwise leave them intact until it is fixed).
      if (workflowLeadReadiness(state.activeWorkflow).ready) rebindUnstartedSessions()
      return { statusCode: 200, payload: { ...workflowCatalogPayload(), action: 'reset' } }
    }

    return workflowFailure(400, 'unknown-action', '未知的工作流操作。')
  }

  const managed = new Map()

  /**
   * Apply a newly selected reasoning effort to already-attached root Sessions
   * on their next step. Only selections still owned by the plugin are changed;
   * a model the user picked manually is left alone.
   */
  function syncManagedRoutesToEffort() {
    if (!managed.size) return
    let agents = []
    try {
      agents = ctx.agents && typeof ctx.agents.list === 'function' ? ctx.agents.list() : []
    } catch {
      agents = []
    }
    const byId = new Map()
    for (const agent of agents) {
      if (agent && agent.id) byId.set(agent.id, agent)
    }
    for (const entry of managed.values()) {
      const agent = byId.get(entry.agentId)
      if (!agent || !agent.model || typeof agent.model.select !== 'function') continue
      const requirementsId = entry.phase === 'requirements'
        ? workflowRequirementsAgentId(entry.workflow)
        : null
      const role = requirementsId
        ? state.roles[requirementsId] || null
        : workflowManagerRouteRole(entry.workflow, state.roles)
      if (!role || !role.available || role.transport !== 'dsh') continue
      const next = routeSelection(role)
      let current
      try {
        current = agent.model.current()
      } catch {
        continue
      }
      if (sameRoute(current, next)) {
        entry.route = next
        continue
      }
      if (!sameRoute(current, entry.route)) continue
      try {
        agent.model.select(next)
        entry.route = next
      } catch (error) {
        log('warn', 'could not apply new reasoning effort:', readableError(error))
      }
    }
  }

  function sessionIdOf(agent) {
    return (agent.session && agent.session.header && agent.session.header.id) || agent.id
  }

  const activity = options.activity || new ActivityLog({
    path: Object.prototype.hasOwnProperty.call(options, 'activityPath')
      ? options.activityPath
      : defaultActivityPath(),
    onWriteError: (error) => log('warn', 'activity log write failed:', readableError(error)),
  })
  state.activity = activity
  // A previous host crash can leave a CLI worker running. Sweep only workers
  // whose recorded PID, command line and creation time still match; this is a
  // no-op when there is no such interrupted record (the normal case).
  if ((options.cliPlatform || process.platform) === 'win32') {
    void cleanupStaleCliWorkers(activity, { platform: options.cliPlatform || process.platform })
      .then((reaped) => {
        if (reaped.length) log('warn', `reaped stale CLI worker(s) from an interrupted run: ${reaped.join(', ')}`)
      })
      .catch((error) => log('warn', 'stale CLI worker cleanup failed:', readableError(error)))
  }
  const activeAttempts = new Map()
  const workerDelegations = new Map()
  const activeCliRuns = new Set()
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

  function initialWorkflowPhase(workflow, { hasUserInput = false } = {}) {
    if (!workflow) return { phase: 'manager', requirementsOutcome: 'none' }
    const requirementsId = workflowRequirementsAgentId(workflow)
    if (!workflow.requirements || !requirementsId) return { phase: 'manager', requirementsOutcome: 'none' }
    if (hasUserInput) return { phase: 'manager', requirementsOutcome: 'completed' }
    const requirementsRole = state.roles[requirementsId]
    return requirementsRole && requirementsRole.available
      ? { phase: 'requirements', requirementsOutcome: 'pending' }
      : { phase: 'manager', requirementsOutcome: 'unavailable' }
  }

  /**
   * Attach the active workflow to an ordinary root Session. A workflow with a
   * requirements phase initially routes the Session to that agent and exposes
   * only the handoff tool; confirming requirements switches the same Session
   * to the manager route and the manager prompt/tool set. When a CLI Agent is
   * the manager, the root Session is driven by a DSH-native execution host and
   * the CLI manager is delegated to as role="manager".
   */
  function ensureWorkflowSession(agent, options = {}) {
    if (state.disposed || !isOrdinaryRootAgent(agent)) return false
    if (managed.has(agent.id)) return true

    const sessionId = sessionIdOf(agent)
    const saved = state.sessionStates[sessionId]
    // An opted-out Session is intentionally left alone even while the bundle
    // remains enabled. Only an explicit enable action may attach it again.
    if (saved && saved.collaboration === false) return false
    const workflow = saved ? saved.workflow : state.activeWorkflow
    if (!workflow) return false
    const requirementsId = workflowRequirementsAgentId(workflow)
    const requirementsRole = requirementsId ? state.roles[requirementsId] : null
    const managerRole = state.roles[workflow.manager]
    if (!managerRole || !managerRole.available) return false

    let phase
    let requirementsOutcome
    let requirementsSummary
    let hasUserInput = false
    if (saved) {
      phase = saved.phase === 'requirements' ? 'requirements' : 'manager'
      requirementsOutcome = saved.requirementsOutcome
      requirementsSummary = saved.requirementsSummary
      hasUserInput = saved.hasUserInput === true
    } else {
      const initial = initialWorkflowPhase(workflow)
      phase = initial.phase
      requirementsOutcome = initial.requirementsOutcome
    }
    if (phase === 'requirements' && (!requirementsRole || !requirementsRole.available)) {
      phase = 'manager'
      requirementsOutcome = workflow.requirements ? 'unavailable' : 'none'
    }
    if (!workflow.requirements || !requirementsId) {
      phase = 'manager'
      requirementsOutcome = 'none'
    }
    if (phase === 'requirements') requirementsOutcome = 'pending'
    if (phase === 'manager' && workflow.requirements && !requirementsOutcome) requirementsOutcome = 'completed'
    if (phase === 'manager' && requirementsOutcome === 'pending') requirementsOutcome = 'completed'
    if (!requirementsOutcome) requirementsOutcome = 'none'

    const managerRouteRole = workflowManagerRouteRole(workflow, state.roles)
    const targetRole = phase === 'requirements' ? requirementsRole : managerRouteRole
    if (!targetRole || !targetRole.available || targetRole.transport !== 'dsh') return false
    const target = routeSelection(targetRole)
    const ownedSelections = []
    if (managerRouteRole && managerRouteRole.available) ownedSelections.push(routeSelection(managerRouteRole))
    if (requirementsRole && requirementsRole.available) ownedSelections.push(routeSelection(requirementsRole))
    const defaultModel = ctx.get ? ctx.get('agentDefaultModel') : ctx.agentDefaultModel
    const current = agent.model.current()
    const fallback = defaultModel && defaultModel.currentSelection ? defaultModel.currentSelection() : undefined
    // The manager route and the requirements route are both plugin-owned.
    // Anything else was chosen by the user and becomes the restoration target.
    const currentOwned = current && ownedSelections.some((selection) => sameRoute(current, selection))
    // Prefer the persisted user baseline so turning collaboration off after a
    // host reload still restores the model the user originally chose.
    const savedBaseline = saved ? normalizeSessionRoute(saved.baseline) : null
    const baseline = options && Object.prototype.hasOwnProperty.call(options, 'baseline')
      ? options.baseline
      : current && !currentOwned
        ? current
        : savedBaseline || (fallback || current)

    const entry = {
      agentId: agent.id,
      sessionId,
      workflow,
      phase,
      requirementsOutcome,
      requirementsSummary: typeof requirementsSummary === 'string' ? requirementsSummary : undefined,
      hasUserInput,
      ...(saved ? runMarkersOf(saved) : currentRunMarker(sessionId)),
      baseline,
      route: target,
      disposers: [],
      confirmToolDisposer: null,
    }

    try {
      entry.disposers.push(agent.ctx.systemPrompt.section({
        name: PROMPT_SECTION,
        order: PROMPT_ORDER,
        interpolate: false,
        text: () => entry.phase === 'requirements'
          ? buildRequirementsPrompt(entry.workflow, state.roles)
          : buildManagerPrompt(entry.workflow, state.roles, {
              requirementsOutcome: entry.requirementsOutcome,
              requirementsSummary: entry.requirementsSummary,
            }),
      }))
      if (Object.keys(workflowDelegateRoles(workflow, state.roles)).length > 0) {
        entry.disposers.push(agent.ctx.tools.register(makeDelegateTool(ctx, entry, state)))
      }
      if (phase === 'requirements') {
        const disposeConfirm = once(agent.ctx.tools.register(makeRequirementsTool(ctx, entry, state)))
        entry.confirmToolDisposer = disposeConfirm
        entry.disposers.push(disposeConfirm)
      }
      agent.model.select(target)
      managed.set(agent.id, entry)
      void state.persistSession(entry).catch((error) => {
        log('warn', 'could not persist workflow session state:', readableError(error))
      })
      return true
    } catch (error) {
      for (let index = entry.disposers.length - 1; index >= 0; index -= 1) {
        try { entry.disposers[index]() } catch {}
      }
      log('warn', 'could not attach workflow to session:', readableError(error))
      return false
    }
  }

  // A blank Session can be created before the user picks a workflow. Rebind
  // those not-yet-started Sessions when the active workflow changes so a
  // subsequent "apply and start" reuses the right workflow.
  function rebindUnstartedSessions(skipSessionId = null) {
    if (state.disposed) return
    const list = typeof ctx.agents.list === 'function' ? ctx.agents.list() : []
    const byId = new Map(list.map((agent) => [agent.id, agent]))
    for (const [agentId, entry] of [...managed.entries()]) {
      if (entry.hasUserInput) continue
      if (skipSessionId && entry.sessionId === skipSessionId) continue
      const agent = byId.get(agentId)
      if (!agent || !isOrdinaryRootAgent(agent)) continue
      const sessionId = entry.sessionId
      disposeManagedAgent(agent, true)
      delete state.sessionStates[sessionId]
      ensureWorkflowSession(agent)
    }
  }

  /**
   * Read-only snapshot for the composer pulse. It exposes workflow/progress
   * metadata only (never prompts, messages or credentials): enough for the
   * "now / next" popover to stay in step with the current Session.
   */
  function sessionStatusPayload(sessionId) {
    const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (!trimmed) return null
    let entry = null
    for (const candidate of managed.values()) {
      if (candidate.sessionId === trimmed) {
        entry = candidate
        break
      }
    }
    const saved = state.sessionStates[trimmed] || null
    const workflow = (entry && entry.workflow) || (saved && saved.workflow) || state.activeWorkflow || null
    const phase = entry ? entry.phase : (saved ? saved.phase : null)
    const requirementsOutcome = entry ? entry.requirementsOutcome : (saved ? saved.requirementsOutcome : null)
    const hasUserInput = entry ? entry.hasUserInput === true : Boolean(saved && saved.hasUserInput)
    const collaborationEnabled = entry ? true : (saved ? saved.collaboration !== false : true)
    const records = workflowRecordsForSession(
      activity.list({ sessionId: trimmed, limit: 500 }),
      entry || saved,
    )
    const stage = inferWorkflowStage(workflow, phase, records)
    const running = records.some((record) => record.status === 'running')
    const stepRunning = stepHasRunningActivity(stage.step, records)
    return {
      ok: true,
      plugin: PLUGIN_NAME,
      version: PLUGIN_VERSION,
      generatedAt: new Date().toISOString(),
      sessionId: trimmed,
      known: Boolean(entry || saved),
      managed: Boolean(entry),
      collaborationEnabled,
      phase: phase || null,
      requirementsOutcome: requirementsOutcome || null,
      hasUserInput,
      workflow,
      activeWorkflowId: state.activeWorkflowId,
      workflows: workflowPickerCatalog(),
      agents: buildWorkflowAgentCatalog(state.roles),
      steps: stage.steps,
      step: stage.step,
      nextStep: stage.nextStep,
      inferred: stage.inferred === true,
      completed: stage.completed === true,
      running,
      stepRunning,
      activity: summarizeSessionActivity(records),
      updatedAt: (saved && saved.updatedAt) || null,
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
        const rootSessionId = isOrdinaryRootAgent(agent) ? sessionIdOf(agent) : null
        const rootSaved = rootSessionId ? state.sessionStates[rootSessionId] : null
        // Ordinary chat while this Session opted out — or while its lead/host
        // was temporarily unavailable and it could not be attached — is still
        // logged for the activity page, but must not advance the stored
        // workflow's stage.
        const ordinaryChat = Boolean(
          rootSessionId && !managed.has(agent.id) && rootSaved && rootSaved.workflow
        )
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
          ...(ordinaryChat ? { workflowRelevant: false } : {}),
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
    ensureWorkflowSession(agent)
  })

  // A user prompt in an already-open ordinary Session is also a new turn for
  // the collaboration mode after the bundle is enabled. The listener runs
  // before the waking step captures its model selection.
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (!isOrdinaryRootAgent(agent) || !isHumanMessage(message)) return
    const existingEntry = managed.get(agent.id)
    if (existingEntry) {
      if (!existingEntry.hasUserInput) {
        existingEntry.hasUserInput = true
        void state.persistSession(existingEntry).catch((error) => {
          log('warn', 'could not persist session input state:', readableError(error))
        })
      }
      return
    }
    const sessionId = sessionIdOf(agent)
    const saved = state.sessionStates[sessionId]
    if (saved && saved.collaboration === false) {
      // Keep the opt-out sticky, but remember that this ordinary conversation
      // has started so a later quick workflow switch continues in manager mode.
      if (!saved.hasUserInput) {
        state.sessionStates[sessionId] = {
          ...saved,
          hasUserInput: true,
          updatedAt: new Date().toISOString(),
        }
        void queuePersist().catch((error) => {
          log('warn', 'could not persist opted-out session input state:', readableError(error))
        })
      }
      return
    }
    if (ensureWorkflowSession(agent)) {
      const entry = managed.get(agent.id)
      if (entry && !entry.hasUserInput) {
        entry.hasUserInput = true
        void state.persistSession(entry).catch((error) => {
          log('warn', 'could not persist session input state:', readableError(error))
        })
      }
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (!managed.has(agent.id)) return
    disposeManagedAgent(agent, false)
  })

  ctx.on('llm/adapters-updated', () => {
    state.refresh().catch((error) => log('warn', 'catalog refresh failed:', readableError(error)))
  })

  // One CLI provider per CLI agent. A workflow can place any agent into any
  // worker slot, so the provider name belongs to the agent, not the slot.
  // Each CLI agent also gets a dedicated planning provider (ledger role
  // `manager`) used when it is chosen as the workflow's lead; this keeps
  // planning separate from that same agent's worker calls.
  for (const [roleId, spec] of Object.entries(definitions)) {
    if (spec.transport !== 'cli') continue
    const shared = {
      ...(typeof options.cliFindCommand === 'function' ? { findCommand: options.cliFindCommand } : {}),
      ...(typeof options.cliSpawnCommand === 'function' ? { spawnCommand: options.cliSpawnCommand } : {}),
      ...(options.cliEnv ? { env: options.cliEnv } : {}),
      ...(options.cliPlatform ? { platform: options.cliPlatform } : {}),
      ledger: activity,
      onRun: (run) => {
        activeCliRuns.add(run)
        run.result.finally(() => activeCliRuns.delete(run)).catch(() => {})
      },
    }
    const provider = createCliSubagentProvider({ roleId, spec, ...shared })
    ctx.effect(
      () => ctx.subagents.registerProvider(provider),
      `chllm-sota: ${roleId} CLI subagent provider`,
    )
    const planningProvider = createCliSubagentProvider({
      roleId: 'manager',
      providerName: cliManagerProviderName(roleId),
      spec: {
        ...spec,
        label: '规划与管理',
        purpose: '主导项目规划：把目标拆成可执行步骤、任务书与验收标准，并指导执行主持和 worker 落地。',
        // definitions[roleId] is mutated when the reasoning-effort panel saves
        // a change; read it live instead of freezing the value at startup.
        get reasoningEffort() { return spec.reasoningEffort },
      },
      ...shared,
    })
    ctx.effect(
      () => ctx.subagents.registerProvider(planningProvider),
      `chllm-sota: ${roleId} CLI planning provider`,
    )
  }

  ctx.effect(() => () => {
    state.disposed = true
    refreshSeq += 1
    for (const run of [...activeCliRuns]) {
      void run.dispose().catch(() => {})
    }
    activeCliRuns.clear()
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

  ctx.inject(['webServer'], (webCtx) => {
    // Read-only status for the plugin page's configuration checks. It contains
    // no credentials and never calls a model.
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
            workflow: state.activeWorkflow
              ? { id: state.activeWorkflow.id, name: state.activeWorkflow.name, builtin: state.activeWorkflow.builtin }
              : null,
          })
        })()
      },
    }), 'chllm-sota: status route')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: WORKFLOWS_PATH,
      handler: (req, res) => {
        if (req.method === 'GET') {
          return (async () => {
            try { await state.refresh() } catch (error) { log('warn', 'workflow catalog refresh failed:', readableError(error)) }
            writeJson(res, 200, workflowCatalogPayload())
          })()
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return undefined
        }
        return (async () => {
          let body
          try {
            body = await readJsonRequestBody(req)
          } catch (error) {
            writeJson(res, 400, {
              ok: false,
              plugin: PLUGIN_NAME,
              error: 'invalid-request',
              message: readableError(error),
            })
            return
          }
          try {
            const result = await handleWorkflowAction(body)
            writeJson(res, result.statusCode, result.payload)
          } catch (error) {
            log('warn', 'workflow action failed:', readableError(error))
            writeJson(res, 500, {
              ok: false,
              plugin: PLUGIN_NAME,
              error: 'workflow-action-failed',
              message: readableError(error),
            })
          }
        })()
      },
    }), 'chllm-sota: workflows route')

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: RECORDS_PATH,
      handler: (req, res) => {
        let url
        try {
          url = new URL(req.url || '/', 'http://dsh.local')
        } catch {
          writeJson(res, 400, { ok: false, error: 'invalid-url' })
          return undefined
        }
        if (req.method === 'DELETE') {
          const id = url.searchParams.get('id')
          if (!id) {
            writeJson(res, 400, { ok: false, error: 'missing-record-id', message: '缺少要删除的记录 id。' })
            return undefined
          }
          try {
            const result = activity.deleteRecord(id)
            if (!result.ok) {
              if (result.reason === 'running') {
                writeJson(res, 409, {
                  ok: false,
                  plugin: PLUGIN_NAME,
                  error: 'record-running',
                  message: '运行中的记录不能删除，请等待该任务结束。',
                })
                return undefined
              }
              writeJson(res, 404, { ok: false, plugin: PLUGIN_NAME, error: 'record-not-found' })
              return undefined
            }
            writeJson(res, 200, {
              ok: true,
              plugin: PLUGIN_NAME,
              version: PLUGIN_VERSION,
              deleted: true,
              id,
              summary: activity.summary(),
              totalRecords: activity.records.size,
            })
          } catch (error) {
            log('warn', 'activity record delete failed:', readableError(error))
            writeJson(res, 500, {
              ok: false,
              plugin: PLUGIN_NAME,
              error: 'record-delete-failed',
              message: readableError(error),
            })
          }
          return undefined
        }
        if (req.method === 'POST') {
          return (async () => {
            let body
            try {
              body = await readJsonRequestBody(req)
            } catch (error) {
              writeJson(res, 400, { ok: false, error: 'invalid-request', message: readableError(error) })
              return
            }
            if (!body || body.action !== 'clear-history') {
              writeJson(res, 400, { ok: false, error: 'unknown-action', message: '未知的记录操作。' })
              return
            }
            try {
              const result = activity.clearHistory()
              writeJson(res, 200, {
                ok: true,
                plugin: PLUGIN_NAME,
                version: PLUGIN_VERSION,
                cleared: result.cleared,
                kept: result.kept,
                summary: activity.summary(),
                totalRecords: activity.records.size,
              })
            } catch (error) {
              log('warn', 'activity history clear failed:', readableError(error))
              writeJson(res, 500, {
                ok: false,
                plugin: PLUGIN_NAME,
                error: 'record-clear-failed',
                message: readableError(error),
              })
            }
          })()
        }
        if (req.method !== 'GET') {
          writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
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
      path: SESSION_STATUS_PATH,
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
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId || !sessionId.trim()) {
          writeJson(res, 400, {
            ok: false,
            plugin: PLUGIN_NAME,
            error: 'missing-session-id',
            message: '缺少 sessionId 查询参数。',
          })
          return undefined
        }
        try {
          writeJson(res, 200, sessionStatusPayload(sessionId))
        } catch (error) {
          log('warn', 'session status failed:', readableError(error))
          writeJson(res, 500, {
            ok: false,
            plugin: PLUGIN_NAME,
            error: 'session-status-failed',
            message: readableError(error),
          })
        }
        return undefined
      },
    }), 'chllm-sota: session status route')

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
            try {
              await state.refresh()
            } catch (error) {
              log('warn', 'initialization model refresh failed:', readableError(error))
            }
            writeJson(res, 200, {
              ok: true,
              plugin: PLUGIN_NAME,
              version: PLUGIN_VERSION,
              updatedAt: new Date().toISOString(),
              environment: { ...environment, cli },
              roles: state.roles,
              guides: CLI_GUIDES,
              diagnostics: {
                platform: process.platform,
                cliSearchDirs: commonCliDirectories({ platform: process.platform, env: process.env }),
              },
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

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: CLI_INSTALL_PATH,
      handler: (req, res) => {
        let url
        try {
          url = new URL(req.url || '/', 'http://dsh.local')
        } catch {
          writeJson(res, 400, { ok: false, error: 'invalid-url' })
          return undefined
        }
        if (req.method === 'GET') {
          const id = url.searchParams.get('id')
          if (!id) {
            writeJson(res, 400, { ok: false, error: 'missing-job-id', message: '缺少 CLI 安装任务 id。' })
            return undefined
          }
          const job = cliInstallJobs.get(id)
          if (!job) {
            writeJson(res, 404, { ok: false, plugin: PLUGIN_NAME, error: 'install-job-not-found' })
            return undefined
          }
          writeJson(res, 200, {
            ok: true,
            plugin: PLUGIN_NAME,
            version: PLUGIN_VERSION,
            job: JSON.parse(JSON.stringify(job)),
          })
          return undefined
        }
        if (req.method !== 'POST') {
          writeJson(res, 405, { ok: false, error: 'method-not-allowed' })
          return undefined
        }
        return (async () => {
          let body
          try {
            body = await readJsonRequestBody(req)
          } catch (error) {
            writeJson(res, 400, { ok: false, error: 'invalid-request', message: readableError(error) })
            return
          }
          if (process.platform !== 'win32') {
            writeJson(res, 400, { ok: false, error: 'unsupported-platform', message: 'CLI 自动安装目前只支持 Windows。' })
            return
          }
          if (activeCliInstallJob) {
            writeJson(res, 409, {
              ok: false,
              plugin: PLUGIN_NAME,
              error: 'install-in-progress',
              message: '已有 CLI 安装任务正在进行。',
              job: JSON.parse(JSON.stringify(activeCliInstallJob)),
            })
            return
          }
          let tools
          if (body && body.tools !== undefined) {
            if (!Array.isArray(body.tools) || !body.tools.length || body.tools.some((tool) => !MANAGED_CLI_TOOLS.includes(tool))) {
              writeJson(res, 400, { ok: false, error: 'invalid-tools', message: 'tools 必须是 kimi / minimax 组成的非空数组。' })
              return
            }
            tools = [...new Set(body.tools)]
          } else {
            let cli = state.cli || {}
            try { cli = await detectCli() } catch {}
            const missing = MANAGED_CLI_TOOLS.filter((tool) => !(cli && cli[tool] && cli[tool].available))
            tools = body && body.force === true ? [...MANAGED_CLI_TOOLS] : missing
            if (!tools.length) {
              writeJson(res, 400, {
                ok: false,
                error: 'cli-already-ready',
                message: 'Kimi Code CLI 与 MiniMax Code CLI 已经可用；如需重装请带 force:true。',
              })
              return
            }
          }
          const job = startCliInstallJob(tools)
          writeJson(res, 202, {
            ok: true,
            plugin: PLUGIN_NAME,
            version: PLUGIN_VERSION,
            job: JSON.parse(JSON.stringify(job)),
          })
        })()
      },
    }), 'chllm-sota: CLI install route')
  })
}
