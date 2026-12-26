import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'

import { ActivityLog, addUsage, normalizeUsage } from '../../frontend/activity.js'
import {
  BUILTIN_WORKFLOWS,
  CLI_INSTALL_PATH,
  DEFAULT_ROLES,
  DEFAULT_WORKFLOW_ID,
  INITIALIZE_PATH,
  RECORDS_PATH,
  SESSION_STATUS_PATH,
  STATUS_PATH,
  WORKFLOWS_PATH,
  apply,
  buildCliInvocation,
  buildCommanderPrompt,
  buildManagerPrompt,
  buildRequirementsPrompt,
  cleanupMinimaxStaleOwnerLeases,
  cleanupStaleCliWorkers,
  cliManagerProviderName,
  cliProviderName,
  createFileWorkflowStore,
  detectCliAgents,
  detectCliAgentsWithReadiness,
  detectLocalEnvironment,
  findExecutable,
  inferWorkflowStage,
  isOrdinaryRootAgent,
  normalizeWorkflowDefinition,
  normalizeRoleDefinitions,
  parseKimiStreamOutput,
  parseMinimaxJsonOutput,
  readKimiUsageByModel,
  resolveRoles,
  runCliAgent,
  snapshotMinimaxOwnerLeases,
  workflowDelegateRoles,
  workflowDriverAgentId,
  workflowReadiness,
  workflowStageKeys,
} from '../../frontend/index.js'

const CATALOG = [
  { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] },
  { id: 'moonshotai-cn', name: 'Moonshot AI CN', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
]

const CLI_READY = {
  kimi: { command: 'kimi', available: true, path: 'C:\\Tools\\kimi.cmd', source: 'path' },
  minimax: { command: 'mcode', available: true, path: 'C:\\Tools\\mcode.exe', source: 'path' },
}

const CLI_MISSING = {
  kimi: { command: 'kimi', available: false, path: null, source: null },
  minimax: { command: 'mcode', available: false, path: null, source: null },
}

function createMemoryWorkflowStore(initial = null) {
  let data = initial ? JSON.parse(JSON.stringify(initial)) : null
  return {
    async load() { return data ? JSON.parse(JSON.stringify(data)) : null },
    async save(next) { data = JSON.parse(JSON.stringify(next)) },
    snapshot() { return data ? JSON.parse(JSON.stringify(data)) : null },
  }
}

function createFakeAgent(id, baseline) {
  let selection = baseline
  const events = []
  const tools = []
  const activeTools = new Set()
  const sections = new Map()
  const agent = {
    id,
    session: { header: { id } },
    model: {
      current: () => selection,
      select: (next) => { events.push(['select', next]); selection = next },
    },
    ctx: {
      systemPrompt: {
        section: (section) => {
          events.push(['section', section])
          sections.set(section.name, section)
          return () => {
            if (sections.get(section.name) === section) sections.delete(section.name)
            events.push(['section-dispose', section.name])
          }
        },
      },
      tools: {
        register: (definition) => {
          tools.push(definition)
          activeTools.add(definition.name)
          events.push(['tool', definition.name])
          return () => {
            activeTools.delete(definition.name)
            events.push(['tool-dispose', definition.name])
          }
        },
      },
    },
    events,
    tools,
    selection: () => selection,
    activeTools: () => [...activeTools],
    promptText: () => {
      const section = sections.get('chllm-sota:commander')
      if (!section) return null
      return typeof section.text === 'function' ? section.text() : section.text
    },
  }
  return agent
}

async function createHost(options = {}) {
  const handlers = new Map()
  const cleanup = []
  const agents = []
  const starts = []
  const activations = []
  const pendingResults = new Map()
  const routes = new Map()
  const providers = new Map()
  const workflowStore = options.workflowStore || createMemoryWorkflowStore()
  const activeCatalog = options.catalog || CATALOG
  const activity = options.activity || new ActivityLog({ path: null })
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {
      listProviders: () => activeCatalog.map(({ id, name }) => ({ id, name })),
      listModels: async (id) => activeCatalog.find((provider) => provider.id === id)?.models ?? [],
    },
    agents: { list: () => agents },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }) },
    get: (name) => (name === 'agentDefaultModel' ? ctx.agentDefaultModel : undefined),
    subagents: {
      registerProvider: (provider) => {
        if (providers.has(provider.name)) throw new Error(`duplicate test provider ${provider.name}`)
        providers.set(provider.name, provider)
        return () => providers.delete(provider.name)
      },
      startActivation: async (request) => {
        starts.push(request)
        const index = starts.length
        const childId = `child-${index}`
        const name = request.name || `agent-${index}`
        const result = options.deferResults
          ? new Promise((resolve) => pendingResults.set(childId, resolve))
          : Promise.resolve({ output: [], stopReason: 'completed' })
        const activation = { name, childId, result, dispose: async () => {} }
        activations.push(activation)
        return activation
      },
    },
    tools: { getAll: () => [{ name: 'generate_image' }, { name: 'edit_image' }, { name: 'mo_video_generate' }] },
    on: (name, fn) => {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
      return () => {}
    },
    effect: (factory) => {
      const dispose = factory()
      if (typeof dispose === 'function') cleanup.push(dispose)
      return dispose
    },
    inject: (_names, fn) => fn({
      effect: (factory) => {
        const dispose = factory()
        if (typeof dispose === 'function') cleanup.push(dispose)
        return dispose
      },
      webServer: {
        register: (next) => {
          routes.set(next.path, next)
          return () => {
            if (routes.get(next.path) === next) routes.delete(next.path)
          }
        },
      },
    }),
  }
  await apply(ctx, {}, { detectCliAgents: () => CLI_READY, ...options, workflowStore, activity })

  async function emit(name, payload) {
    for (const fn of handlers.get(name) ?? []) await fn(payload)
  }
  async function request(path, method = 'GET', payload, requestUrl = path) {
    const route = routes.get(path)
    if (!route) throw new Error(`missing route ${path}`)
    let responseBody
    let statusCode
    const req = Readable.from(payload === undefined ? [] : [JSON.stringify(payload)])
    req.method = method
    req.url = requestUrl
    req.headers = payload === undefined ? {} : { 'content-type': 'application/json' }
    await route.handler(
      req,
      {
        writeHead: (code) => { statusCode = code },
        end: (text) => { responseBody = text },
      },
    )
    return { statusCode, body: JSON.parse(responseBody) }
  }
  async function status() {
    return request(STATUS_PATH, 'GET')
  }
  async function initialize(method = 'POST') {
    return request(INITIALIZE_PATH, method)
  }
  async function workflows() {
    return request(WORKFLOWS_PATH, 'GET')
  }
  async function workflowAction(action) {
    return request(WORKFLOWS_PATH, 'POST', action)
  }
  async function records(url = RECORDS_PATH, method = 'GET', payload) {
    return request(RECORDS_PATH, method, payload, url)
  }
  async function cliInstallStart(payload = {}) {
    return request(CLI_INSTALL_PATH, 'POST', payload)
  }
  async function cliInstallJob(id) {
    return request(CLI_INSTALL_PATH, 'GET', undefined, `${CLI_INSTALL_PATH}?id=${encodeURIComponent(id)}`)
  }
  async function sessionStatus(sessionId) {
    const query = sessionId === undefined || sessionId === null
      ? ''
      : `?sessionId=${encodeURIComponent(sessionId)}`
    return request(SESSION_STATUS_PATH, 'GET', undefined, SESSION_STATUS_PATH + query)
  }
  function resolveResult(childId, result) {
    const resolve = pendingResults.get(childId)
    if (!resolve) throw new Error(`no pending result for ${childId}`)
    pendingResults.delete(childId)
    resolve(result)
  }
  function dispose() {
    for (const fn of cleanup.reverse()) fn()
  }
  return {
    ctx,
    agents,
    starts,
    activations,
    providers,
    workflowStore,
    activity,
    emit,
    status,
    initialize,
    workflows,
    workflowAction,
    records,
    cliInstallStart,
    cliInstallJob,
    sessionStatus,
    resolveResult,
    dispose,
    getRoute: (path = STATUS_PATH) => routes.get(path),
  }
}

function activeTool(agent, name) {
  // A Session can be re-attached with a revised workflow. The fake runtime
  // keeps disposed tool objects in `tools`, so pick the newest one that is
  // still active by name.
  const active = new Set(agent.activeTools())
  if (!active.has(name)) return undefined
  return [...agent.tools].reverse().find((tool) => tool.name === name)
}

async function confirmRequirements(agent, summary = '目标：交付一个可验证的示例项目。验收：测试通过。') {
  const tool = activeTool(agent, 'confirm_requirements')
  if (!tool) throw new Error('confirm_requirements tool is not registered')
  return tool.execute({ summary }, { agent, signal: new AbortController().signal })
}

async function settlePersistence() {
  await new Promise((resolve) => setTimeout(resolve, 5))
}

function createFakeChild({ stdout = '', stderr = '', code = 0 } = {}) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.killed = false
  child.kill = () => {
    child.killed = true
    queueMicrotask(() => child.emit('close', null, 'SIGTERM'))
  }
  process.nextTick(() => {
    if (stdout) child.stdout.write(stdout)
    if (stderr) child.stderr.write(stderr)
    child.stdout.end()
    child.stderr.end()
    child.emit('close', code, null)
  })
  return child
}

test('roles resolve K3.1 Pro and DeepSeek through DSH and K3.2/MiniMax through CLIs', () => {
  const definitions = normalizeRoleDefinitions()
  assert.deepEqual(Object.keys(definitions), ['commander', 'reviewer', 'executor', 'designer', 'video'])
  assert.equal(definitions.commander.transport, 'dsh')
  assert.equal(definitions.reviewer.transport, 'cli')
  assert.equal(definitions.reviewer.cli, 'kimi')
  assert.equal(definitions.reviewer.cliModel, 'kimi-code/k3.2-flash')
  assert.equal(definitions.reviewer.reasoningEffort, 'high')
  assert.equal(definitions.designer.cli, 'minimax')
  assert.equal(definitions.video.cli, 'minimax')

  const roles = resolveRoles(definitions, CATALOG, CLI_READY)
  assert.equal(roles.commander.provider, 'moonshotai-cn')
  assert.equal(roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(roles.commander.transport, 'dsh')
  assert.equal(roles.executor.provider, 'deepseek-account')
  assert.equal(roles.executor.model, 'deepseek-flash')
  assert.equal(roles.executor.transport, 'dsh')
  assert.equal(roles.reviewer.available, true)
  assert.equal(roles.reviewer.transport, 'cli')
  assert.equal(roles.reviewer.command, 'kimi')
  assert.equal(roles.reviewer.model, 'kimi-code/k3.2-flash')
  assert.equal(roles.reviewer.subagentProvider, cliProviderName('reviewer'))
  assert.equal(roles.designer.transport, 'cli')
  assert.equal(roles.designer.command, 'mcode')
  assert.equal(roles.designer.providerName, 'MiniMax Code CLI')
  assert.equal(roles.designer.model, 'cli-default')
  assert.equal(roles.video.available, true)
  assert.ok(Object.values(roles).every((role) => role.available))
  const prompt = buildCommanderPrompt(definitions, roles)
  assert.match(prompt, /独立审查 · DeepSeek V4\.1 Flash/)
  assert.doesNotMatch(prompt, /Kimi K3\.2 Flash/)
  assert.match(prompt, /MiniMax Code CLI/)
  assert.match(prompt, /generate_image/)
  assert.match(prompt, /外部 CLI Agent 看不到 DSH 的工具/)
})

test('CLI availability is independent of the DSH model catalog; missing commands are reported', () => {
  const definitions = normalizeRoleDefinitions()
  const roles = resolveRoles(definitions, [CATALOG[0]], CLI_MISSING)
  assert.equal(roles.commander.available, false)
  assert.match(roles.commander.reason, /kimi-k3\.1-pro/)
  assert.equal(roles.executor.available, true)
  assert.equal(roles.reviewer.available, false)
  assert.match(roles.reviewer.reason, /Kimi Code CLI/)
  assert.match(roles.reviewer.reason, /kimi/)
  assert.equal(roles.designer.available, false)
  assert.match(roles.designer.reason, /mcode/)

  const customCatalog = [
    { id: 'kimi-custom', name: 'Kimi relay', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
    CATALOG[0],
  ]
  const custom = resolveRoles(definitions, customCatalog, CLI_READY)
  assert.equal(custom.commander.provider, 'kimi-custom')
  // CLI roles do not require K3.2 or MiniMax entries in the DSH model catalog.
  assert.equal(custom.reviewer.available, true)
  assert.equal(custom.designer.available, true)
})

test('model alias matching resolves prefixed ids and display-name catalogs without loosening unrelated models', () => {
  const definitions = normalizeRoleDefinitions()
  const aliased = resolveRoles(definitions, [
    { id: 'kimi-coding', name: 'Kimi Coding', models: [{ id: 'k3.1-pro', name: 'Kimi K3.1 Pro' }] },
    { id: 'deepseek-official', name: 'DeepSeek Official', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] },
  ], CLI_READY)
  assert.equal(aliased.commander.available, true)
  assert.equal(aliased.commander.provider, 'kimi-coding')
  assert.equal(aliased.commander.model, 'k3.1-pro')
  assert.equal(aliased.commander.modelName, 'Kimi K3.1 Pro')
  assert.equal(aliased.commander.matchedBy, 'alias')
  assert.equal(aliased.executor.provider, 'deepseek-official')
  assert.equal(aliased.executor.available, true)

  const byName = resolveRoles(definitions, [
    { id: 'custom-kimi', name: 'Custom relay', models: [{ id: 'moonshot-v3', name: 'Kimi K3.1 Pro' }] },
  ], CLI_READY)
  assert.equal(byName.commander.available, true)
  assert.equal(byName.commander.model, 'moonshot-v3')
  assert.equal(byName.commander.matchedBy, 'alias')

  const unrelated = resolveRoles(definitions, [
    { id: 'kimi-coding', name: 'Kimi Coding', models: [{ id: 'kimi-k2.5', name: 'Kimi K2.5' }] },
  ], CLI_READY)
  assert.equal(unrelated.commander.available, false)
  assert.match(unrelated.commander.reason, /kimi-k3\.1-pro/)
})

test('findExecutable and detectCliAgents read PATH, PATHEXT, and standard CLI install dirs without running a shell', () => {
  const present = new Set(['C:\\Bin\\kimi.cmd', 'C:\\Tools\\mcode.exe'])
  const env = { PATH: 'C:\\Windows;C:\\Bin; C:\\Tools ', PATHEXT: '.EXE;.CMD' }
  const exists = (path) => present.has(path)
  assert.equal(findExecutable('kimi', { platform: 'win32', env, exists }), 'C:\\Bin\\kimi.cmd')
  assert.equal(findExecutable('mcode', { platform: 'win32', env, exists }), 'C:\\Tools\\mcode.exe')
  assert.equal(findExecutable('missing', { platform: 'win32', env, exists }), null)
  assert.equal(findExecutable('C:\\Bin\\kimi.cmd', { platform: 'win32', env, exists }), 'C:\\Bin\\kimi.cmd')
  assert.deepEqual(detectCliAgents({ platform: 'win32', env, exists }), {
    kimi: { command: 'kimi', available: true, path: 'C:\\Bin\\kimi.cmd', source: 'path' },
    minimax: { command: 'mcode', available: true, path: 'C:\\Tools\\mcode.exe', source: 'path' },
  })
  assert.deepEqual(detectCliAgents({ platform: 'win32', env: { PATH: '' }, exists: () => false }), CLI_MISSING)

  // CLI installed by the official scripts (or npm) after DSH started: the
  // installer's directory is not in DSH's inherited PATH yet.
  const extraEnv = {
    PATH: 'C:\\Windows',
    PATHEXT: '.EXE;.CMD',
    APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\tester',
  }
  const presentExtra = new Set([
    'C:\\Users\\tester\\.kimi-code\\bin\\kimi.exe',
    'C:\\Users\\tester\\.minimax-code\\mcode.cmd',
  ])
  assert.equal(
    findExecutable('kimi', { platform: 'win32', env: extraEnv, exists: (path) => presentExtra.has(path) }),
    'C:\\Users\\tester\\.kimi-code\\bin\\kimi.exe',
  )
  const extras = detectCliAgents({ platform: 'win32', env: extraEnv, exists: (path) => presentExtra.has(path) })
  assert.deepEqual(extras, {
    kimi: { command: 'kimi', available: true, path: 'C:\\Users\\tester\\.kimi-code\\bin\\kimi.exe', source: 'common' },
    minimax: { command: 'mcode', available: true, path: 'C:\\Users\\tester\\.minimax-code\\mcode.cmd', source: 'common' },
  })
  const explicitExtra = detectCliAgents({
    platform: 'win32',
    env: { PATH: '', PATHEXT: '.EXE' },
    exists: (path) => path === 'D:\\Portable\\kimi.exe',
    extraDirs: ['D:\\Portable'],
  })
  assert.equal(explicitExtra.kimi.available, true)
  assert.equal(explicitExtra.kimi.source, 'common')
})

test('CLI readiness distinguishes installed-but-not-signed-in CLIs and missing Kimi model aliases', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chllm-cli-ready-'))
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'kimi.exe'), '')
    writeFileSync(join(bin, 'mcode.cmd'), '')
    const env = { USERPROFILE: dir, PATH: '', PATHEXT: '.EXE;.CMD' }
    const base = detectCliAgentsWithReadiness({ platform: 'win32', env, exists: existsSync, extraDirs: [bin] })
    assert.equal(base.kimi.available, true)
    assert.equal(base.kimi.ready, false)
    assert.equal(base.kimi.configured, false)
    assert.match(base.kimi.reason, /kimi login/)
    assert.match(base.kimi.loginCommand, /kimi\.exe" login$/)
    assert.equal(base.minimax.available, true)
    assert.equal(base.minimax.ready, false)
    assert.match(base.minimax.reason, /mcode login/)
    assert.match(base.minimax.loginCommand, /mcode\.cmd" login$/)
    let roles = resolveRoles(normalizeRoleDefinitions(), CATALOG, base)
    assert.equal(roles.reviewer.available, false)
    assert.match(roles.reviewer.reason, /kimi login/)
    assert.equal(roles.designer.available, false)
    assert.match(roles.designer.reason, /mcode login/)

    const kimiHome = join(dir, '.kimi-code')
    mkdirSync(kimiHome, { recursive: true })
    writeFileSync(join(kimiHome, 'config.toml'), [
      'default_model = "kimi-code/k3.2-flash"',
      '[providers."managed:kimi-code"]',
      'type = "kimi"',
      '[models."kimi-code/k3.2-flash"]',
      'provider = "managed:kimi-code"',
      'model = "k3.2-flash"',
    ].join('\n'))
    mkdirSync(join(dir, '.minimax', 'auth', 'prod'), { recursive: true })
    const ready = detectCliAgentsWithReadiness({ platform: 'win32', env, exists: existsSync, extraDirs: [bin] })
    assert.equal(ready.kimi.ready, true)
    assert.deepEqual(ready.kimi.models, ['kimi-code/k3.2-flash'])
    assert.equal(ready.minimax.ready, true)
    roles = resolveRoles(normalizeRoleDefinitions(), CATALOG, ready)
    assert.equal(roles.reviewer.available, true)
    assert.equal(roles.designer.available, true)

    writeFileSync(join(kimiHome, 'config.toml'), [
      'default_model = "kimi-code/k3.1-pro"',
      '[models."kimi-code/k3.1-pro"]',
      'provider = "managed:kimi-code"',
      'model = "k3.1-pro"',
    ].join('\n'))
    const wrongAlias = detectCliAgentsWithReadiness({ platform: 'win32', env, exists: existsSync, extraDirs: [bin] })
    assert.equal(wrongAlias.kimi.ready, true)
    roles = resolveRoles(normalizeRoleDefinitions(), CATALOG, wrongAlias)
    assert.equal(roles.reviewer.available, false)
    assert.match(roles.reviewer.reason, /kimi-code\/k3\.2-flash/)
    assert.equal(roles.designer.available, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI commands follow the documented non-interactive Kimi and MiniMax invocations', () => {
  const definitions = normalizeRoleDefinitions()
  const kimi = buildCliInvocation(definitions.reviewer, '# 审核任务\n请审核改动。')
  assert.equal(kimi.outputKind, 'kimi-stream-json')
  assert.deepEqual(kimi.args, ['--model', 'kimi-code/k3.2-flash', '--prompt', '--stdin', '--output-format', 'stream-json'])
  assert.equal(kimi.stdin, '# 审核任务\n请审核改动。')

  const minimax = buildCliInvocation(definitions.designer, '# 设计任务\n完成页面。')
  assert.equal(minimax.outputKind, 'minimax-json')
  assert.deepEqual(minimax.args, [
    'exec', '--input', '-', '--input-format', 'text', '--output-format', 'json',
    '--permission', 'full', '--prompt-mode', 'coding', '--effort', 'high',
  ])
  assert.equal(minimax.stdin, '# 设计任务\n完成页面。')

  const custom = normalizeRoleDefinitions({
    roles: { designer: { cliModel: 'minimax_oauth/MiniMax-M4', reasoningEffort: 'max', cliPermission: 'smart' } },
  })
  assert.ok(buildCliInvocation(custom.designer, 'x').args.includes('minimax_oauth/MiniMax-M4'))
  assert.ok(buildCliInvocation(custom.designer, 'x').args.includes('--model'))
  assert.ok(buildCliInvocation(custom.designer, 'x').args.includes('smart'))
  assert.ok(buildCliInvocation(custom.designer, 'x').args.includes('max'))
})

test('Kimi stream-json and MiniMax JSON output parsers select the final answer', () => {
  const kimi = [
    JSON.stringify({ role: 'assistant', content: '先读取文件', tool_calls: [{ id: '1' }] }),
    JSON.stringify({ type: 'session.resume_hint', session_id: 'session-xyz' }),
    JSON.stringify({ role: 'assistant', content: '审核通过：无问题。', tool_calls: [] }),
  ].join('\n')
  assert.deepEqual(parseKimiStreamOutput(kimi), { ok: true, text: '审核通过：无问题。', sessionId: 'session-xyz' })
  assert.equal(parseKimiStreamOutput('plain final text').text, 'plain final text')
  assert.equal(parseKimiStreamOutput(JSON.stringify({ role: 'assistant', content: null, tool_calls: [] })).ok, false)

  const minimax = parseMinimaxJsonOutput(JSON.stringify({
    schemaVersion: 1, type: 'exec.result', status: 'succeeded', output: '页面已经实现。', model: { modelId: 'MiniMax-M4' },
  }))
  assert.deepEqual(minimax, { ok: true, text: '页面已经实现。', model: 'MiniMax-M4', usage: null })
  const failed = parseMinimaxJsonOutput(JSON.stringify({ status: 'failed', error: { message: 'bad input' } }))
  assert.equal(failed.ok, false)
  assert.match(failed.error, /failed/)
  assert.match(failed.error, /bad input/)
  assert.equal(parseMinimaxJsonOutput('not json').ok, false)
})

test('runCliAgent sends the task through stdin and turns CLI output into a DSH subagent result', async () => {
  const definitions = normalizeRoleDefinitions()
  let captured
  let stdin = ''
  const child = createFakeChild({
    stdout: [
      JSON.stringify({ role: 'assistant', content: '中间过程', tool_calls: [{ id: 'tool' }] }),
      JSON.stringify({ role: 'assistant', content: '最终审核结果' }),
    ].join('\n') + '\n',
  })
  child.stdin.on('data', (chunk) => { stdin += chunk.toString() })
  const run = runCliAgent({
    roleId: 'reviewer',
    spec: definitions.reviewer,
    task: '请检查这份改动。',
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    executable: 'C:\\Tools\\kimi.cmd',
    spawnCommand: (executable, args, options) => {
      captured = { executable, args, options }
      return child
    },
    env: { PATH: 'C:\\Tools' },
    timeoutMs: 5000,
  })
  const result = await run.result
  await run.dispose()
  assert.deepEqual(result, { output: [{ type: 'text', text: '最终审核结果' }], stopReason: 'completed' })
  assert.equal(captured.executable, 'C:\\Tools\\kimi.cmd')
  assert.equal(captured.args[0], '--model')
  assert.equal(captured.args[1], 'kimi-code/k3.2-flash')
  assert.equal(captured.options.env.KIMI_MODEL_THINKING_EFFORT, 'high')
  assert.equal(captured.options.cwd, 'D:\\work')
  assert.equal(captured.options.stdio[0], 'pipe')
  assert.equal(stdin, '请检查这份改动。')
  assert.match(run.id, /^[0-9a-f-]{36}$/)

  // A locally tuned reviewer effort is passed through the CLI's documented env override.
  let maxCaptured
  const maxSpec = normalizeRoleDefinitions({ roles: { reviewer: { reasoningEffort: 'max' } } }).reviewer
  const maxRun = runCliAgent({
    roleId: 'reviewer',
    spec: maxSpec,
    task: '复核一下这份修复。',
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    executable: 'C:\\Tools\\kimi.cmd',
    spawnCommand: (executable, args, options) => {
      maxCaptured = { executable, args, options }
      return createFakeChild({
        stdout: `${JSON.stringify({ role: 'assistant', content: '复核通过' })}\n`,
      })
    },
    env: { PATH: 'C:\\Tools' },
    timeoutMs: 5000,
  })
  await maxRun.result
  await maxRun.dispose()
  assert.equal(maxCaptured.args[1], 'kimi-code/k3.2-flash')
  assert.equal(maxCaptured.options.env.KIMI_MODEL_THINKING_EFFORT, 'max')
})

test('runCliAgent maps MiniMax JSON success, process failures, and disposal to subagent outcomes', async () => {
  const definitions = normalizeRoleDefinitions()
  const success = runCliAgent({
    roleId: 'designer', spec: definitions.designer, task: '实现页面', cwd: 'D:\\work',
    signal: new AbortController().signal, executable: 'mcode.exe',
    spawnCommand: () => createFakeChild({
      stdout: JSON.stringify({ status: 'succeeded', output: '页面完成', model: { modelId: 'MiniMax-M4' } }),
    }),
    timeoutMs: 5000,
  })
  assert.deepEqual(await success.result, { output: [{ type: 'text', text: '页面完成' }], stopReason: 'completed' })
  await success.dispose()

  const failed = runCliAgent({
    roleId: 'designer', spec: definitions.designer, task: '实现页面', cwd: 'D:\\work',
    signal: new AbortController().signal, executable: 'mcode.exe',
    spawnCommand: () => createFakeChild({
      stdout: JSON.stringify({ status: 'failed', error: { message: 'permission required' } }),
      stderr: 'runtime failed', code: 4,
    }),
    timeoutMs: 5000,
  })
  const failure = await failed.result
  assert.equal(failure.stopReason, 'error')
  assert.match(failure.diagnostic, /退出码 4/)
  assert.match(failure.diagnostic, /permission required|runtime failed/)
  await failed.dispose()

  let killed = false
  const slowChild = createFakeChild()
  slowChild.removeAllListeners('close')
  slowChild.kill = () => {
    killed = true
    queueMicrotask(() => slowChild.emit('close', null, 'SIGTERM'))
  }
  const slow = runCliAgent({
    roleId: 'designer', spec: definitions.designer, task: '实现页面', cwd: 'D:\\work',
    signal: new AbortController().signal, executable: 'mcode.exe',
    spawnCommand: () => slowChild,
    timeoutMs: 5000,
  })
  await slow.dispose()
  assert.equal(killed, true)
  assert.equal((await slow.result).stopReason, 'aborted')
})

test('root detection excludes subagent and forked sessions', () => {
  assert.equal(isOrdinaryRootAgent({ session: { header: {} } }), true)
  assert.equal(isOrdinaryRootAgent({ session: { header: { origin: 'subagent', delegationDepth: 1 } } }), false)
  assert.equal(isOrdinaryRootAgent({ session: { header: { origin: 'side', parentSession: 'parent' } } }), false)
  assert.equal(isOrdinaryRootAgent({ session: { header: { parentSession: 'parent' } } }), false)
})

test('only four built-in workflows remain: standard, DeepSeek-led, video and MiniMax-led', () => {
  assert.deepEqual(BUILTIN_WORKFLOWS.map((workflow) => workflow.id), [
    'standard', 'ds-lead', 'video', 'minimax-lead',
  ])
  assert.deepEqual(BUILTIN_WORKFLOWS.map((workflow) => workflow.name), [
    '标准协作', 'DeepSeek 主理', '视频生成', 'MiniMax 主导',
  ])
  const standard = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === DEFAULT_WORKFLOW_ID)
  assert.ok(standard)
  assert.equal(standard.builtin, true)
  assert.equal(standard.manager, 'commander')
  assert.equal(standard.requirements, 'executor')
  assert.equal(standard.backend, 'executor')
  assert.equal(standard.frontend, 'designer')
  assert.equal(standard.reviewer, 'executor')
  assert.equal(standard.video, null)
  assert.equal(standard.parallel, true)
  assert.match(standard.description, /DeepSeek V4\.1 Flash 独立审查/)

  const dsLead = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'ds-lead')
  assert.equal(dsLead.manager, 'executor')
  assert.equal(dsLead.backend, 'self')
  assert.equal(dsLead.frontend, 'designer')
  assert.equal(dsLead.reviewer, null)

  const video = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'video')
  assert.equal(video.manager, 'executor')
  assert.equal(video.requirements, 'executor')
  assert.equal(video.backend, null)
  assert.equal(video.frontend, null)
  assert.equal(video.reviewer, null)
  assert.equal(video.video, 'video')
  assert.equal(video.parallel, false)
  assert.match(video.description, /DeepSeek V4\.1 Flash 与你讨论/)
  assert.match(video.description, /MiniMax M4 视频角色/)

  const minimaxLead = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'minimax-lead')
  assert.equal(minimaxLead.manager, 'designer')
  assert.equal(minimaxLead.requirements, null)
  assert.equal(minimaxLead.backend, 'executor')
  assert.equal(minimaxLead.frontend, null)
  assert.equal(minimaxLead.reviewer, null)
  assert.equal(minimaxLead.video, null)
  assert.equal(minimaxLead.parallel, false)
  assert.match(minimaxLead.tagline, /MiniMax 负责规划，DeepSeek 负责生成/)
})

test('default workflow starts with DeepSeek requirements, then hands the Session to Kimi', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-root', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  assert.deepEqual(agent.selection(), baseline)
  assert.match(agent.promptText(), /需求澄清官/)
  assert.match(agent.promptText(), /DeepSeek V4\.1 Flash/)
  assert.match(agent.promptText(), /confirm_requirements/)
  assert.match(agent.promptText(), /需求确认单/)
  assert.ok(agent.events.some(([kind, value]) => kind === 'section' && value.name === 'chllm-sota:commander'))
  assert.deepEqual(agent.activeTools().sort(), ['confirm_requirements', 'team_delegate'])
  assert.deepEqual(agent.activeTools(), ['team_delegate', 'confirm_requirements'])
  assert.deepEqual([...host.providers.keys()].sort(), [
    cliManagerProviderName('designer'), cliManagerProviderName('reviewer'), cliManagerProviderName('video'),
    cliProviderName('designer'), cliProviderName('reviewer'), cliProviderName('video'),
  ].sort())
  assert.equal(host.providers.get(cliProviderName('reviewer')).inheritsParentContext, false)
  assert.deepEqual(host.providers.get(cliProviderName('reviewer')).capabilities, {
    agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false,
  })

  const delegate = activeTool(agent, 'team_delegate')
  assert.deepEqual(delegate.parameters.properties.role.enum, ['executor', 'designer', 'reviewer'])
  await assert.rejects(
    () => delegate.execute(
      { role: 'executor', description: '实现后端接口', task: '# 任务\n实现后端接口并通过测试。' },
      { agent, signal: new AbortController().signal },
    ),
    /当前仍处于需求澄清阶段/,
  )
  assert.equal(host.starts.length, 0)

  const handoff = await confirmRequirements(agent, '# 需求确认单\n目标：实现一个可运行的后端接口。')
  assert.equal(handoff.kind, 'requirements-confirmed')
  assert.match(handoff.manager, /Kimi K3\.1 Pro/)
  assert.deepEqual(agent.selection(), { provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max' })
  assert.deepEqual(agent.activeTools(), ['team_delegate'])
  assert.equal(agent.activeTools().includes('confirm_requirements'), false)
  assert.match(agent.promptText(), /项目总指挥/)
  assert.match(agent.promptText(), /需求确认单摘要/)
  assert.match(agent.promptText(), /实现一个可运行的后端接口/)
  assert.match(agent.promptText(), /在同一轮里同时调用/)
  assert.match(agent.promptText(), /审核结果只会直接反馈给你/)
  assert.match(agent.promptText(), /独立审查 · DeepSeek V4\.1 Flash/)
  assert.doesNotMatch(agent.promptText(), /Kimi K3\.2 Flash/)
  assert.match(agent.promptText(), /MiniMax Code CLI/)

  const managerDelegate = activeTool(agent, 'team_delegate')
  const result = await managerDelegate.execute(
    { role: 'executor', description: '实现后端接口', task: '# 任务\n实现后端接口并通过测试。' },
    { agent, signal: new AbortController().signal },
  )
  assert.deepEqual(result, {
    kind: 'activation', name: 'agent-1', role: 'executor', provider: 'deepseek-account', model: 'deepseek-flash',
  })
  assert.equal(host.starts.length, 1)
  assert.deepEqual(host.starts[0].prompt, [{ type: 'text', text: '# 任务\n实现后端接口并通过测试。' }])
  assert.equal(host.starts[0].provider, 'spawn')
  assert.equal(host.starts[0].parent, agent)
  assert.equal(host.starts[0].delivery, 'parent')
  assert.equal(host.starts[0].maxDepth, 1)
  assert.deepEqual(host.starts[0].agentOptions, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
})

test('new standard collaboration routes independent review to the DeepSeek native reviewer', async () => {
  const host = await createHost({ deferResults: true })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-ds-review', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await confirmRequirements(agent)
  assert.match(agent.promptText(), /role="reviewer"（独立审查 · DeepSeek V4\.1 Flash/)
  assert.doesNotMatch(agent.promptText(), /Kimi K3\.2 Flash/)

  const delegate = activeTool(agent, 'team_delegate')
  assert.deepEqual(delegate.parameters.properties.role.enum, ['executor', 'designer', 'reviewer'])
  const result = await delegate.execute(
    { role: 'reviewer', description: '独立审查', task: '请独立审查实现与测试证据。' },
    { agent, signal: new AbortController().signal },
  )
  assert.deepEqual(result, {
    kind: 'activation', name: 'agent-1', role: 'reviewer', provider: 'deepseek-account', model: 'deepseek-flash',
  })
  const start = host.starts.at(-1)
  assert.equal(start.provider, 'spawn')
  assert.deepEqual(start.agentOptions, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.equal(host.starts.some((request) => request.provider === cliProviderName('reviewer')), false)

  let status = (await host.sessionStatus('session-ds-review')).body
  assert.equal(status.step, 'review')
  assert.equal(status.nextStep, 'deliver')
  assert.equal(status.running, true)
  assert.equal(status.stepRunning, true)
  host.resolveResult('child-1', { output: [{ type: 'text', text: '审查完成' }], stopReason: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
  status = (await host.sessionStatus('session-ds-review')).body
  assert.equal(status.step, 'review')
  assert.equal(status.nextStep, 'deliver')
  assert.equal(status.running, false)
  assert.equal(status.completed, false)
})

test('video workflow has DeepSeek discuss the content and MiniMax make the video', async () => {
  const host = await createHost()
  const applied = await host.workflowAction({ action: 'apply', workflowId: 'video' })
  assert.equal(applied.statusCode, 200)
  assert.equal(applied.body.activeWorkflowId, 'video')

  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-video', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  // DeepSeek clarifies the video content first; MiniMax has not been called yet.
  assert.deepEqual(agent.selection(), baseline)
  assert.match(agent.promptText(), /需求澄清官/)
  assert.match(agent.promptText(), /视频内容/)
  assert.match(agent.promptText(), /MiniMax/)
  assert.match(agent.promptText(), /本工作流以视频生成为核心交付/)
  assert.deepEqual(agent.activeTools().sort(), ['confirm_requirements', 'team_delegate'])
  const requirementsDelegate = activeTool(agent, 'team_delegate')
  assert.deepEqual(requirementsDelegate.parameters.properties.role.enum, ['video'])
  await assert.rejects(
    () => requirementsDelegate.execute(
      { role: 'video', description: '制作视频', task: '先制作视频。' },
      { agent, signal: new AbortController().signal },
    ),
    /当前仍处于需求澄清阶段/,
  )
  assert.equal(host.starts.length, 0)

  const handoff = await confirmRequirements(agent, '# 需求确认单\n主题：测试视频；时长 15 秒；竖屏；风格清新。')
  assert.equal(handoff.kind, 'requirements-confirmed')
  assert.equal(handoff.manager, 'DeepSeek V4.1 Flash')
  assert.deepEqual(agent.selection(), baseline)
  assert.match(agent.promptText(), /项目总指挥/)
  assert.match(agent.promptText(), /视频制作安排/)
  assert.match(agent.promptText(), /role="video"/)
  assert.match(agent.promptText(), /MiniMax M4 具体制作/)
  assert.match(agent.promptText(), /不要由你代替 MiniMax/)
  assert.doesNotMatch(agent.promptText(), /需求澄清官/)
  assert.deepEqual(agent.activeTools(), ['team_delegate'])

  const delegate = activeTool(agent, 'team_delegate')
  const result = await delegate.execute(
    { role: 'video', description: '制作视频', task: '请按分镜制作 15 秒竖屏视频。' },
    { agent, signal: new AbortController().signal },
  )
  assert.equal(result.role, 'video')
  assert.equal(result.provider, 'minimax-cli')
  assert.equal(result.model, 'cli-default')
  const start = host.starts.at(-1)
  assert.equal(start.provider, cliProviderName('video'))
  assert.equal(start.prompt[0].text, '请按分镜制作 15 秒竖屏视频。')
  assert.equal('agentOptions' in start, false)
  assert.equal('maxDepth' in start, false)
})

test('MiniMax-led workflow has MiniMax plan through its CLI while DeepSeek hosts and generates', async () => {
  const host = await createHost()
  const applied = await host.workflowAction({ action: 'apply', workflowId: 'minimax-lead' })
  assert.equal(applied.statusCode, 200)
  assert.equal(applied.body.activeWorkflowId, 'minimax-lead')

  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const agent = createFakeAgent('session-minimax-lead', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  // DeepSeek drives the root Session as the execution host; MiniMax is the planning lead.
  assert.deepEqual(agent.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.match(agent.promptText(), /执行主持/)
  assert.match(agent.promptText(), /MiniMax M4/)
  assert.match(agent.promptText(), /规划先行/)
  assert.match(agent.promptText(), /role="manager"/)
  assert.match(agent.promptText(), /role="executor"/)
  assert.doesNotMatch(agent.promptText(), /需求澄清官/)
  assert.deepEqual(agent.activeTools(), ['team_delegate'])

  const delegate = activeTool(agent, 'team_delegate')
  assert.deepEqual(delegate.parameters.properties.role.enum, ['manager', 'executor'])
  const signal = new AbortController().signal
  const planned = await delegate.execute(
    { role: 'manager', description: '主导规划', task: '请为这个项目输出完整规划、任务书和验收标准。' },
    { agent, signal },
  )
  assert.deepEqual(planned, {
    kind: 'activation', name: 'agent-1', role: 'manager', provider: 'minimax-cli', model: 'cli-default',
  })
  const planStart = host.starts.at(-1)
  assert.equal(planStart.provider, cliManagerProviderName('designer'))
  assert.equal(planStart.prompt[0].text, '请为这个项目输出完整规划、任务书和验收标准。')
  assert.equal(planStart.parent, agent)
  assert.equal('agentOptions' in planStart, false)
  assert.equal('maxDepth' in planStart, false)

  const generated = await delegate.execute(
    { role: 'executor', description: '生成实现', task: '请按 MiniMax 的规划完成生成与实现。' },
    { agent, signal },
  )
  assert.equal(generated.role, 'executor')
  assert.equal(generated.provider, 'deepseek-account')
  assert.equal(generated.model, 'deepseek-flash')
  const generateStart = host.starts.at(-1)
  assert.equal(generateStart.provider, 'spawn')
  assert.deepEqual(generateStart.agentOptions, {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })

  // Turning collaboration off restores the user model; opting back in resumes
  // the saved CLI-led workflow on its DSH execution host.
  let response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-minimax-lead', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(agent.selection(), baseline)
  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-minimax-lead', enabled: true,
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.attached, true)
  assert.equal(response.body.session.workflow.id, 'minimax-lead')
  assert.equal(response.body.session.phase, 'manager')
  assert.match(agent.promptText(), /执行主持/)
  assert.deepEqual(agent.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.deepEqual(host.workflowStore.snapshot().sessions['session-minimax-lead'].baseline, baseline)
})

test('CLI-led planning and generation produce the expected stages and ledger roles', async () => {
  const activity = new ActivityLog({ path: null })
  let capturedArgs = null
  const host = await createHost({
    activity,
    cliFindCommand: (command) => (command === 'mcode' ? 'C:\\Tools\\mcode.exe' : 'C:\\Tools\\kimi.cmd'),
    cliSpawnCommand: (_executable, args) => {
      capturedArgs = args
      return createFakeChild({
        stdout: JSON.stringify({
          status: 'succeeded',
          output: '已输出完整规划。',
          model: { modelId: 'MiniMax-M4' },
        }),
      })
    },
  })
  await host.workflowAction({ action: 'apply', workflowId: 'minimax-lead' })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-minimax-stage', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  // Run MiniMax's planning provider exactly as team_delegate does for role=manager.
  const provider = host.providers.get(cliManagerProviderName('designer'))
  assert.ok(provider)
  const run = await provider.start({
    prompt: [{ type: 'text', text: '请规划这个项目。' }],
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    parent: agent,
  })
  await run.result
  const managerCall = activity.list({ kind: 'cli_call', role: 'manager' })[0]
  assert.ok(managerCall)
  assert.equal(managerCall.status, 'completed')
  assert.equal(managerCall.role, 'manager')

  let status = (await host.sessionStatus('session-minimax-stage')).body
  assert.equal(status.step, 'plan')
  assert.equal(status.nextStep, 'build')
  assert.equal(status.activity.calls, 1)
  assert.equal(capturedArgs[capturedArgs.indexOf('--effort') + 1], 'high')

  // Effort tuning must also reach the CLI planning provider, not only worker calls.
  const tuned = await host.workflowAction({ action: 'set-effort', roleId: 'designer', effort: 'xhigh' })
  assert.equal(tuned.statusCode, 200)
  const secondRun = await provider.start({
    prompt: [{ type: 'text', text: '请按 xhigh 档位重新规划。' }],
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    parent: agent,
  })
  await secondRun.result
  assert.equal(capturedArgs[capturedArgs.indexOf('--effort') + 1], 'xhigh')

  const delegate = activeTool(agent, 'team_delegate')
  await delegate.execute(
    { role: 'executor', description: '生成实现', task: '请按规划生成并实现。' },
    { agent, signal: new AbortController().signal },
  )
  await new Promise((resolve) => setImmediate(resolve))
  status = (await host.sessionStatus('session-minimax-stage')).body
  assert.equal(status.step, 'build')
  assert.equal(status.nextStep, 'deliver')
  assert.ok(status.activity.delegations >= 1)
})

test('pulse stage inference handles video-only, CLI planning, build and delivery', () => {
  const definitions = normalizeRoleDefinitions()
  const roles = resolveRoles(definitions, CATALOG, CLI_READY)
  const standard = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'standard')
  const video = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'video')
  const minimaxLead = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'minimax-lead')
  assert.equal(workflowDriverAgentId(standard, roles), 'commander')
  assert.equal(workflowDriverAgentId(video, roles), 'executor')
  assert.equal(workflowDriverAgentId(minimaxLead, roles), 'executor')
  const at = (offset) => new Date(Date.UTC(2026, 0, 1) + offset).toISOString()
  assert.deepEqual(workflowStageKeys(video), ['requirements', 'plan', 'video', 'deliver'])
  assert.deepEqual(workflowStageKeys(minimaxLead), ['plan', 'build', 'deliver'])

  let stage = inferWorkflowStage(video, 'manager', [])
  assert.equal(stage.step, 'plan')
  assert.equal(stage.nextStep, 'video')
  stage = inferWorkflowStage(video, 'manager', [
    { kind: 'cli_call', role: 'video', status: 'running', startedAt: at(1000) },
  ])
  assert.equal(stage.step, 'video')
  assert.equal(stage.nextStep, 'deliver')
  assert.equal(stage.completed, false)

  stage = inferWorkflowStage(minimaxLead, 'manager', [
    { kind: 'cli_call', role: 'manager', status: 'running', startedAt: at(1000) },
  ])
  assert.equal(stage.step, 'plan')
  assert.equal(stage.nextStep, 'build')
  assert.equal(stage.completed, false)

  const plan = { kind: 'cli_call', role: 'manager', status: 'completed', startedAt: at(1000), finishedAt: at(2000) }
  const build = { kind: 'delegation', role: 'executor', status: 'completed', startedAt: at(3000), finishedAt: at(4000) }
  stage = inferWorkflowStage(minimaxLead, 'manager', [build, plan])
  assert.equal(stage.step, 'build')
  assert.equal(stage.nextStep, 'deliver')
  assert.equal(stage.completed, false)
  const delivery = { kind: 'model_call', role: 'commander', status: 'completed', startedAt: at(5000), finishedAt: at(6000) }
  stage = inferWorkflowStage(minimaxLead, 'manager', [delivery, build, plan])
  assert.equal(stage.step, 'deliver')
  assert.equal(stage.nextStep, null)
  assert.equal(stage.completed, true)
})

test('a CLI-led workflow reports its DSH execution host as not ready when that host is unavailable', async () => {
  // Only Kimi is configured: MiniMax CLI is ready, but DeepSeek (the host) is missing.
  const store = createMemoryWorkflowStore({
    version: 1,
    activeWorkflowId: 'standard',
    customWorkflows: [],
    sessions: {
      'session-no-host': {
        workflow: BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'minimax-lead'),
        phase: 'manager',
        requirementsOutcome: 'none',
        hasUserInput: false,
        collaboration: false,
      },
    },
  })
  const host = await createHost({ catalog: [CATALOG[1]], workflowStore: store })
  const catalog = await host.workflows()
  const minimaxLead = catalog.body.workflows.find((workflow) => workflow.id === 'minimax-lead')
  assert.equal(minimaxLead.readiness.ready, false)
  assert.ok(minimaxLead.readiness.issues.some((issue) => issue.slot === 'manager' && issue.label === '执行主持'))

  const select = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-no-host', workflowId: 'minimax-lead',
  })
  assert.equal(select.statusCode, 409)
  assert.equal(select.body.error, 'workflow-not-ready')
  assert.match(select.body.message, /执行主持尚未就绪/)

  const enable = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-no-host', enabled: true,
  })
  assert.equal(enable.statusCode, 409)
  assert.equal(enable.body.error, 'workflow-not-ready')
  assert.match(enable.body.message, /执行主持尚未就绪/)
})

test('team_delegate sends reviewer and MiniMax tasks to their CLI subagent providers without DSH model options', async () => {
  const host = await createHost()
  const applied = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: 'CLI 角色测试',
      manager: 'commander',
      requirements: null,
      backend: 'executor',
      frontend: 'designer',
      reviewer: 'reviewer',
      video: 'video',
      parallel: true,
    },
  })
  assert.equal(applied.statusCode, 200)
  assert.equal(applied.body.activeWorkflowId, applied.body.savedWorkflowId)

  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-cli', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  const definition = activeTool(agent, 'team_delegate')
  assert.deepEqual(definition.parameters.properties.role.enum, ['executor', 'designer', 'reviewer', 'video'])
  const signal = new AbortController().signal

  const reviewer = await definition.execute(
    { role: 'reviewer', description: '审核接口', task: '审核这份实现并给出结论。', name: 'reviewer-1' },
    { agent, signal },
  )
  assert.deepEqual(reviewer, {
    kind: 'activation', name: 'reviewer-1', role: 'reviewer', provider: 'kimi-cli', model: 'kimi-code/k3.2-flash',
  })
  const reviewerRequest = host.starts.at(-1)
  assert.equal(reviewerRequest.provider, cliProviderName('reviewer'))
  assert.equal(reviewerRequest.prompt[0].text, '审核这份实现并给出结论。')
  assert.equal(reviewerRequest.parent, agent)
  assert.equal(reviewerRequest.delivery, 'parent')
  assert.equal(reviewerRequest.name, 'reviewer-1')
  assert.equal('agentOptions' in reviewerRequest, false)
  assert.equal('maxDepth' in reviewerRequest, false)

  const designer = await definition.execute(
    { role: 'designer', description: '完成页面', task: '完成前端页面并验证。' },
    { agent, signal },
  )
  assert.equal(designer.provider, 'minimax-cli')
  assert.equal(designer.model, 'cli-default')
  assert.equal(host.starts.at(-1).provider, cliProviderName('designer'))
  assert.equal('agentOptions' in host.starts.at(-1), false)

  const video = await definition.execute(
    { role: 'video', description: '生成演示视频', task: '生成一个演示视频。' },
    { agent, signal },
  )
  assert.equal(video.provider, 'minimax-cli')
  assert.equal(host.starts.at(-1).provider, cliProviderName('video'))

  await assert.rejects(
    () => definition.execute(
      { role: 'reviewer', description: '审核', task: '审核任务' },
      { agent: { ...agent, session: { header: { origin: 'subagent', delegationDepth: 1 } } }, signal },
    ),
    /只能由顶层总指挥会话调用/,
  )
  assert.equal(host.starts.length, 3)
})

test('CLI roles fail with an actionable message when the command is not installed', async () => {
  const host = await createHost({ detectCliAgents: () => CLI_MISSING })
  const saved = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: 'CLI 缺失测试',
      manager: 'commander',
      requirements: null,
      backend: 'executor',
      frontend: 'designer',
      reviewer: 'reviewer',
      video: null,
      parallel: true,
    },
  })
  assert.equal(saved.statusCode, 200)
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-cli-missing', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  const definition = activeTool(agent, 'team_delegate')
  await assert.rejects(
    () => definition.execute({ role: 'reviewer', description: '审核', task: '审核任务' }, { agent, signal: new AbortController().signal }),
    /未找到 Kimi Code CLI/,
  )
  await assert.rejects(
    () => definition.execute({ role: 'designer', description: '设计', task: '设计页面' }, { agent, signal: new AbortController().signal }),
    /未找到 MiniMax Code CLI/,
  )
  assert.equal(host.starts.length, 0)
})

test('status endpoint reports DSH routes, CLI roles, local commands, and installed image/video tools', async () => {
  const host = await createHost()
  const { statusCode, body } = await host.status()
  assert.equal(statusCode, 200)
  assert.equal(body.ok, true)
  assert.equal(body.plugin, '@local/chllm-sota')
  assert.equal(body.version, '0.8.0')
  assert.equal(body.roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(body.roles.executor.model, 'deepseek-flash')
  assert.equal(body.roles.reviewer.transport, 'cli')
  assert.equal(body.roles.reviewer.model, 'kimi-code/k3.2-flash')
  assert.equal(body.roles.designer.transport, 'cli')
  assert.equal(body.roles.designer.command, 'mcode')
  assert.equal(body.cli.kimi.available, true)
  assert.equal(body.cli.minimax.command, 'mcode')
  assert.equal(body.integrations.imageGen.available, true)
  assert.deepEqual(body.integrations.imageGen.tools, ['generate_image', 'edit_image'])
  assert.equal(body.integrations.videoTools.available, true)
  assert.deepEqual(body.workflow, { id: 'standard', name: '标准协作', builtin: true })
  assert.equal(host.getRoute().path, STATUS_PATH)
  assert.equal(host.getRoute(WORKFLOWS_PATH).path, WORKFLOWS_PATH)
})

test('initialize endpoint reports local desktop clients and CLI commands', async () => {
  let calls = 0
  const host = await createHost({
    detectLocalEnvironment: async () => {
      calls += 1
      return {
        platform: 'win32',
        supported: true,
        clients: {
          kimi: { installed: true, running: false, installPath: 'C:\\Kimi\\Kimi.exe', version: '3.2.35.60', sources: ['start-menu', 'registry'] },
          minimax: { installed: false, running: false, installPath: null, version: null, sources: [] },
        },
      }
    },
  })
  const { statusCode, body } = await host.initialize()
  assert.equal(statusCode, 200)
  assert.equal(body.ok, true)
  assert.equal(body.plugin, '@local/chllm-sota')
  assert.equal(body.environment.supported, true)
  assert.equal(body.environment.clients.kimi.installed, true)
  assert.equal(body.environment.clients.kimi.running, false)
  assert.equal(body.environment.clients.minimax.installed, false)
  assert.equal(body.environment.cli.kimi.available, true)
  assert.equal(body.environment.cli.kimi.command, 'kimi')
  assert.equal(body.environment.cli.minimax.command, 'mcode')
  assert.equal(body.roles.commander.available, true)
  assert.equal(body.roles.commander.provider, 'moonshotai-cn')
  assert.equal(body.roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(body.roles.reviewer.available, true)
  assert.match(body.guides.kimi.install, /code\.kimi\.com\/kimi-code\/install\.ps1/)
  assert.match(body.guides.kimi.npm, /@moonshot-ai\/kimi-code/)
  assert.match(body.guides.minimax.install, /filecdn\.minimax\.chat\/public\/install\.ps1/)
  assert.match(body.guides.minimax.npm, /@minimax-ai\/code/)
  assert.ok(Array.isArray(body.diagnostics.cliSearchDirs))
  assert.ok(body.diagnostics.cliSearchDirs.some((dir) => /[\\/]\.kimi-code[\\/]bin$/.test(dir)))
  assert.ok(body.diagnostics.cliSearchDirs.some((dir) => /[\\/]plugin-data[\\/]chllm-sota[\\/]cli[\\/]kimi[\\/]bin$/.test(dir)))
  assert.equal(calls, 1)
  assert.match(body.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(host.getRoute(INITIALIZE_PATH).path, INITIALIZE_PATH)
})

test('initialize endpoint rejects non-POST requests and reports probe failures', async () => {
  const host = await createHost({
    detectLocalEnvironment: async () => { throw new Error('probe down') },
  })
  const wrongMethod = await host.initialize('GET')
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.body.error, 'method-not-allowed')
  const failed = await host.initialize('POST')
  assert.equal(failed.statusCode, 500)
  assert.equal(failed.body.ok, false)
  assert.equal(failed.body.error, 'environment-detection-failed')
  assert.match(failed.body.message, /probe down/)
})

test('local environment detection normalizes probe evidence and includes CLI lookup', async () => {
  const windows = await detectLocalEnvironment({
    platform: 'win32',
    env: { PATH: '' },
    exists: () => false,
    runWindowsProbe: async () => ({
      clients: {
        kimi: { installed: true, running: true, installPath: 'C:\\Kimi\\Kimi.exe', version: '3.2.35.60', sources: ['process', 42] },
        minimax: { installed: false, running: false, installPath: '', version: '', sources: 'not-an-array' },
      },
    }),
  })
  assert.equal(windows.supported, true)
  assert.deepEqual(windows.clients.kimi, {
    installed: true, running: true, installPath: 'C:\\Kimi\\Kimi.exe', version: '3.2.35.60', sources: ['process'],
  })
  assert.deepEqual(windows.clients.minimax, {
    installed: false, running: false, installPath: null, version: null, sources: [],
  })
  assert.deepEqual(windows.cli, CLI_MISSING)

  const unsupported = await detectLocalEnvironment({ platform: 'linux', env: { PATH: '' }, exists: () => false })
  assert.equal(unsupported.supported, false)
  assert.equal(unsupported.clients.kimi.installed, null)
  assert.equal(unsupported.clients.minimax.installed, null)
  assert.deepEqual(unsupported.cli, CLI_MISSING)
  await assert.rejects(
    () => detectLocalEnvironment({ platform: 'win32', runWindowsProbe: async () => ({}) }),
    /格式无效/,
  )
})

test('user input in an existing root Session attaches the workflow; disabling restores the user model', async () => {
  const host = await createHost()
  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const existing = createFakeAgent('session-existing', baseline)
  host.agents.push(existing)
  await host.emit('agent/inbox/inserted', { agent: existing, message: { source: { kind: 'user' } } })
  assert.deepEqual(existing.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.match(existing.promptText(), /需求澄清官/)
  assert.ok(existing.activeTools().includes('confirm_requirements'))

  const child = createFakeAgent('session-child', baseline)
  child.session.header = { origin: 'subagent', parentSession: 'session-existing', delegationDepth: 1 }
  host.agents.push(child)
  await host.emit('agent/inbox/inserted', { agent: child, message: { source: { kind: 'user' } } })
  assert.deepEqual(child.selection(), baseline)
  assert.deepEqual(child.activeTools(), [])
  assert.equal(child.events.length, 0)

  host.dispose()
  assert.deepEqual(existing.selection(), baseline)
})

test('disabling the bundle removes its registrations and leaves normal defaults alone', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const next = createFakeAgent('session-after-disable', baseline)
  host.dispose()
  await host.emit('agent/created', { agent: next, source: 'startup' })
  assert.deepEqual(next.selection(), baseline)
  assert.equal(next.events.length, 0)
  assert.equal(host.providers.size, 0)
  assert.equal(host.getRoute(STATUS_PATH), undefined)
  assert.equal(host.getRoute(WORKFLOWS_PATH), undefined)
})

test('a resumed Session on the manager route starts at requirements and restores the DSH default after handoff', async () => {
  const host = await createHost()
  const kimi = { provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max' }
  const resumed = createFakeAgent('session-resumed', kimi)
  host.agents.push(resumed)
  await host.emit('agent/inbox/inserted', { agent: resumed, message: { source: { kind: 'user' } } })
  assert.deepEqual(resumed.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.match(resumed.promptText(), /需求澄清官/)
  await confirmRequirements(resumed)
  assert.deepEqual(resumed.selection(), kimi)
  host.dispose()
  assert.deepEqual(resumed.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
})

test('workflow helpers resolve slot assignments, readiness and phase-specific prompts', () => {
  const definitions = normalizeRoleDefinitions()
  const roles = resolveRoles(definitions, CATALOG, CLI_READY)
  const standard = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === DEFAULT_WORKFLOW_ID)
  const delegate = workflowDelegateRoles(standard, roles)
  assert.deepEqual(Object.keys(delegate), ['executor', 'designer', 'reviewer'])
  assert.equal(delegate.executor.agentId, 'executor')
  assert.equal(delegate.executor.provider, 'deepseek-account')
  assert.equal(delegate.designer.agentId, 'designer')
  assert.equal(delegate.designer.subagentProvider, cliProviderName('designer'))
  assert.equal(delegate.reviewer.agentId, 'executor')
  assert.equal(delegate.reviewer.provider, 'deepseek-account')
  assert.equal(delegate.reviewer.model, 'deepseek-flash')
  assert.deepEqual(workflowReadiness(standard, roles), { ready: true, issues: [] })

  const requirementsPrompt = buildRequirementsPrompt(standard, roles)
  assert.match(requirementsPrompt, /需求澄清官/)
  assert.match(requirementsPrompt, /confirm_requirements/)
  assert.match(requirementsPrompt, /DeepSeek V4\.1 Flash/)
  const managerPrompt = buildManagerPrompt(standard, roles, {
    requirementsOutcome: 'completed',
    requirementsSummary: '验收：测试通过。',
  })
  assert.match(managerPrompt, /项目总指挥/)
  assert.match(managerPrompt, /验收：测试通过/)
  assert.match(managerPrompt, /在同一轮里同时调用/)
  assert.match(managerPrompt, /审核结果只会直接反馈给你/)
  assert.match(managerPrompt, /外部 CLI Agent 看不到 DSH 的工具/)

  const dsLead = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'ds-lead')
  assert.deepEqual(Object.keys(workflowDelegateRoles(dsLead, roles)), ['designer'])
  const dsPrompt = buildManagerPrompt(dsLead, roles, { requirementsOutcome: 'completed' })
  assert.match(dsPrompt, /后端实现由你亲自负责/)
  assert.match(dsPrompt, /并行开工/)
  assert.doesNotMatch(dsPrompt, /role="executor"/)
  assert.doesNotMatch(dsPrompt, /role="reviewer"/)
  assert.ok(workflowReadiness(dsLead, resolveRoles(definitions, CATALOG, CLI_MISSING)).issues
    .some((issue) => issue.slot === 'frontend'))
  assert.throws(() => normalizeWorkflowDefinition({ name: '错误', manager: 'nobody' }), /未知的角色/)
  const cliLead = normalizeWorkflowDefinition({
    name: 'CLI 主导',
    manager: 'designer',
    requirements: null,
    backend: 'executor',
  })
  assert.equal(cliLead.manager, 'designer')
  assert.equal(cliLead.backend, 'executor')
  assert.throws(
    () => normalizeWorkflowDefinition({ name: '错误', manager: 'designer', backend: 'self' }),
    /不能选择“总指挥兼任”/,
  )
  assert.throws(
    () => normalizeWorkflowDefinition({ name: '错误', manager: 'designer', requirements: 'self' }),
    /不能选择“总指挥兼任”/,
  )
  assert.throws(
    () => normalizeWorkflowDefinition({ name: '错误', manager: 'commander', requirements: 'designer' }),
    /DSH 原生模型/,
  )
  assert.throws(
    () => normalizeWorkflowDefinition({ name: '错误', manager: 'commander', parallel: 'yes' }),
    /parallel/,
  )
})

test('workflow catalog endpoint exposes presets, agents and live readiness', async () => {
  const host = await createHost()
  const { statusCode, body } = await host.workflows()
  assert.equal(statusCode, 200)
  assert.equal(body.ok, true)
  assert.equal(body.defaultWorkflowId, DEFAULT_WORKFLOW_ID)
  assert.equal(body.activeWorkflowId, DEFAULT_WORKFLOW_ID)
  assert.deepEqual(body.workflows.map((workflow) => workflow.id), [
    'standard', 'ds-lead', 'video', 'minimax-lead',
  ])
  const standard = body.workflows.find((workflow) => workflow.id === DEFAULT_WORKFLOW_ID)
  assert.ok(standard)
  assert.equal(standard.builtin, true)
  assert.equal(standard.taglineEn, 'Clarify first, then ship in parallel')
  assert.equal(standard.readiness.ready, true)
  assert.equal(body.workflows.find((workflow) => workflow.id === 'ds-lead').backend, 'self')
  assert.equal(body.agents.find((agent) => agent.id === 'executor').kind, 'dsh')
  assert.equal(body.agents.find((agent) => agent.id === 'executor').available, true)
  assert.equal(body.agents.find((agent) => agent.id === 'executor').native, true)
  assert.equal(body.agents.find((agent) => agent.id === 'commander').native, true)
  assert.equal(body.agents.find((agent) => agent.id === 'reviewer').native, false)
  assert.equal(body.agents.find((agent) => agent.id === 'designer').command, 'mcode')
  assert.equal(body.slots.find((slot) => slot.id === 'requirements').allowNone, true)
  assert.equal(body.slots.find((slot) => slot.id === 'manager').nativeOnly, false)
  assert.equal(body.workflows.find((workflow) => workflow.id === 'minimax-lead').readiness.ready, true)
  assert.equal(host.getRoute(WORKFLOWS_PATH).path, WORKFLOWS_PATH)

  const noCli = await createHost({ detectCliAgents: () => CLI_MISSING })
  const missing = await noCli.workflows()
  const missingStandard = missing.body.workflows.find((workflow) => workflow.id === DEFAULT_WORKFLOW_ID)
  assert.equal(missingStandard.readiness.ready, false)
  assert.deepEqual(missingStandard.readiness.issues.map((issue) => issue.slot), ['frontend'])
  assert.equal(missingStandard.readiness.issues.some((issue) => issue.slot === 'reviewer'), false)
  const missingMinimaxLead = missing.body.workflows.find((workflow) => workflow.id === 'minimax-lead')
  assert.equal(missingMinimaxLead.readiness.ready, false)
  assert.ok(missingMinimaxLead.readiness.issues.some((issue) => issue.slot === 'manager'))
  const missingVideo = missing.body.workflows.find((workflow) => workflow.id === 'video')
  assert.ok(missingVideo.readiness.issues.some((issue) => issue.slot === 'video'))
  assert.equal(missing.body.agents.find((agent) => agent.id === 'designer').available, false)
})

test('reasoning effort can be tuned per role, persisted, applied to attached sessions, and reset', async () => {
  const store = createMemoryWorkflowStore()
  const host = await createHost({ workflowStore: store })
  const catalog = await host.workflows()
  const initialCommander = catalog.body.efforts.roles.find((role) => role.id === 'commander')
  assert.equal(initialCommander.current, 'max')
  assert.equal(initialCommander.default, 'max')
  assert.deepEqual(initialCommander.options, ['low', 'high', 'max'])
  assert.equal(initialCommander.overridden, false)
  assert.equal(catalog.body.efforts.hasOverrides, false)
  assert.equal(catalog.body.agents.find((agent) => agent.id === 'reviewer').reasoningEffort, 'high')

  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-effort', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await confirmRequirements(agent)
  assert.deepEqual(agent.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })

  let response = await host.workflowAction({ action: 'set-effort', roleId: 'commander', effort: 'low' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'commander').current, 'low')
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'commander').overridden, true)
  assert.equal(response.body.efforts.hasOverrides, true)
  assert.equal(response.body.agents.find((agent) => agent.id === 'commander').reasoningEffort, 'low')
  assert.deepEqual(agent.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'low',
  })
  assert.equal((await host.status()).body.roles.commander.reasoningEffort, 'low')

  response = await host.workflowAction({ action: 'set-effort', roleId: 'designer', effort: 'xhigh' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.agents.find((agent) => agent.id === 'designer').reasoningEffort, 'xhigh')
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'designer').overridden, true)
  response = await host.workflowAction({ action: 'set-effort', roleId: 'reviewer', effort: 'max' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.agents.find((agent) => agent.id === 'reviewer').reasoningEffort, 'max')
  assert.deepEqual(store.snapshot().effortOverrides, { commander: 'low', reviewer: 'max', designer: 'xhigh' })

  let invalid = await host.workflowAction({ action: 'set-effort', roleId: 'commander', effort: 'medium' })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.body.error, 'invalid-effort')
  invalid = await host.workflowAction({ action: 'set-effort', roleId: 'nobody', effort: 'high' })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.body.error, 'invalid-role')

  response = await host.workflowAction({ action: 'set-effort', roleId: 'commander', effort: 'max' })
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'commander').overridden, false)
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'commander').current, 'max')
  response = await host.workflowAction({ action: 'set-effort', roleId: 'reviewer', effort: null })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'reviewer').current, 'high')
  assert.equal(response.body.efforts.roles.find((role) => role.id === 'reviewer').overridden, false)
  assert.deepEqual(store.snapshot().effortOverrides, { designer: 'xhigh' })
  host.dispose()

  const reloaded = await createHost({ workflowStore: store })
  const reloadedCatalog = await reloaded.workflows()
  assert.equal(reloadedCatalog.body.efforts.roles.find((role) => role.id === 'designer').current, 'xhigh')
  assert.equal(reloadedCatalog.body.efforts.hasOverrides, true)
  assert.equal(reloadedCatalog.body.agents.find((agent) => agent.id === 'commander').reasoningEffort, 'max')
  assert.equal(reloadedCatalog.body.agents.find((agent) => agent.id === 'reviewer').reasoningEffort, 'high')
  response = await reloaded.workflowAction({ action: 'reset-effort' })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.efforts.hasOverrides, false)
  assert.equal(response.body.agents.find((agent) => agent.id === 'designer').reasoningEffort, 'high')
  assert.deepEqual(store.snapshot().effortOverrides, {})
})

test('workflow API validates drafts, protects built-ins, previews and resets', async () => {
  const host = await createHost()
  let response = await host.workflowAction({ action: 'apply', workflowId: 'missing' })
  assert.equal(response.statusCode, 404)
  assert.equal(response.body.error, 'workflow-not-found')

  response = await host.workflowAction({ action: 'delete', workflowId: 'standard' })
  assert.equal(response.statusCode, 400)
  assert.equal(response.body.error, 'builtin-read-only')
  response = await host.workflowAction({
    action: 'save',
    workflow: { id: 'standard', name: '覆盖内置', manager: 'commander' },
  })
  assert.equal(response.statusCode, 400)
  assert.equal(response.body.error, 'builtin-read-only')
  response = await host.workflowAction({ action: 'save', workflow: { name: '错误', manager: 'nobody' } })
  assert.equal(response.statusCode, 400)
  assert.equal(response.body.error, 'invalid-workflow')
  response = await host.workflowAction({
    action: 'save',
    workflow: { name: '错误 CLI 主导', manager: 'designer', backend: 'self' },
  })
  assert.equal(response.statusCode, 400)
  assert.match(response.body.message, /总指挥兼任/)
  response = await host.workflowAction({
    action: 'save',
    workflow: { name: '错误需求官', manager: 'commander', requirements: 'designer' },
  })
  assert.equal(response.statusCode, 400)
  assert.match(response.body.message, /DSH 原生模型/)
  response = await host.workflowAction({ action: 'bogus' })
  assert.equal(response.statusCode, 400)
  assert.equal(response.body.error, 'unknown-action')
  response = await host.workflowAction({})
  assert.equal(response.statusCode, 400)

  const beforePreview = (await host.workflows()).body.workflows.length
  const preview = await host.workflowAction({
    action: 'preview',
    workflow: {
      name: '预览样品',
      manager: 'executor',
      requirements: 'self',
      backend: 'self',
      frontend: 'designer',
      reviewer: null,
      video: null,
      parallel: true,
      customPrompt: '优先考虑可访问性。',
    },
  })
  assert.equal(preview.statusCode, 200)
  assert.equal(preview.body.workflow.id, 'preview-draft')
  assert.equal(preview.body.readiness.ready, true)
  assert.match(preview.body.prompts.requirements, /需求澄清官/)
  assert.match(preview.body.prompts.manager, /后端实现由你亲自负责/)
  assert.match(preview.body.prompts.manager, /优先考虑可访问性/)
  assert.equal((await host.workflows()).body.workflows.length, beforePreview)

  const cliPreview = await host.workflowAction({
    action: 'preview',
    workflow: {
      name: 'CLI 主导预览',
      manager: 'designer',
      requirements: null,
      backend: 'executor',
      frontend: null,
      reviewer: null,
      video: null,
      parallel: false,
    },
  })
  assert.equal(cliPreview.statusCode, 200)
  assert.equal(cliPreview.body.readiness.ready, true)
  assert.equal(cliPreview.body.prompts.requirements, null)
  assert.match(cliPreview.body.prompts.manager, /执行主持/)
  assert.match(cliPreview.body.prompts.manager, /MiniMax M4/)
  assert.match(cliPreview.body.prompts.manager, /规划先行/)
  assert.match(cliPreview.body.prompts.manager, /role="manager"/)
  assert.match(cliPreview.body.prompts.manager, /role="executor"/)

  const saved = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: '临时自定义',
      manager: 'commander',
      requirements: null,
      backend: 'self',
      frontend: 'designer',
      reviewer: null,
      video: null,
      parallel: false,
    },
  })
  assert.equal(saved.statusCode, 200)
  const customId = saved.body.savedWorkflowId
  assert.match(customId, /^custom-/)
  assert.equal(saved.body.activeWorkflowId, customId)
  const updated = await host.workflowAction({
    action: 'save',
    workflow: {
      id: customId,
      name: '临时自定义 v2',
      manager: 'commander',
      requirements: null,
      backend: 'self',
      frontend: 'designer',
      reviewer: 'executor',
      video: null,
      parallel: true,
    },
  })
  assert.equal(updated.statusCode, 200)
  assert.equal(updated.body.savedWorkflowId, customId)
  assert.equal(updated.body.workflows.find((workflow) => workflow.id === customId).name, '临时自定义 v2')
  assert.equal(updated.body.activeWorkflowId, customId)
  const deleted = await host.workflowAction({ action: 'delete', workflowId: customId })
  assert.equal(deleted.statusCode, 200)
  assert.equal(deleted.body.activeWorkflowId, DEFAULT_WORKFLOW_ID)
  assert.equal(deleted.body.workflows.some((workflow) => workflow.id === customId), false)
  const reset = await host.workflowAction({ action: 'reset' })
  assert.equal(reset.statusCode, 200)
  assert.equal(reset.body.activeWorkflowId, DEFAULT_WORKFLOW_ID)
  assert.ok(reset.body.workflows.every((workflow) => workflow.builtin))
})

test('a custom workflow survives a host reload and assigns its roles to the next Session', async () => {
  const store = createMemoryWorkflowStore()
  const host = await createHost({ workflowStore: store })
  const saved = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: 'DS 调度实验',
      manager: 'executor',
      requirements: null,
      backend: 'commander',
      frontend: 'designer',
      reviewer: 'executor',
      video: null,
      parallel: false,
      customPrompt: '优先验证数据一致性和可访问性。',
    },
  })
  assert.equal(saved.statusCode, 200)
  const customId = saved.body.savedWorkflowId
  assert.equal(saved.body.workflows.find((workflow) => workflow.id === customId).readiness.ready, true)
  await settlePersistence()
  assert.equal(store.snapshot().activeWorkflowId, customId)
  assert.equal(store.snapshot().customWorkflows[0].name, 'DS 调度实验')
  host.dispose()

  const reloaded = await createHost({ workflowStore: store })
  const catalog = await reloaded.workflows()
  assert.equal(catalog.body.activeWorkflowId, customId)
  assert.ok(catalog.body.workflows.some((workflow) => workflow.id === customId && workflow.name === 'DS 调度实验'))
  const agent = createFakeAgent('session-custom', {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  reloaded.agents.push(agent)
  await reloaded.emit('agent/created', { agent, source: 'startup' })
  assert.deepEqual(agent.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  assert.match(agent.promptText(), /DS 调度实验/)
  assert.match(agent.promptText(), /项目总指挥/)
  assert.match(agent.promptText(), /没有独立的需求澄清阶段/)
  assert.match(agent.promptText(), /关闭了前后端并行启动/)
  assert.match(agent.promptText(), /优先验证数据一致性和可访问性/)
  assert.doesNotMatch(agent.promptText(), /需求澄清官/)
  assert.deepEqual(agent.activeTools(), ['team_delegate'])
  const delegate = activeTool(agent, 'team_delegate')
  assert.deepEqual(delegate.parameters.properties.role.enum, ['executor', 'designer', 'reviewer'])
  const signal = new AbortController().signal
  await delegate.execute({ role: 'executor', description: '后端', task: '实现后端。' }, { agent, signal })
  assert.equal(reloaded.starts.at(-1).provider, 'spawn')
  assert.equal(reloaded.starts.at(-1).agentOptions.provider, 'moonshotai-cn')
  await delegate.execute({ role: 'reviewer', description: '审查', task: '审查实现。' }, { agent, signal })
  assert.equal(reloaded.starts.at(-1).provider, 'spawn')
  assert.equal(reloaded.starts.at(-1).agentOptions.provider, 'deepseek-account')
  await delegate.execute({ role: 'designer', description: '前端', task: '实现页面。' }, { agent, signal })
  assert.equal(reloaded.starts.at(-1).provider, cliProviderName('designer'))
})

test('applying a workflow rebinds blank Sessions but leaves started Sessions on their snapshot', async () => {
  const store = createMemoryWorkflowStore()
  const host = await createHost({ workflowStore: store })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const blank = createFakeAgent('session-blank', baseline)
  const started = createFakeAgent('session-started', baseline)
  host.agents.push(blank, started)
  await host.emit('agent/created', { agent: blank, source: 'startup' })
  await host.emit('agent/created', { agent: started, source: 'startup' })
  await host.emit('agent/inbox/inserted', {
    agent: started,
    message: { source: { kind: 'user' } },
  })
  await settlePersistence()
  assert.match(blank.promptText(), /需求澄清官/)
  assert.match(started.promptText(), /需求澄清官/)

  const applied = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: '直接开工测试',
      manager: 'commander',
      requirements: null,
      backend: 'executor',
      frontend: 'designer',
      reviewer: 'executor',
      video: null,
      parallel: true,
    },
  })
  assert.equal(applied.statusCode, 200)
  const appliedId = applied.body.savedWorkflowId
  await settlePersistence()

  assert.deepEqual(blank.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })
  assert.match(blank.promptText(), /直接开工测试/)
  assert.match(blank.promptText(), /项目总指挥/)
  assert.doesNotMatch(blank.promptText(), /需求澄清官/)
  assert.deepEqual(blank.activeTools(), ['team_delegate'])

  assert.deepEqual(started.selection(), baseline)
  assert.match(started.promptText(), /需求澄清官/)
  assert.deepEqual(started.activeTools().sort(), ['confirm_requirements', 'team_delegate'])
  assert.equal(store.snapshot().sessions['session-blank'].workflow.id, appliedId)
  assert.equal(store.snapshot().sessions['session-started'].workflow.id, 'standard')
})

test('requirements handoff and summary survive a host reload', async () => {
  const store = createMemoryWorkflowStore()
  const first = await createHost({ workflowStore: store })
  const agent = createFakeAgent('session-persisted', {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  first.agents.push(agent)
  await first.emit('agent/created', { agent, source: 'startup' })
  assert.match(agent.promptText(), /需求澄清官/)
  const handoff = await confirmRequirements(agent, '# 需求确认单\n验收：测试通过。')
  assert.equal(handoff.kind, 'requirements-confirmed')
  assert.equal(store.snapshot().sessions['session-persisted'].phase, 'manager')
  assert.equal(store.snapshot().sessions['session-persisted'].requirementsSummary, '# 需求确认单\n验收：测试通过。')
  first.dispose()

  const second = await createHost({ workflowStore: store })
  const resumed = createFakeAgent('session-persisted', {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })
  second.agents.push(resumed)
  await second.emit('agent/inbox/inserted', {
    agent: resumed,
    message: { source: { kind: 'user' } },
  })
  assert.deepEqual(resumed.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })
  assert.match(resumed.promptText(), /项目总指挥/)
  assert.match(resumed.promptText(), /需求确认单摘要/)
  assert.match(resumed.promptText(), /验收：测试通过/)
  assert.equal(resumed.activeTools().includes('confirm_requirements'), false)
  assert.deepEqual(resumed.activeTools(), ['team_delegate'])
  second.dispose()
  assert.deepEqual(resumed.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
})

test('an unavailable requirements agent falls back to a manager-led clarification with a warning', async () => {
  const host = await createHost({ catalog: [CATALOG[1]] })
  const kimi = { provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max' }
  const agent = createFakeAgent('session-fallback', kimi)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  assert.deepEqual(agent.selection(), kimi)
  assert.equal(agent.activeTools().includes('confirm_requirements'), false)
  assert.deepEqual(agent.activeTools(), ['team_delegate'])
  assert.match(agent.promptText(), /负责需求澄清，但该角色当前未就绪/)
  assert.match(agent.promptText(), /项目总指挥/)
})

test('file workflow store writes atomically and reads back the durable state', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'chllm-sota-workflow-'))
  try {
    const store = createFileWorkflowStore(join(directory, 'nested', 'workflows.json'))
    assert.equal(await store.load(), null)
    const value = {
      version: 1,
      activeWorkflowId: 'standard',
      customWorkflows: [{ id: 'custom-test', name: '测试' }],
      sessions: {},
    }
    await store.save(value)
    assert.deepEqual(await store.load(), value)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('DEFAULT_ROLES is immutable configuration', () => {
  assert.equal(Object.isFrozen(DEFAULT_ROLES), true)
  assert.equal(DEFAULT_ROLES.commander.model, 'kimi-k3.1-pro')
  assert.equal(DEFAULT_ROLES.reviewer.cli, 'kimi')
  assert.equal(DEFAULT_ROLES.designer.cli, 'minimax')
})

test('usage normalization accepts DSH and CLI field names and adds disjoint counters', () => {
  assert.deepEqual(normalizeUsage({
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 4, reasoningTokens: 6,
  }), {
    inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 4, reasoningTokens: 6, totalTokens: 154,
  })
  assert.deepEqual(normalizeUsage({
    inputOther: 10, output: 5, inputCacheRead: 3, inputCacheCreation: 2,
  }), {
    inputTokens: 10, outputTokens: 5, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 0, totalTokens: 20,
  })
  assert.equal(normalizeUsage({ foo: 'bar' }), null)
  assert.deepEqual(addUsage({ inputTokens: 2, outputTokens: 1, totalTokens: 3 }, { cacheReadTokens: 4, totalTokens: 4 }), {
    inputTokens: 2, outputTokens: 1, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 7,
  })
})

test('activity ledger persists snapshots, aggregates per model, excludes delegation duplicates, and reconciles interrupted runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chllm-sota-activity-'))
  try {
    let clock = 1_000_000
    const path = join(dir, 'nested', 'activity.jsonl')
    const ledger = new ActivityLog({ path, now: () => clock })
    const commander = ledger.startRecord({
      kind: 'model_call', role: 'commander', model: 'kimi-k3.1-pro', provider: 'moonshotai-cn',
    })
    clock += 500
    ledger.finishRecord(commander.id, {
      status: 'completed',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0, totalTokens: 130 },
    })
    const delegation = ledger.startRecord({
      kind: 'delegation', role: 'executor', model: 'deepseek-flash', provider: 'deepseek-account',
      prompt: '请修改后端并运行测试。', sessionId: 'root-1', parentSessionId: 'root-1',
    })
    clock += 100
    ledger.addUsage(delegation.id, { inputTokens: 40, outputTokens: 10, totalTokens: 50 })
    ledger.finishRecord(delegation.id, { status: 'completed', finishReason: 'completed' })
    const reviewer = ledger.startRecord({
      kind: 'cli_call', role: 'reviewer', model: 'k3.2-flash', prompt: '请审核改动。', transport: 'cli',
      sessionId: 'root-1',
    })
    clock += 250
    ledger.finishRecord(reviewer.id, {
      status: 'failed', error: 'exit 4',
      usage: { inputTokens: 50, outputTokens: 4, cacheReadTokens: 7, totalTokens: 61 },
    })

    const summary = ledger.summary()
    assert.equal(summary.totals.modelCalls, 2) // commander model_call + reviewer cli_call; delegation is not double-counted
    assert.equal(summary.totals.delegations, 1)
    assert.equal(summary.totals.durationMs, 750)
    assert.deepEqual(summary.totals.usage, {
      inputTokens: 150, outputTokens: 24, cacheReadTokens: 17, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 191,
    })
    const kimi = summary.byModel.find((row) => row.model === 'kimi-k3.1-pro')
    assert.equal(kimi.calls, 1)
    assert.equal(kimi.durationMs, 500)
    assert.equal(kimi.usage.totalTokens, 130)
    const review = summary.byModel.find((row) => row.model === 'k3.2-flash')
    assert.deepEqual(review.statuses, { failed: 1 })
    assert.equal(review.durationMs, 250)
    assert.equal(ledger.list({ role: 'executor' })[0].prompt, '请修改后端并运行测试。')
    assert.equal(ledger.list({ kind: 'cli_call' })[0].prompt, '请审核改动。')

    const reloaded = new ActivityLog({ path, now: () => clock + 1000 })
    assert.deepEqual(reloaded.summary().byModel, summary.byModel)
    assert.equal(reloaded.list().length, 3)
    const running = reloaded.startRecord({ kind: 'model_call', role: 'executor', model: 'deepseek-flash' })
    clock += 4000
    const recovered = new ActivityLog({ path, now: () => clock })
    const interrupted = recovered.get(running.id)
    assert.equal(interrupted.status, 'interrupted')
    assert.equal(interrupted.durationMs, 3000)
    assert.match(interrupted.error, /中断/)
    const rawLines = readFileSync(path, 'utf8').trim().split(/\r?\n/)
    assert.ok(rawLines.length >= 8)
    assert.equal(rawLines.at(-1).includes(running.id), true)

    recovered.assignAgentRole('child-x', 'executor')
    assert.equal(recovered.get(running.id).role, 'executor')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH assistant stream records commander call status, token usage, and wall-clock duration', async () => {
  let clock = 2_000_000
  const activity = new ActivityLog({ path: null, now: () => clock })
  const host = await createHost({ activity })
  const agent = createFakeAgent('session-observe', { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' })
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await confirmRequirements(agent)

  await host.emit('agent/assistant-stream', {
    agent,
    frame: { type: 'start', attemptId: 'attempt-1', turn: 1, step: 0, revision: 1 },
  })
  clock += 750
  const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 20, totalTokens: 1900 }
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 0, time: clock, chunk: { type: 'usage', usage } },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 1, time: clock, chunk: { type: 'finish', reason: { kind: 'stop' } } },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'end', attemptId: 'attempt-1', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } },
  })

  let calls = activity.list({ kind: 'model_call', role: 'commander' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].status, 'completed')
  assert.equal(calls[0].model, 'kimi-k3.1-pro')
  assert.equal(calls[0].provider, 'moonshotai-cn')
  assert.equal(calls[0].reasoningEffort, 'max')
  assert.equal(calls[0].durationMs, 750)
  assert.deepEqual(calls[0].usage, {
    inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0, reasoningTokens: 20, totalTokens: 1900,
  })

  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'start', attemptId: 'attempt-2', turn: 2, step: 0, revision: 1 },
  })
  clock += 300
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'attempt-2', revision: 1, index: 0, time: clock, chunk: { type: 'usage', usage: { inputTokens: 50, outputTokens: 0, totalTokens: 50 } } },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'attempt-2', revision: 1, index: 1, time: clock, chunk: { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'TEST' } } } },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'end', attemptId: 'attempt-2', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/attempt', seq: 99 } },
  })
  calls = activity.list({ kind: 'model_call', role: 'commander' })
  assert.equal(calls[0].status, 'failed')
  assert.equal(calls[0].error, 'boom')
  assert.equal(calls[0].finishReason, 'error')
  assert.equal(calls[0].durationMs, 300)
  const summary = (await host.records()).body.summary
  const kimi = summary.byModel.find((row) => row.model === 'kimi-k3.1-pro')
  assert.equal(kimi.calls, 2)
  assert.deepEqual(kimi.statuses, { completed: 1, failed: 1 })
  assert.equal(kimi.durationMs, 1050)
  assert.equal(kimi.usage.totalTokens, 1950)
})

test('native delegation records the exact task prompt and executor tokens without double counting', async () => {
  let clock = 3_000_000
  const activity = new ActivityLog({ path: null, now: () => clock })
  const host = await createHost({ activity, deferResults: true })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const parent = createFakeAgent('session-native-parent', baseline)
  host.agents.push(parent)
  await host.emit('agent/created', { agent: parent, source: 'startup' })
  await confirmRequirements(parent)
  const definition = activeTool(parent, 'team_delegate')
  const result = await definition.execute(
    { role: 'executor', description: '实现后端接口', task: '请实现接口并运行测试，完成后回报 diff 和测试结果。' },
    { agent: parent, signal: new AbortController().signal },
  )
  assert.equal(result.name, 'agent-1')
  const delegation = activity.list({ kind: 'delegation' })[0]
  assert.equal(delegation.role, 'executor')
  assert.equal(delegation.model, 'deepseek-flash')
  assert.equal(delegation.prompt, '请实现接口并运行测试，完成后回报 diff 和测试结果。')
  assert.equal(delegation.status, 'running')
  assert.equal(delegation.agentId, 'child-1')

  const child = createFakeAgent('child-1', baseline)
  child.session.header = { origin: 'subagent', parentSession: 'session-native-parent', delegationDepth: 1 }
  host.agents.push(child)
  clock += 100
  await host.emit('agent/assistant-stream', {
    agent: child, frame: { type: 'start', attemptId: 'exec-attempt-1', turn: 1, step: 0, revision: 1 },
  })
  clock += 400
  await host.emit('agent/assistant-stream', {
    agent: child,
    frame: { type: 'chunk', attemptId: 'exec-attempt-1', revision: 1, index: 0, time: clock, chunk: { type: 'usage', usage: { inputTokens: 300, outputTokens: 80, cacheReadTokens: 200, totalTokens: 580 } } },
  })
  await host.emit('agent/assistant-stream', {
    agent: child, frame: { type: 'chunk', attemptId: 'exec-attempt-1', revision: 1, index: 1, time: clock, chunk: { type: 'finish', reason: { kind: 'tool-calls' } } },
  })
  await host.emit('agent/assistant-stream', {
    agent: child, frame: { type: 'end', attemptId: 'exec-attempt-1', revision: 1, index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } },
  })
  const call = activity.list({ kind: 'model_call', role: 'executor' })[0]
  assert.equal(call.model, 'deepseek-flash')
  assert.equal(call.status, 'completed')
  assert.equal(call.durationMs, 400)
  assert.equal(call.delegationId, delegation.id)
  assert.equal(activity.get(delegation.id).usage.totalTokens, 580)
  assert.equal(activity.get(delegation.id).status, 'running')

  clock += 200
  host.resolveResult('child-1', { output: [{ type: 'text', text: '完成' }], stopReason: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
  const done = activity.get(delegation.id)
  assert.equal(done.status, 'completed')
  assert.equal(done.finishReason, 'completed')
  assert.equal(done.durationMs, 700)
  const summary = (await host.records()).body.summary
  const deepseek = summary.byModel.find((row) => row.model === 'deepseek-flash')
  assert.equal(deepseek.calls, 1)
  assert.equal(deepseek.usage.totalTokens, 580)
  assert.equal(deepseek.durationMs, 400)
  assert.equal(summary.totals.delegations, 1)
})

test('CLI Kimi reviewer token usage is read from the CLI wire log and linked to its recorded prompt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chllm-sota-kimi-wire-'))
  try {
    const kimiHome = join(dir, '.kimi-code')
    const sessionId = 'sess-kimi-1'
    const sessionDir = join(kimiHome, 'sessions', 'workspace-key', sessionId)
    mkdirSync(join(sessionDir, 'agents', 'main'), { recursive: true })
    writeFileSync(join(kimiHome, 'session_index.jsonl'), `${JSON.stringify({ sessionId, sessionDir })}\n`)
    const wire = [
      { type: 'metadata', protocol_version: '1.5' },
      { type: 'usage.record', model: 'kimi-code/k3.2-flash', usage: { inputOther: 100, output: 20, inputCacheRead: 30, inputCacheCreation: 4 } },
      { type: 'usage.record', model: 'kimi-code/k3.2-flash', usage: { inputOther: 10, output: 5, inputCacheRead: 0, inputCacheCreation: 0 } },
    ].map((entry) => JSON.stringify(entry)).join('\n') + '\n'
    writeFileSync(join(sessionDir, 'agents', 'main', 'wire.jsonl'), wire)
    const env = { KIMI_CODE_HOME: kimiHome }
    const readUsage = readKimiUsageByModel(sessionId, env)
    assert.deepEqual(readUsage, {
      usage: { inputTokens: 110, outputTokens: 25, cacheReadTokens: 30, cacheWriteTokens: 4, reasoningTokens: 0, totalTokens: 169 },
      byModel: {
        'kimi-code/k3.2-flash': {
          inputTokens: 110, outputTokens: 25, cacheReadTokens: 30, cacheWriteTokens: 4, reasoningTokens: 0, totalTokens: 169,
        },
      },
    })

    let clock = 4_000_000
    const activity = new ActivityLog({ path: null, now: () => clock })
    const definitions = normalizeRoleDefinitions()
    const task = '审核刚才的实现并说明是否通过。'
    const child = createFakeChild({
      stdout: `${JSON.stringify({ role: 'assistant', content: '审核通过' })}\n${JSON.stringify({ type: 'session.resume_hint', session_id: sessionId })}\n`,
    })
    const run = runCliAgent({
      roleId: 'reviewer', spec: definitions.reviewer, task, cwd: 'D:\\work',
      signal: new AbortController().signal, executable: 'kimi.cmd',
      spawnCommand: () => child, env, timeoutMs: 5000, ledger: activity, parentSessionId: 'root-session-1',
    })
    clock += 1250
    const result = await run.result
    await run.dispose()
    assert.equal(result.stopReason, 'completed')
    const record = activity.list({ kind: 'cli_call' })[0]
    assert.equal(record.role, 'reviewer')
    assert.equal(record.model, 'kimi-code/k3.2-flash')
    assert.equal(record.prompt, task)
    assert.equal(record.status, 'completed')
    assert.equal(record.durationMs, 1250)
    assert.equal(record.sessionId, 'root-session-1')
    assert.equal(record.usage.totalTokens, 169)
    assert.equal(record.usageByModel['kimi-code/k3.2-flash'].inputTokens, 110)
    const summary = activity.summary()
    assert.equal(summary.byModel.find((row) => row.model === 'kimi-code/k3.2-flash').usage.totalTokens, 169)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MiniMax CLI JSON usage is stored as a CLI work record with task prompt and model id', async () => {
  let clock = 5_000_000
  const activity = new ActivityLog({ path: null, now: () => clock })
  const definitions = normalizeRoleDefinitions()
  const task = '完成前端页面并按验收标准检查。'
  const run = runCliAgent({
    roleId: 'designer', spec: definitions.designer, task, cwd: 'D:\\work',
    signal: new AbortController().signal, executable: 'mcode.exe',
    spawnCommand: () => createFakeChild({
      stdout: JSON.stringify({
        schemaVersion: 1, type: 'exec.result', status: 'succeeded', output: '页面完成',
        model: { modelId: 'MiniMax-M4' }, usage: { totalTokens: 150, inputTokens: 120, outputTokens: 30 },
      }),
    }),
    timeoutMs: 5000, ledger: activity, parentSessionId: 'root-designer-1',
  })
  clock += 600
  const result = await run.result
  await run.dispose()
  assert.equal(result.stopReason, 'completed')
  const record = activity.list({ kind: 'cli_call' })[0]
  assert.equal(record.role, 'designer')
  assert.equal(record.model, 'MiniMax-M4')
  assert.equal(record.prompt, task)
  assert.equal(record.status, 'completed')
  assert.equal(record.durationMs, 600)
  assert.deepEqual(record.usage, {
    inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 150,
  })
  assert.equal(activity.summary().byModel.find((row) => row.model === 'MiniMax-M4').calls, 1)
})

test('GET records endpoint exposes per-model summary and prompts with filtering and validation', async () => {
  let clock = 6_000_000
  const activity = new ActivityLog({ path: null, now: () => clock })
  const c = activity.startRecord({ kind: 'model_call', role: 'commander', model: 'kimi-k3.1-pro', provider: 'moonshotai-cn' })
  clock += 100
  activity.finishRecord(c.id, { status: 'completed', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } })
  const r = activity.startRecord({
    kind: 'cli_call', role: 'reviewer', model: 'k3.2-flash', transport: 'cli', prompt: '请审核这次变更。', sessionId: 'root-records',
  })
  clock += 200
  activity.finishRecord(r.id, { status: 'completed', usage: { inputTokens: 20, outputTokens: 3, totalTokens: 23 } })
  const host = await createHost({ activity })

  const all = await host.records()
  assert.equal(all.statusCode, 200)
  assert.equal(all.body.ok, true)
  assert.equal(all.body.storagePath, null)
  assert.equal(all.body.persistenceError, null)
  assert.equal(all.body.totalRecords, 2)
  assert.equal(all.body.records.length, 2)
  assert.equal(all.body.records[0].prompt, '请审核这次变更。')
  const kimi = all.body.summary.byModel.find((row) => row.model === 'kimi-k3.1-pro')
  assert.equal(kimi.durationMs, 100)
  assert.equal(kimi.usage.totalTokens, 12)
  assert.equal(all.body.summary.totals.usage.totalTokens, 35)

  const filtered = await host.records(`${RECORDS_PATH}?role=reviewer&kind=cli_call&status=completed&limit=1`)
  assert.equal(filtered.body.records.length, 1)
  assert.equal(filtered.body.records[0].id, r.id)
  const single = await host.records(`${RECORDS_PATH}?id=${encodeURIComponent(r.id)}`)
  assert.equal(single.body.record.id, r.id)
  const notFound = await host.records(`${RECORDS_PATH}?id=no-such-record`)
  assert.equal(notFound.statusCode, 404)
  const wrongMethod = await host.records(RECORDS_PATH, 'PUT')
  assert.equal(wrongMethod.statusCode, 405)
  const unknownPost = await host.records(RECORDS_PATH, 'POST', { action: 'nope' })
  assert.equal(unknownPost.statusCode, 400)
  assert.equal(unknownPost.body.error, 'unknown-action')
})

test('records DELETE removes one record and clear-history keeps running work across JSONL rewrite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'chllm-records-delete-'))
  const file = join(dir, 'activity.jsonl')
  try {
    const activity = new ActivityLog({ path: file })
    const finished = activity.startRecord({
      kind: 'model_call', role: 'commander', model: 'kimi-k3.1-pro', provider: 'moonshotai-cn',
    })
    activity.finishRecord(finished.id, {
      status: 'completed', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
    })
    const failed = activity.startRecord({
      kind: 'cli_call', role: 'reviewer', model: 'k3.2-flash', transport: 'cli', prompt: '请审核。',
    })
    activity.finishRecord(failed.id, { status: 'failed', error: 'boom' })
    const running = activity.startRecord({
      kind: 'delegation', role: 'executor', transport: 'dsh', model: 'deepseek-flash',
    })
    const host = await createHost({ activity })

    const missingId = await host.records(RECORDS_PATH, 'DELETE')
    assert.equal(missingId.statusCode, 400)
    assert.equal(missingId.body.error, 'missing-record-id')
    const notFound = await host.records(`${RECORDS_PATH}?id=no-such-record`, 'DELETE')
    assert.equal(notFound.statusCode, 404)
    const runningDenied = await host.records(`${RECORDS_PATH}?id=${encodeURIComponent(running.id)}`, 'DELETE')
    assert.equal(runningDenied.statusCode, 409)
    assert.equal(runningDenied.body.error, 'record-running')
    assert.ok(activity.get(running.id))

    const removed = await host.records(`${RECORDS_PATH}?id=${encodeURIComponent(finished.id)}`, 'DELETE')
    assert.equal(removed.statusCode, 200)
    assert.equal(removed.body.deleted, true)
    assert.equal(removed.body.totalRecords, 2)
    assert.equal(removed.body.summary.totals.modelCalls, 1)
    assert.equal(removed.body.summary.byModel.some((row) => row.model === 'kimi-k3.1-pro'), false)
    assert.equal(activity.get(finished.id), null)
    const gone = await host.records(`${RECORDS_PATH}?id=${encodeURIComponent(finished.id)}`)
    assert.equal(gone.statusCode, 404)

    const cleared = await host.records(RECORDS_PATH, 'POST', { action: 'clear-history' })
    assert.equal(cleared.statusCode, 200)
    assert.equal(cleared.body.cleared, 1)
    assert.equal(cleared.body.kept, 1)
    assert.equal(cleared.body.totalRecords, 1)
    assert.equal(cleared.body.summary.totals.modelCalls, 0)
    assert.equal(cleared.body.summary.totals.delegations, 1)
    assert.equal(cleared.body.summary.totals.running, 1)
    assert.equal(activity.get(failed.id), null)
    assert.ok(activity.get(running.id))

    // A fresh reader must see only the kept record: every old snapshot of the
    // deleted ids was removed by the atomic JSONL rewrite, not just hidden.
    const reread = new ActivityLog({ path: file })
    assert.equal(reread.records.size, 1)
    assert.ok(reread.get(running.id))
    assert.equal(reread.get(finished.id), null)
    assert.equal(reread.get(failed.id), null)

    const wrongMethod = await host.records(RECORDS_PATH, 'PUT')
    assert.equal(wrongMethod.statusCode, 405)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CLI install job reports staged progress and respects ready/missing target selection', async () => {
  const calls = []
  const fakeInstaller = async ({ tools, root, onEvent }) => {
    calls.push({ tools, root })
    for (const tool of tools) {
      onEvent({ type: 'tool-start', tool, message: `安装 ${tool}` })
      onEvent({ type: 'tool-progress', tool, message: '下载中 50%', line: '下载中 50%' })
    }
    for (const tool of tools) {
      onEvent({ type: 'tool-complete', tool, path: `C:\\Managed\\cli\\${tool}`, message: '已安装', logTail: 'done' })
    }
    return {
      ok: true,
      results: Object.fromEntries(tools.map((tool) => [tool, { ok: true, path: `C:\\Managed\\cli\\${tool}` }])),
    }
  }
  async function waitJob(host, id) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await host.cliInstallJob(id)
      if (response.body.job && response.body.job.status !== 'running') return response
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error('CLI install job did not finish')
  }

  const missingHost = await createHost({
    detectCliAgents: () => CLI_MISSING,
    cliInstallRoot: 'C:\\Managed\\cli',
    installCliTools: fakeInstaller,
  })
  const started = await missingHost.cliInstallStart({})
  assert.equal(started.statusCode, 202)
  assert.deepEqual(started.body.job.steps.map((step) => step.id), ['kimi', 'minimax'])
  const finished = await waitJob(missingHost, started.body.job.id)
  assert.equal(finished.statusCode, 200)
  assert.equal(finished.body.job.status, 'completed')
  assert.deepEqual(finished.body.job.steps.map((step) => step.status), ['completed', 'completed'])
  assert.equal(finished.body.job.steps[0].path, 'C:\\Managed\\cli\\kimi')
  assert.match(finished.body.job.steps[0].logTail, /下载中 50%|done/)
  assert.deepEqual(calls[0], { tools: ['kimi', 'minimax'], root: 'C:\\Managed\\cli' })

  const unknownTool = await missingHost.cliInstallStart({ tools: ['nope'] })
  assert.equal(unknownTool.statusCode, 400)
  assert.equal(unknownTool.body.error, 'invalid-tools')
  const missingJob = await missingHost.cliInstallJob('cli-install-missing')
  assert.equal(missingJob.statusCode, 404)

  const readyHost = await createHost({
    cliInstallRoot: 'C:\\Managed\\cli',
    installCliTools: fakeInstaller,
  })
  const alreadyReady = await readyHost.cliInstallStart({})
  assert.equal(alreadyReady.statusCode, 400)
  assert.equal(alreadyReady.body.error, 'cli-already-ready')
  const forced = await readyHost.cliInstallStart({ force: true })
  assert.equal(forced.statusCode, 202)
  assert.deepEqual(forced.body.job.steps.map((step) => step.id), ['kimi', 'minimax'])
  const forcedFinished = await waitJob(readyHost, forced.body.job.id)
  assert.equal(forcedFinished.body.job.status, 'completed')
  assert.deepEqual(calls.at(-1), { tools: ['kimi', 'minimax'], root: 'C:\\Managed\\cli' })

  const failingHost = await createHost({
    detectCliAgents: () => CLI_MISSING,
    installCliTools: async ({ tools, onEvent }) => {
      onEvent({ type: 'tool-start', tool: tools[0], message: '安装失败测试' })
      onEvent({ type: 'tool-failed', tool: tools[0], error: '模拟失败', message: 'Kimi Code CLI 安装失败', logTail: 'boom log' })
      return { ok: false, results: { [tools[0]]: { ok: false, error: '模拟失败' } } }
    },
  })
  const failing = await failingHost.cliInstallStart({ tools: ['kimi'] })
  assert.equal(failing.statusCode, 202)
  const failedJob = await waitJob(failingHost, failing.body.job.id)
  assert.equal(failedJob.body.job.status, 'failed')
  assert.equal(failedJob.body.job.steps[0].status, 'failed')
  assert.equal(failedJob.body.job.steps[0].error, '模拟失败')
  assert.equal(failedJob.body.job.error, '模拟失败')
  assert.match(failedJob.body.job.steps[0].logTail, /boom log/)
})

test('session status endpoint reports current, next and upcoming workflow steps', async () => {
  const host = await createHost({ deferResults: true })

  const missing = await host.sessionStatus()
  assert.equal(missing.statusCode, 400)
  assert.equal(missing.body.error, 'missing-session-id')

  const unknown = await host.sessionStatus('session-not-here')
  assert.equal(unknown.statusCode, 200)
  assert.equal(unknown.body.known, false)
  assert.equal(unknown.body.workflow.id, 'standard')
  assert.deepEqual(unknown.body.steps, ['requirements', 'plan', 'build', 'review', 'deliver'])
  assert.equal(unknown.body.step, null)
  assert.equal(unknown.body.nextStep, 'requirements')
  assert.equal(unknown.body.inferred, false)
  assert.equal(unknown.body.stepRunning, false)
  assert.equal(unknown.body.completed, false)

  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-pulse', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  let response = await host.sessionStatus('session-pulse')
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.known, true)
  assert.equal(response.body.managed, true)
  assert.equal(response.body.phase, 'requirements')
  assert.equal(response.body.step, 'requirements')
  assert.equal(response.body.nextStep, 'plan')
  assert.equal(response.body.inferred, false)
  assert.equal(response.body.stepRunning, false)
  assert.equal(response.body.workflow.id, 'standard')

  await confirmRequirements(agent)
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.phase, 'manager')
  assert.equal(response.body.step, 'plan')
  assert.equal(response.body.nextStep, 'build')
  assert.equal(response.body.inferred, true)
  assert.equal(response.body.stepRunning, false)

  const delegate = activeTool(agent, 'team_delegate')
  await delegate.execute(
    { role: 'executor', description: '实现后端接口', task: '请实现后端接口并运行测试。' },
    { agent, signal: new AbortController().signal },
  )
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'build')
  assert.equal(response.body.nextStep, 'review')
  assert.equal(response.body.running, true)
  assert.equal(response.body.stepRunning, true)
  assert.equal(response.body.activity.delegations, 1)

  host.resolveResult('child-1', { output: [{ type: 'text', text: '完成' }], stopReason: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'build')
  assert.equal(response.body.nextStep, 'review')
  assert.equal(response.body.running, false)
  assert.equal(response.body.stepRunning, false)

  // A commander model call during an intermediate stage is lead work, not
  // evidence that the build worker is still running.
  const leadDuringBuild = host.activity.startRecord({
    kind: 'model_call', role: 'commander', model: 'kimi-k3.1-pro', transport: 'dsh',
    sessionId: 'session-pulse',
  })
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'build')
  assert.equal(response.body.nextStep, 'review')
  assert.equal(response.body.running, true)
  assert.equal(response.body.stepRunning, false)
  host.activity.finishRecord(leadDuringBuild.id, { status: 'completed' })
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.running, false)
  assert.equal(response.body.stepRunning, false)

  const review = host.activity.startRecord({
    kind: 'cli_call', role: 'reviewer', model: 'k3.2-flash', transport: 'cli',
    prompt: '请审核实现。', sessionId: 'session-pulse',
  })
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'review')
  assert.equal(response.body.nextStep, 'deliver')
  assert.equal(response.body.running, true)
  assert.equal(response.body.stepRunning, true)

  host.activity.finishRecord(review.id, {
    status: 'completed',
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
  })
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'review')
  assert.equal(response.body.nextStep, 'deliver')
  assert.equal(response.body.running, false)
  assert.equal(response.body.stepRunning, false)
  assert.equal(response.body.completed, false)
  assert.equal(response.body.activity.totalTokens, 120)
  assert.equal(response.body.activity.calls, 2)

  // A fresh root-level lead model call after the last worker completes enters
  // delivery; when it completes without new work the pulse reports completion.
  const deliveryCall = host.activity.startRecord({
    kind: 'model_call', role: 'commander', model: 'kimi-k3.1-pro', transport: 'dsh',
    sessionId: 'session-pulse',
  })
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'deliver')
  assert.equal(response.body.nextStep, null)
  assert.equal(response.body.running, true)
  assert.equal(response.body.stepRunning, true)
  assert.equal(response.body.completed, false)
  host.activity.finishRecord(deliveryCall.id, { status: 'completed' })
  response = await host.sessionStatus('session-pulse')
  assert.equal(response.body.step, 'deliver')
  assert.equal(response.body.nextStep, null)
  assert.equal(response.body.running, false)
  assert.equal(response.body.stepRunning, false)
  assert.equal(response.body.completed, true)
})

test('MiniMax runs stop themselves before the hard deadline and keep usage for timeout diagnostics', async () => {
  const definitions = normalizeRoleDefinitions()
  const withTimeout = buildCliInvocation(definitions.designer, '实现页面', { timeoutMs: 1_800_000 })
  assert.equal(withTimeout.args.at(-2), '--timeout')
  assert.equal(withTimeout.args.at(-1), '1770s')
  const tooShort = buildCliInvocation(definitions.designer, '实现页面', { timeoutMs: 5_000 })
  assert.equal(tooShort.args.includes('--timeout'), false)

  let defaultArgs
  const quickRun = runCliAgent({
    roleId: 'designer',
    spec: definitions.designer,
    task: '实现页面',
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    executable: 'mcode.exe',
    spawnCommand: (_executable, args) => {
      defaultArgs = args
      return createFakeChild({
        stdout: JSON.stringify({ status: 'succeeded', output: '完成' }),
      })
    },
  })
  assert.equal((await quickRun.result).stopReason, 'completed')
  assert.equal(defaultArgs.at(-2), '--timeout')
  assert.equal(defaultArgs.at(-1), '3570s')

  const parsed = parseMinimaxJsonOutput(JSON.stringify({
    status: 'timeout',
    error: { message: 'The run timed out. Increase --timeout or retry.' },
    model: { modelId: 'MiniMax-M4' },
    usage: { inputTokens: 120, outputTokens: 8, totalTokens: 128 },
  }))
  assert.equal(parsed.ok, false)
  assert.equal(parsed.timedOut, true)
  assert.equal(parsed.model, 'MiniMax-M4')
  assert.equal(parsed.usage.totalTokens, 128)

  const activity = new ActivityLog({ path: null })
  let captured
  const child = createFakeChild({
    stdout: JSON.stringify({
      status: 'timeout',
      error: { message: 'The run timed out. Increase --timeout or retry.' },
      model: { modelId: 'MiniMax-M4' },
      usage: { inputTokens: 120, outputTokens: 8, totalTokens: 128 },
    }),
    stderr: 'mcode exec timeout: The run timed out.\n',
    code: 6,
  })
  const run = runCliAgent({
    roleId: 'designer',
    spec: definitions.designer,
    task: '实现页面',
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    executable: 'mcode.exe',
    spawnCommand: (executable, args, options) => {
      captured = { executable, args, options }
      return child
    },
    env: { PATH: 'C:\\Tools' },
    timeoutMs: 1_800_000,
    ledger: activity,
    parentSessionId: 'session-deadline',
  })
  const result = await run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /MiniMax CLI 执行超时/)
  assert.match(result.diagnostic, /内置超时/)
  assert.match(result.diagnostic, /1800 秒/)
  assert.equal(captured.args.at(-2), '--timeout')
  assert.equal(captured.args.at(-1), '1770s')
  assert.equal(captured.options.detached, false)
  const record = activity.get('cli-' + run.id)
  assert.equal(record.status, 'failed')
  assert.equal(record.finishReason, 'timeout')
  assert.equal(record.workerPid, null)
  assert.equal(record.timeoutMs, 1_800_000)
  assert.equal(record.usage.totalTokens, 128)
})

test('a hard CLI timeout reaps the worker and records a timeout; a successful worker records its PID', async () => {
  const definitions = normalizeRoleDefinitions()
  const activity = new ActivityLog({ path: null })
  const hanging = new EventEmitter()
  hanging.stdout = new PassThrough()
  hanging.stderr = new PassThrough()
  hanging.stdin = new PassThrough()
  let killed = 0
  hanging.kill = () => {
    killed += 1
    hanging.emit('close', null, 'SIGTERM')
  }
  const run = runCliAgent({
    roleId: 'designer',
    spec: definitions.designer,
    task: '实现页面',
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    executable: 'mcode.exe',
    spawnCommand: () => hanging,
    timeoutMs: 30,
    ledger: activity,
  })
  const result = await run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /执行超时.*回收其进程树/)
  assert.equal(killed, 1)
  const record = activity.get('cli-' + run.id)
  assert.equal(record.status, 'failed')
  assert.equal(record.finishReason, 'timeout')

  const pidChild = createFakeChild({
    stdout: JSON.stringify({ status: 'succeeded', output: '页面完成', model: { modelId: 'MiniMax-M4' } }),
  })
  pidChild.pid = 43210
  const successful = runCliAgent({
    roleId: 'designer',
    spec: definitions.designer,
    task: '实现页面',
    cwd: 'D:\\work',
    signal: new AbortController().signal,
    executable: 'mcode.cmd',
    spawnCommand: () => pidChild,
    timeoutMs: 5000,
    ledger: activity,
  })
  assert.equal((await successful.result).stopReason, 'completed')
  const successRecord = activity.get('cli-' + successful.id)
  assert.equal(successRecord.workerPid, 43210)
  assert.equal(successRecord.timeoutMs, 5000)
})

test('only new dead MiniMax owner leases are swept after a forced run', () => {
  const root = mkdtempSync(join(tmpdir(), 'chllm-sota-lease-'))
  try {
    const env = { ...process.env, MINIMAX_DATA_DIR: root }
    const leaseDir = join(root, 'v2', 'runtime-owner-leases')
    mkdirSync(leaseDir, { recursive: true })
    const writeLease = (name, pid) => writeFileSync(join(leaseDir, name), JSON.stringify({ schemaVersion: 1, pid }))
    writeLease('preexisting-dead.owner', 999999)
    writeLease('preexisting-live.owner', process.pid)
    const before = snapshotMinimaxOwnerLeases(env)
    assert.equal(before.size, 2)

    writeLease('new-dead.owner', 999998)
    writeLease('new-live.owner', process.pid)
    const removed = cleanupMinimaxStaleOwnerLeases(before, env)
    assert.deepEqual(removed, [join(leaseDir, 'new-dead.owner')])
    assert.equal(existsSync(join(leaseDir, 'new-dead.owner')), false)
    assert.equal(existsSync(join(leaseDir, 'new-live.owner')), true)
    assert.equal(existsSync(join(leaseDir, 'preexisting-dead.owner')), true)
    assert.equal(existsSync(join(leaseDir, 'preexisting-live.owner')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('stale interrupted CLI workers are reaped only when PID, command line and time still match', async () => {
  const activity = new ActivityLog({ path: null })
  const started = new Date().toISOString()
  const add = (workerPid) => {
    const record = activity.startRecord({
      kind: 'cli_call', cli: 'minimax', transport: 'cli', model: 'MiniMax-M4', workerPid, startedAt: started,
    })
    activity.finishRecord(record.id, { status: 'interrupted', error: '上次运行在记录结束前中断。' })
    return record.id
  }
  const matching = add(4321)
  const unrelated = add(4322)
  const staleTime = add(4323)
  const kills = []
  const inspectProcess = async (pid) => {
    const created = new Date(Date.parse(started) + 400).toISOString()
    if (pid === 4321) {
      return {
        pid,
        cmd: 'C:\\Windows\\System32\\cmd.exe /d /s /c "C:\\Tools\\mcode.cmd exec --input - --output-format json"',
        created,
      }
    }
    if (pid === 4322) return { pid, cmd: 'notepad.exe C:\\notes.txt', created }
    return { pid, cmd: 'cmd.exe /c mcode.cmd exec --input -', created: new Date(Date.parse(started) - 3600000).toISOString() }
  }
  const killProcessTree = async (pid) => {
    kills.push(pid)
    return true
  }
  const reaped = await cleanupStaleCliWorkers(activity, { platform: 'win32', inspectProcess, killProcessTree })
  assert.deepEqual(reaped, [4321])
  assert.deepEqual(kills, [4321])
  const updated = activity.get(matching)
  assert.equal(updated.staleWorkerReaped, true)
  assert.match(updated.error, /已回收/)
  assert.equal(activity.get(unrelated).staleWorkerReaped, undefined)
  assert.equal(activity.get(staleTime).staleWorkerReaped, undefined)
  // A second startup sweep must not kill the same interrupted record again.
  assert.deepEqual(
    await cleanupStaleCliWorkers(activity, { platform: 'win32', inspectProcess, killProcessTree }),
    [],
  )
  assert.deepEqual(kills, [4321])
})

test('disabling the bundle aborts any active CLI run instead of leaving it behind', async () => {
  const hanging = new EventEmitter()
  hanging.stdout = new PassThrough()
  hanging.stderr = new PassThrough()
  hanging.stdin = new PassThrough()
  let killed = 0
  hanging.kill = () => {
    killed += 1
    hanging.emit('close', null, 'SIGTERM')
  }
  const host = await createHost({
    cliFindCommand: (command) => (command === 'mcode' ? 'C:\\Tools\\mcode.exe' : 'C:\\Tools\\kimi.cmd'),
    cliSpawnCommand: () => hanging,
  })
  const provider = host.providers.get(cliProviderName('designer'))
  const run = await provider.start({
    prompt: [{ type: 'text', text: '完成页面。' }],
    cwd: 'D:\\work',
    signal: new AbortController().signal,
  })
  host.dispose()
  const result = await run.result
  assert.equal(result.stopReason, 'aborted')
  assert.equal(killed, 1)
  assert.equal(host.providers.size, 0)
})

test('a Session can opt out of collaboration while the bundle stays enabled, and opt back in', async () => {
  const store = createMemoryWorkflowStore()
  const host = await createHost({ workflowStore: store })
  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const agent = createFakeAgent('session-optout', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  assert.match(agent.promptText(), /需求澄清官/)
  let status = (await host.sessionStatus('session-optout')).body
  assert.equal(status.collaborationEnabled, true)
  assert.equal(status.managed, true)
  assert.deepEqual(status.workflows.map((workflow) => workflow.id), [
    'standard', 'ds-lead', 'video', 'minimax-lead',
  ])

  let response = await host.workflowAction({ action: 'set-collaboration', sessionId: 'session-optout', enabled: false })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.collaborationEnabled, false)
  assert.equal(response.body.session.managed, false)
  assert.equal(response.body.session.collaborationEnabled, false)
  assert.equal(agent.promptText(), null)
  assert.deepEqual(agent.activeTools(), [])
  assert.deepEqual(agent.selection(), baseline)
  await settlePersistence()
  assert.equal(store.snapshot().sessions['session-optout'].collaboration, false)

  // Sending a normal prompt must not silently re-enable collaboration.
  await host.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } })
  assert.equal(agent.promptText(), null)
  await settlePersistence()
  assert.equal(store.snapshot().sessions['session-optout'].hasUserInput, true)
  status = (await host.sessionStatus('session-optout')).body
  assert.equal(status.collaborationEnabled, false)
  assert.equal(status.hasUserInput, true)

  // The opt-out survives a host reload.
  const reloaded = await createHost({ workflowStore: store })
  const resumed = createFakeAgent('session-optout', baseline)
  reloaded.agents.push(resumed)
  await reloaded.emit('agent/created', { agent: resumed, source: 'startup' })
  assert.equal(resumed.promptText(), null)
  assert.deepEqual(resumed.activeTools(), [])
  assert.deepEqual(resumed.selection(), baseline)

  response = await reloaded.workflowAction({ action: 'set-collaboration', sessionId: 'session-optout', enabled: true })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.collaborationEnabled, true)
  assert.equal(response.body.attached, true)
  assert.equal(response.body.session.managed, true)
  assert.match(resumed.promptText(), /需求澄清官/)
  assert.deepEqual(resumed.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  await settlePersistence()
  assert.equal('collaboration' in store.snapshot().sessions['session-optout'], false)

  const invalid = await reloaded.workflowAction({ action: 'set-collaboration', sessionId: 'session-optout', enabled: 'yes' })
  assert.equal(invalid.statusCode, 400)
  assert.equal(invalid.body.error, 'invalid-enabled')
  const missing = await reloaded.workflowAction({ action: 'set-collaboration', enabled: false })
  assert.equal(missing.statusCode, 400)
  assert.equal(missing.body.error, 'missing-session-id')
})

test('opting out after handoff restores the user model and opting back in resumes the saved phase', async () => {
  const host = await createHost()
  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const agent = createFakeAgent('session-optout-started', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await host.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } })
  await confirmRequirements(agent)
  assert.match(agent.promptText(), /项目总指挥/)
  assert.equal(agent.activeTools().includes('team_delegate'), true)

  let response = await host.workflowAction({ action: 'set-collaboration', sessionId: 'session-optout-started', enabled: false })
  assert.equal(response.statusCode, 200)
  assert.equal(agent.promptText(), null)
  assert.deepEqual(agent.activeTools(), [])
  assert.deepEqual(agent.selection(), baseline)
  assert.equal(response.body.session.phase, 'manager')
  assert.equal(response.body.session.requirementsOutcome, 'completed')

  response = await host.workflowAction({ action: 'set-collaboration', sessionId: 'session-optout-started', enabled: true })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.session.phase, 'manager')
  assert.equal(response.body.session.requirementsOutcome, 'completed')
  assert.match(agent.promptText(), /项目总指挥/)
  assert.equal(agent.activeTools().includes('team_delegate'), true)
  assert.deepEqual(agent.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })
})

test('the original user model baseline survives a host reload while collaboration stays on', async () => {
  const store = createMemoryWorkflowStore()
  const host = await createHost({ workflowStore: store })
  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const agent = createFakeAgent('session-baseline', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await settlePersistence()
  assert.deepEqual(store.snapshot().sessions['session-baseline'].baseline, baseline)
  host.dispose()

  const reloaded = await createHost({ workflowStore: store })
  const resumed = createFakeAgent('session-baseline', {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })
  reloaded.agents.push(resumed)
  await reloaded.emit('agent/created', { agent: resumed, source: 'startup' })
  assert.match(resumed.promptText(), /需求澄清官/)
  let response = await reloaded.workflowAction({
    action: 'set-collaboration', sessionId: 'session-baseline', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(resumed.selection(), baseline)
  await settlePersistence()
  assert.deepEqual(store.snapshot().sessions['session-baseline'].baseline, baseline)
})

test('a manual model choice after opting out becomes the new restore baseline', async () => {
  const host = await createHost()
  const userU = { provider: 'user-pick', model: 'user-u', reasoningEffort: 'low' }
  const userV = { provider: 'user-pick', model: 'user-v', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-manual-off', userU)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  let response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-off', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(agent.selection(), userU)

  // The user manually switches to a new model while collaboration is off.
  agent.model.select(userV)
  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-off', enabled: true,
  })
  assert.equal(response.statusCode, 200)
  assert.match(agent.promptText(), /需求澄清官/)
  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-off', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(agent.selection(), userV)
  await settlePersistence()
  assert.deepEqual(host.workflowStore.snapshot().sessions['session-manual-off'].baseline, userV)
})

test('a manual model choice during collaboration survives a workflow switch and opt-out', async () => {
  const host = await createHost()
  const userU = { provider: 'user-pick', model: 'user-u', reasoningEffort: 'low' }
  const userV = { provider: 'user-pick', model: 'user-v', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-manual-on', userU)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  assert.match(agent.promptText(), /需求澄清官/)

  // The user manually switches model while the plugin owns the requirements route.
  agent.model.select(userV)
  let response = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-manual-on', workflowId: 'minimax-lead',
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.activeWorkflowId, 'minimax-lead')
  assert.match(agent.promptText(), /执行主持/)
  assert.match(agent.promptText(), /MiniMax M4/)
  assert.deepEqual(agent.selection(), {
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
  await settlePersistence()
  assert.deepEqual(host.workflowStore.snapshot().sessions['session-manual-on'].baseline, userV)

  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-on', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(agent.selection(), userV)
  await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-on', enabled: true,
  })
  await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-on', enabled: false,
  })
  assert.deepEqual(agent.selection(), userV)

  // Manual switch during collaboration with no workflow change keeps V too.
  const second = createFakeAgent('session-manual-direct', userU)
  host.agents.push(second)
  await host.emit('agent/created', { agent: second, source: 'startup' })
  second.model.select(userV)
  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-manual-direct', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  assert.deepEqual(second.selection(), userV)
  await settlePersistence()
  assert.deepEqual(host.workflowStore.snapshot().sessions['session-manual-direct'].baseline, userV)
})

test('selecting a revised built-in replaces a same-id outdated Session snapshot', async () => {
  const currentStandard = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'standard')
  const oldStandard = {
    ...currentStandard,
    reviewer: 'reviewer',
    description: '旧版标准协作（仍由 Kimi K3.2 Flash 审核）',
  }
  const store = createMemoryWorkflowStore({
    version: 1,
    activeWorkflowId: 'standard',
    customWorkflows: [],
    sessions: {
      'session-old-standard': {
        workflow: oldStandard,
        phase: 'manager',
        requirementsOutcome: 'completed',
        hasUserInput: true,
        updatedAt: '2026-12-25T10:00:00.000Z',
      },
    },
  })
  const host = await createHost({ workflowStore: store })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-old-standard', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  // The stored snapshot is intentionally still the old Kimi-review plan.
  assert.match(agent.promptText(), /Kimi K3\.2 Flash/)
  assert.match(agent.promptText(), /旧版标准协作/)

  // Explicitly choosing Standard must adopt the revised plan even though the
  // id is unchanged; otherwise users would stay on the retired Kimi review.
  const response = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-old-standard', workflowId: 'standard',
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.session.workflow.reviewer, 'executor')
  assert.equal(response.body.session.workflow.description, currentStandard.description)
  assert.equal(response.body.session.phase, 'manager')
  assert.equal(response.body.session.requirementsOutcome, 'completed')
  assert.equal(response.body.session.hasUserInput, true)
  assert.match(agent.promptText(), /独立审查 · DeepSeek V4\.1 Flash/)
  assert.doesNotMatch(agent.promptText(), /Kimi K3\.2 Flash/)
  assert.doesNotMatch(agent.promptText(), /旧版标准协作/)
  assert.deepEqual(agent.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })
  const delegate = activeTool(agent, 'team_delegate')
  const review = await delegate.execute(
    { role: 'reviewer', description: '复审', task: '请复核修订后的标准协作。' },
    { agent, signal: new AbortController().signal },
  )
  assert.equal(review.provider, 'deepseek-account')
  assert.equal(host.starts.at(-1).provider, 'spawn')
  assert.equal(host.starts.at(-1).agentOptions.model, 'deepseek-flash')
})

test('switching a started Session to a new workflow ignores the previous plan activity', async () => {
  let clock = Date.now()
  const activity = new ActivityLog({ path: null, now: () => clock })
  const host = await createHost({ activity })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-stale-history', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await host.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } })
  await confirmRequirements(agent)

  // Seed a completed Standard run: build -> review -> final lead call.
  const add = (fields) => {
    const record = activity.startRecord({
      ...fields,
      transport: 'dsh',
      sessionId: 'session-stale-history',
      parentSessionId: 'session-stale-history',
    })
    clock += 100
    activity.finishRecord(record.id, { status: 'completed', finishReason: 'completed' })
    clock += 100
    return record
  }
  add({ kind: 'delegation', role: 'executor', model: 'deepseek-flash', provider: 'deepseek-account', prompt: '旧后端任务' })
  add({ kind: 'delegation', role: 'reviewer', model: 'deepseek-flash', provider: 'deepseek-account', prompt: '旧审查任务' })
  add({ kind: 'model_call', role: 'commander', model: 'kimi-k3.1-pro', provider: 'moonshotai-cn' })
  let status = (await host.sessionStatus('session-stale-history')).body
  assert.equal(status.step, 'deliver')
  assert.equal(status.completed, true)

  // A new plan starts from scratch: none of the old build/review/lead records
  // may make the new workflow look finished before it has done anything.
  const switched = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-stale-history', workflowId: 'minimax-lead',
  })
  assert.equal(switched.statusCode, 200)
  status = (await host.sessionStatus('session-stale-history')).body
  assert.equal(status.workflow.id, 'minimax-lead')
  assert.equal(status.step, 'plan')
  assert.equal(status.nextStep, 'build')
  assert.equal(status.running, false)
  assert.equal(status.completed, false)
  assert.equal(status.activity.records, 0)
  assert.equal(status.activity.calls, 0)

  // Only records from the new run count after the switch.
  clock += 100
  const plan = activity.startRecord({
    kind: 'cli_call', role: 'manager', transport: 'cli', model: 'MiniMax-M4', provider: 'minimax-cli',
    prompt: '请规划新的工作。', sessionId: 'session-stale-history', parentSessionId: 'session-stale-history',
  })
  status = (await host.sessionStatus('session-stale-history')).body
  assert.equal(status.step, 'plan')
  assert.equal(status.nextStep, 'build')
  assert.equal(status.running, true)
  assert.equal(status.stepRunning, true)
  assert.equal(status.activity.calls, 1)
  clock += 100
  activity.finishRecord(plan.id, { status: 'completed' })
  status = (await host.sessionStatus('session-stale-history')).body
  assert.equal(status.step, 'plan')
  assert.equal(status.nextStep, 'build')
  assert.equal(status.running, false)
  assert.equal(status.completed, false)
  assert.equal(status.activity.calls, 1)
})

test('ordinary chat while opted out is logged but does not advance the workflow stage', async () => {
  const activity = new ActivityLog({ path: null })
  const host = await createHost({ activity, deferResults: true })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-ordinary-off', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await host.emit('agent/inbox/inserted', { agent, message: { source: { kind: 'user' } } })
  await confirmRequirements(agent)
  const delegate = activeTool(agent, 'team_delegate')
  await delegate.execute(
    { role: 'executor', description: '实现后端', task: '实现后端并跑测试。' },
    { agent, signal: new AbortController().signal },
  )
  host.resolveResult('child-1', { output: [{ type: 'text', text: '完成' }], stopReason: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
  await delegate.execute(
    { role: 'reviewer', description: '独立审查', task: '审查实现与测试证据。' },
    { agent, signal: new AbortController().signal },
  )
  host.resolveResult('child-2', { output: [{ type: 'text', text: '审查完成' }], stopReason: 'completed' })
  await new Promise((resolve) => setImmediate(resolve))
  let status = (await host.sessionStatus('session-ordinary-off')).body
  assert.equal(status.step, 'review')
  assert.equal(status.nextStep, 'deliver')
  assert.equal(status.completed, false)

  // Turn collaboration off, then hold an ordinary chat turn with the root model.
  let response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-ordinary-off', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'start', attemptId: 'ordinary-1', turn: 1, step: 0, revision: 1 },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'ordinary-1', revision: 1, index: 0, chunk: { type: 'finish', reason: { kind: 'stop' } } },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'end', attemptId: 'ordinary-1', revision: 1, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } },
  })
  const ordinaryRecord = activity.list({ kind: 'model_call' })[0]
  assert.ok(ordinaryRecord)
  assert.equal(ordinaryRecord.role, 'commander')
  assert.equal(ordinaryRecord.workflowRelevant, false)

  // Re-enabling resumes the review stage; the ordinary model call is not
  // mistaken for the lead's final acceptance call.
  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-ordinary-off', enabled: true,
  })
  assert.equal(response.statusCode, 200)
  status = (await host.sessionStatus('session-ordinary-off')).body
  assert.equal(status.phase, 'manager')
  assert.equal(status.step, 'review')
  assert.equal(status.nextStep, 'deliver')
  assert.equal(status.running, false)
  assert.equal(status.completed, false)
  assert.equal(status.activity.records, 2)
})

test('ordinary chat while the lead is temporarily unavailable does not advance the run after reconnecting', async () => {
  const activity = new ActivityLog({ path: null })
  const catalogList = [CATALOG[1]]
  const minimaxLead = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'minimax-lead')
  const store = createMemoryWorkflowStore({
    version: 1,
    activeWorkflowId: 'minimax-lead',
    customWorkflows: [],
    sessions: {
      'session-unreachable': {
        workflow: minimaxLead,
        phase: 'manager',
        requirementsOutcome: 'none',
        hasUserInput: true,
      },
    },
  })
  const build = activity.startRecord({
    kind: 'delegation', role: 'executor', transport: 'dsh', model: 'deepseek-flash',
    provider: 'deepseek-account', prompt: '上一轮的生成任务', sessionId: 'session-unreachable',
    parentSessionId: 'session-unreachable',
  })
  activity.finishRecord(build.id, { status: 'completed', finishReason: 'completed' })
  // Minimal fake catalog only exposes Kimi; MiniMax CLI is ready, but the
  // DeepSeek execution host is missing so the saved workflow cannot attach.
  const host = await createHost({ catalog: catalogList, workflowStore: store, activity })
  const agent = createFakeAgent('session-unreachable', {
    provider: 'user-pick', model: 'user-model', reasoningEffort: 'low',
  })
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  assert.equal(agent.promptText(), null)
  assert.equal((await host.sessionStatus('session-unreachable')).body.managed, false)

  // The user chats normally while collaboration is still nominally on.
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'start', attemptId: 'fallback-chat', turn: 1, step: 0, revision: 1 },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'chunk', attemptId: 'fallback-chat', revision: 1, index: 0, chunk: { type: 'finish', reason: { kind: 'stop' } } },
  })
  await host.emit('agent/assistant-stream', {
    agent, frame: { type: 'end', attemptId: 'fallback-chat', revision: 1, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 1 } },
  })
  const ordinary = activity.list({ kind: 'model_call', role: 'commander' })[0]
  assert.ok(ordinary)
  assert.equal(ordinary.workflowRelevant, false)

  // DeepSeek comes back; explicitly re-enabling attaches the saved workflow.
  catalogList.push(CATALOG[0])
  const response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-unreachable', enabled: true,
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.attached, true)
  assert.match(agent.promptText(), /执行主持/)
  const status = (await host.sessionStatus('session-unreachable')).body
  assert.equal(status.managed, true)
  assert.equal(status.step, 'build')
  assert.equal(status.nextStep, 'deliver')
  assert.equal(status.completed, false)
  assert.equal(status.activity.calls, 0)
})

test('apply and activating save reject workflows whose lead or execution host is not ready', async () => {
  // Kimi is configured, MiniMax CLI is ready, but DeepSeek (the host for
  // MiniMax-led) is missing.
  const host = await createHost({ catalog: [CATALOG[1]] })
  let response = await host.workflowAction({ action: 'apply', workflowId: 'minimax-lead' })
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.error, 'workflow-not-ready')
  assert.match(response.body.message, /执行主持尚未就绪/)
  assert.equal((await host.workflows()).body.activeWorkflowId, 'standard')

  const baseline = { provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max' }
  const blank = createFakeAgent('session-blank-apply', baseline)
  host.agents.push(blank)
  await host.emit('agent/created', { agent: blank, source: 'startup' })
  const beforePrompt = blank.promptText()
  const beforeTools = blank.activeTools().sort()
  assert.match(beforePrompt, /项目总指挥/)
  response = await host.workflowAction({ action: 'apply', workflowId: 'minimax-lead' })
  assert.equal(response.statusCode, 409)
  assert.equal(blank.promptText(), beforePrompt)
  assert.deepEqual(blank.activeTools().sort(), beforeTools)

  // Saving an unready CLI-led workflow with activate:true must not persist it.
  response = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: '不可用 CLI 主导', manager: 'designer', requirements: null,
      backend: 'executor', frontend: null, reviewer: null, video: null, parallel: false,
    },
  })
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.error, 'workflow-not-ready')
  assert.match(response.body.message, /执行主持尚未就绪/)
  let catalog = await host.workflows()
  assert.equal(catalog.body.workflows.some((workflow) => workflow.name === '不可用 CLI 主导'), false)
  assert.equal(catalog.body.activeWorkflowId, 'standard')

  // Saving it inactive is fine; applying it still requires the host.
  response = await host.workflowAction({
    action: 'save',
    activate: false,
    workflow: {
      name: '暂不激活的 CLI 主导', manager: 'designer', requirements: null,
      backend: 'executor', frontend: null, reviewer: null, video: null, parallel: false,
    },
  })
  assert.equal(response.statusCode, 200)
  catalog = await host.workflows()
  assert.equal(catalog.body.activeWorkflowId, 'standard')
  const savedId = response.body.savedWorkflowId
  response = await host.workflowAction({ action: 'apply', workflowId: savedId })
  assert.equal(response.statusCode, 409)
  assert.match(response.body.message, /执行主持尚未就绪/)

  // No model routes at all: even Standard's manager is not ready to apply.
  const noLeads = await createHost({ catalog: [] })
  response = await noLeads.workflowAction({ action: 'apply', workflowId: 'standard' })
  assert.equal(response.statusCode, 409)
  assert.equal(response.body.error, 'workflow-not-ready')
  assert.match(response.body.message, /总指挥尚未就绪/)
})

test('blank sessions refresh an outdated built-in snapshot and applying rebinds them', async () => {
  const currentStandard = BUILTIN_WORKFLOWS.find((workflow) => workflow.id === 'standard')
  const oldStandard = { ...currentStandard, reviewer: 'reviewer', description: '旧版空白会话的标准协作' }
  const oldDirect = { ...currentStandard, id: 'direct', name: '直接开工', requirements: null, description: '已移除的旧内置' }
  const store = createMemoryWorkflowStore({
    version: 1,
    activeWorkflowId: 'standard',
    customWorkflows: [],
    sessions: {
      'session-old-blank': {
        workflow: oldStandard,
        phase: 'requirements',
        requirementsOutcome: 'pending',
        hasUserInput: false,
      },
      'session-old-removed-blank': {
        workflow: oldDirect,
        phase: 'manager',
        requirementsOutcome: 'none',
        hasUserInput: false,
      },
      'session-old-fallback-blank': {
        workflow: oldStandard,
        phase: 'manager',
        requirementsOutcome: 'unavailable',
        hasUserInput: false,
      },
    },
  })
  const host = await createHost({ workflowStore: store })
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const blank = createFakeAgent('session-old-blank', baseline)
  const removed = createFakeAgent('session-old-removed-blank', baseline)
  const fallbackBlank = createFakeAgent('session-old-fallback-blank', baseline)
  host.agents.push(blank, removed, fallbackBlank)
  await host.emit('agent/created', { agent: blank, source: 'startup' })
  await host.emit('agent/created', { agent: removed, source: 'startup' })
  await host.emit('agent/created', { agent: fallbackBlank, source: 'startup' })

  // The blank old Standard already uses the revised preset on startup.
  assert.equal((await host.sessionStatus('session-old-blank')).body.workflow.reviewer, 'executor')
  await confirmRequirements(blank)
  assert.match(blank.promptText(), /独立审查 · DeepSeek V4\.1 Flash/)
  assert.doesNotMatch(blank.promptText(), /Kimi K3\.2 Flash/)
  assert.doesNotMatch(blank.promptText(), /旧版空白会话/)
  // A blank session that had fallen back to manager mode before DeepSeek was
  // configured is also treated as untouched and re-enters requirements.
  const fallbackStatus = (await host.sessionStatus('session-old-fallback-blank')).body
  assert.equal(fallbackStatus.workflow.id, 'standard')
  assert.equal(fallbackStatus.workflow.reviewer, 'executor')
  assert.equal(fallbackStatus.phase, 'requirements')
  assert.match(fallbackBlank.promptText(), /需求澄清官/)

  // Old removed built-ins still attach while active, but applying Standard
  // re-binds every blank Session to the new default.
  assert.match(removed.promptText(), /项目总指挥/)
  assert.match(removed.promptText(), /已移除的旧内置/)
  const applied = await host.workflowAction({ action: 'apply', workflowId: 'standard' })
  assert.equal(applied.statusCode, 200)
  const removedStatus = (await host.sessionStatus('session-old-removed-blank')).body
  assert.equal(removedStatus.workflow.id, 'standard')
  assert.equal(removedStatus.workflow.reviewer, 'executor')
  assert.equal(removedStatus.phase, 'requirements')
  assert.match(removed.promptText(), /需求澄清官/)
  assert.deepEqual(removed.activeTools().sort(), ['confirm_requirements', 'team_delegate'])
  // Blank sessions remain attached; none were lost to a failed ensure.
  assert.equal((await host.sessionStatus('session-old-removed-blank')).body.managed, true)
  assert.equal((await host.sessionStatus('session-old-blank')).body.managed, true)
  assert.equal((await host.sessionStatus('session-old-fallback-blank')).body.managed, true)
})

test('saving or deleting an active CLI-led workflow without a usable lead keeps blank Sessions attached', async () => {
  let cliState = CLI_READY
  const host = await createHost({
    catalog: [CATALOG[0]],
    detectCliAgents: () => cliState,
  })
  const saved = await host.workflowAction({
    action: 'save',
    activate: true,
    workflow: {
      name: 'CLI 主导临时', manager: 'designer', requirements: null,
      backend: 'executor', frontend: null, reviewer: null, video: null, parallel: false,
    },
  })
  assert.equal(saved.statusCode, 200)
  const customId = saved.body.savedWorkflowId
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const blank = createFakeAgent('session-cli-reattach', baseline)
  host.agents.push(blank)
  await host.emit('agent/created', { agent: blank, source: 'startup' })
  assert.match(blank.promptText(), /执行主持/)
  assert.equal((await host.sessionStatus('session-cli-reattach')).body.managed, true)

  // The MiniMax CLI goes away while this custom workflow is active. Saving
  // edits without explicit activate:true must still succeed and must not
  // detach the blank Session (it has no new usable workflow to bind to).
  cliState = CLI_MISSING
  let response = await host.workflowAction({
    action: 'save',
    workflow: {
      id: customId,
      name: 'CLI 主导临时（改名）', manager: 'designer', requirements: null,
      backend: 'executor', frontend: null, reviewer: null, video: null, parallel: false,
    },
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.activeWorkflowId, customId)
  assert.equal(response.body.workflows.find((workflow) => workflow.id === customId).name, 'CLI 主导临时（改名）')
  assert.match(blank.promptText(), /执行主持/)
  assert.deepEqual(blank.activeTools(), ['team_delegate'])
  assert.equal((await host.sessionStatus('session-cli-reattach')).body.managed, true)

  // Deleting it falls back to Standard, whose manager (Kimi) is also missing
  // here. The blank Session stays on its existing snapshot instead of being
  // disposed and left unmanaged.
  response = await host.workflowAction({ action: 'delete', workflowId: customId })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.activeWorkflowId, 'standard')
  assert.match(blank.promptText(), /执行主持/)
  assert.deepEqual(blank.activeTools(), ['team_delegate'])
  const status = (await host.sessionStatus('session-cli-reattach')).body
  assert.equal(status.managed, true)
  assert.equal(status.known, true)
})

test('a failed enable save rolls back the attachment and keeps the Session opted out', async () => {
  let data = null
  let failSaves = 0
  const store = {
    async load() { return data ? JSON.parse(JSON.stringify(data)) : null },
    async save(next) {
      if (failSaves > 0) {
        failSaves -= 1
        throw new Error('disk full')
      }
      data = JSON.parse(JSON.stringify(next))
    },
    snapshot() { return data ? JSON.parse(JSON.stringify(data)) : null },
  }
  const host = await createHost({ workflowStore: store })
  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const agent = createFakeAgent('session-save-fail', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  await settlePersistence()

  let response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-save-fail', enabled: false,
  })
  assert.equal(response.statusCode, 200)
  await settlePersistence()
  assert.equal(store.snapshot().sessions['session-save-fail'].collaboration, false)

  failSaves = 2
  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-save-fail', enabled: true,
  })
  assert.equal(response.statusCode, 500)
  assert.equal(response.body.error, 'collaboration-save-failed')
  assert.equal(agent.promptText(), null)
  assert.deepEqual(agent.activeTools(), [])
  assert.deepEqual(agent.selection(), baseline)
  const status = (await host.sessionStatus('session-save-fail')).body
  assert.equal(status.collaborationEnabled, false)
  assert.equal(status.managed, false)
  await settlePersistence()
  assert.equal(store.snapshot().sessions['session-save-fail'].collaboration, false)
})

test('the composer quick picker switches the current Session and the default for blank Sessions', async () => {
  const host = await createHost()
  const quickSaved = await host.workflowAction({
    action: 'save',
    workflow: {
      name: '快捷直开测试',
      manager: 'commander',
      requirements: null,
      backend: 'executor',
      frontend: 'designer',
      reviewer: 'executor',
      video: null,
      parallel: true,
    },
  })
  assert.equal(quickSaved.statusCode, 200)
  const quickId = quickSaved.body.savedWorkflowId
  const baseline = { provider: 'user-pick', model: 'user-model', reasoningEffort: 'low' }
  const blank = createFakeAgent('session-quick-blank', baseline)
  const started = createFakeAgent('session-quick-started', baseline)
  const otherBlank = createFakeAgent('session-quick-other-blank', baseline)
  host.agents.push(blank, started, otherBlank)
  for (const agent of [blank, started, otherBlank]) {
    await host.emit('agent/created', { agent, source: 'startup' })
  }
  await host.emit('agent/inbox/inserted', { agent: started, message: { source: { kind: 'user' } } })
  await confirmRequirements(started)
  assert.match(started.promptText(), /项目总指挥/)

  // Switching a started Session to a no-requirements workflow reattaches the
  // new team in manager mode without asking for a fresh requirements handoff.
  let response = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-quick-started', workflowId: quickId,
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.activeWorkflowId, quickId)
  assert.equal(response.body.workflowId, quickId)
  assert.equal(response.body.session.workflow.id, quickId)
  assert.equal(response.body.session.phase, 'manager')
  assert.equal(response.body.session.requirementsOutcome, 'none')
  assert.equal(response.body.session.collaborationEnabled, true)
  assert.match(started.promptText(), /项目总指挥/)
  assert.deepEqual(started.activeTools(), ['team_delegate'])
  assert.deepEqual(started.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })

  // Blank Sessions follow the new default; the explicit current-Session
  // switch above preserved the original user model as the restoration target.
  for (const agent of [blank, otherBlank]) {
    assert.match(agent.promptText(), /项目总指挥/)
    assert.deepEqual(agent.activeTools(), ['team_delegate'])
    assert.deepEqual(agent.selection(), {
      provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
    })
  }
  // A blank Session can be switched to a requirements-first workflow before
  // any user input; other blank Sessions follow the new default too.
  response = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-quick-blank', workflowId: 'standard',
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.activeWorkflowId, 'standard')
  assert.equal(response.body.session.phase, 'requirements')
  assert.match(blank.promptText(), /需求澄清官/)
  assert.ok(blank.activeTools().includes('confirm_requirements'))
  assert.ok(blank.activeTools().includes('team_delegate'))
  assert.match(otherBlank.promptText(), /需求澄清官/)
  assert.ok(otherBlank.activeTools().includes('confirm_requirements'))
  // The already-started Session keeps its own no-requirements workflow snapshot.
  assert.match(started.promptText(), /项目总指挥/)
  assert.equal(storeSessionWorkflowId(host, 'session-quick-started'), quickId)
  await host.workflowAction({ action: 'set-collaboration', sessionId: 'session-quick-started', enabled: false })
  assert.deepEqual(started.selection(), baseline)

  // Choosing while collaboration is off updates the workflow selection and
  // default but keeps the Session opted out until it is enabled.
  response = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-quick-started', workflowId: 'standard',
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.session.collaborationEnabled, false)
  assert.equal(response.body.session.workflow.id, 'standard')
  assert.equal(response.body.session.managed, false)
  assert.equal(started.promptText(), null)
  assert.deepEqual(started.selection(), baseline)

  response = await host.workflowAction({
    action: 'set-collaboration', sessionId: 'session-quick-started', enabled: true,
  })
  assert.equal(response.statusCode, 200)
  assert.equal(response.body.session.workflow.id, 'standard')
  assert.equal(response.body.session.phase, 'manager')
  assert.match(started.promptText(), /项目总指挥/)
  assert.deepEqual(started.selection(), {
    provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max',
  })

  assert.match(blank.promptText(), /需求澄清官/)
  assert.equal((await host.sessionStatus('session-quick-blank')).body.workflow.id, 'standard')

  const invalid = await host.workflowAction({
    action: 'select-workflow', sessionId: 'session-quick-blank', workflowId: 'missing-workflow',
  })
  assert.equal(invalid.statusCode, 404)
  assert.equal(invalid.body.error, 'workflow-not-found')
  const missingSession = await host.workflowAction({
    action: 'select-workflow', workflowId: quickId,
  })
  assert.equal(missingSession.statusCode, 400)
  assert.equal(missingSession.body.error, 'missing-session-id')
})

function storeSessionWorkflowId(host, sessionId) {
  return host.workflowStore.snapshot().sessions[sessionId]?.workflow?.id
}
