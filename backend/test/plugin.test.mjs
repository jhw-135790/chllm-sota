import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_ROLES,
  INITIALIZE_PATH,
  STATUS_PATH,
  apply,
  buildCommanderPrompt,
  detectLocalEnvironment,
  discoverCatalog,
  isOrdinaryRootAgent,
  normalizeRoleDefinitions,
  resolveRoles,
} from '../../frontend/index.js'

const CATALOG = [
  { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] },
  { id: 'moonshotai-cn', name: 'Moonshot AI CN', models: [
    { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' },
    { id: 'kimi-k3.2-flash', name: 'Kimi K3.2 Flash' },
  ] },
  { id: 'minimax-cn', name: 'MiniMax CN', models: [{ id: 'MiniMax-M4', name: 'MiniMax M4' }] },
]

function createFakeAgent(id, baseline) {
  let selection = baseline
  const events = []
  const tools = []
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
          return () => events.push(['section-dispose', section.name])
        },
      },
      tools: {
        register: (definition) => {
          tools.push(definition)
          events.push(['tool', definition.name])
          return () => events.push(['tool-dispose', definition.name])
        },
      },
    },
    events,
    tools,
    selection: () => selection,
  }
  return agent
}

async function createHost(catalog = CATALOG, options = {}) {
  const handlers = new Map()
  const cleanup = []
  const agents = []
  const starts = []
  const routes = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {
      listProviders: () => catalog.map(({ id, name }) => ({ id, name })),
      listModels: async (id) => catalog.find((provider) => provider.id === id)?.models ?? [],
    },
    agents: { list: () => agents },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }) },
    subagents: {
      startActivation: async (request) => {
        starts.push(request)
        return { name: request.name || 'agent-1' }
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
  await apply(ctx, {}, options)

  async function emit(name, payload) {
    for (const fn of handlers.get(name) ?? []) await fn(payload)
  }
  async function request(path, method = 'GET') {
    const route = routes.get(path)
    if (!route) throw new Error(`missing route ${path}`)
    let body
    let statusCode
    await route.handler(
      { method },
      {
        writeHead: (code) => { statusCode = code },
        end: (text) => { body = text },
      },
    )
    return { statusCode, body: JSON.parse(body) }
  }
  async function status() {
    return request(STATUS_PATH, 'GET')
  }
  async function initialize(method = 'POST') {
    return request(INITIALIZE_PATH, method)
  }
  function dispose() {
    for (const fn of cleanup.reverse()) fn()
  }
  return {
    ctx,
    agents,
    starts,
    emit,
    status,
    initialize,
    dispose,
    getRoute: (path = STATUS_PATH) => routes.get(path),
  }
}

test('role table maps the requested five roles to the right models', async () => {
  const definitions = normalizeRoleDefinitions()
  assert.deepEqual(Object.keys(definitions), ['commander', 'reviewer', 'executor', 'designer', 'video'])
  const catalog = await discoverCatalog({
    listProviders: () => CATALOG,
    listModels: async (id) => CATALOG.find((row) => row.id === id).models,
  })
  const roles = resolveRoles(definitions, catalog)
  assert.equal(roles.commander.provider, 'moonshotai-cn')
  assert.equal(roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(roles.reviewer.model, 'kimi-k3.2-flash')
  assert.equal(roles.executor.provider, 'deepseek-account')
  assert.equal(roles.executor.model, 'deepseek-flash')
  assert.equal(roles.designer.provider, 'minimax-cn')
  assert.equal(roles.video.provider, 'minimax-cn')
  assert.equal(roles.video.model, 'MiniMax-M4')
  assert.ok(Object.values(roles).every((role) => role.available))
  assert.match(buildCommanderPrompt(definitions, roles), /Kimi K3\.2 Flash/)
  assert.match(buildCommanderPrompt(definitions, roles), /generate_image/)
})

test('custom provider ids and missing reviewer model are reported truthfully', async () => {
  const definitions = normalizeRoleDefinitions()
  const catalog = [
    { id: 'kimi-custom', name: 'Kimi relay', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
    { id: 'deepseek-account', name: 'DeepSeek', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] },
  ]
  const roles = resolveRoles(definitions, catalog)
  assert.equal(roles.commander.available, true)
  assert.equal(roles.commander.provider, 'kimi-custom')
  assert.equal(roles.reviewer.available, false)
  assert.equal(roles.reviewer.id, 'reviewer')
  assert.match(roles.reviewer.reason, /kimi-k3\.2-flash/)
  assert.equal(roles.designer.available, false)
})

test('root detection excludes subagent and forked sessions', () => {
  assert.equal(isOrdinaryRootAgent({ session: { header: {} } }), true)
  assert.equal(isOrdinaryRootAgent({ session: { header: { origin: 'subagent', delegationDepth: 1 } } }), false)
  assert.equal(isOrdinaryRootAgent({ session: { header: { origin: 'side', parentSession: 'parent' } } }), false)
  assert.equal(isOrdinaryRootAgent({ session: { header: { parentSession: 'parent' } } }), false)
})

test('enabling routes a fresh root Session to Kimi and adds commander capabilities', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-root', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  assert.deepEqual(agent.selection(), {
    provider: 'moonshotai-cn',
    model: 'kimi-k3.1-pro',
    reasoningEffort: 'max',
  })
  assert.ok(agent.events.some(([kind, value]) => kind === 'section' && value.name === 'chllm-sota:commander'))
  const tool = agent.events.find(([kind, value]) => kind === 'tool' && value === 'team_delegate')
  assert.ok(tool)
  // The commander keeps the ordinary harness tools; the plugin only adds one.
  const registered = agent.events.filter(([kind]) => kind === 'tool')
  assert.deepEqual(registered.map(([, name]) => name), ['team_delegate'])

  const definition = agent.tools[0]
  assert.equal(definition.name, 'team_delegate')
  const result = await definition.execute(
    { role: 'executor', description: '实现后端接口', task: '# 任务\n实现后端接口并通过测试。' },
    { agent, signal: new AbortController().signal },
  )
  assert.deepEqual(result, {
    kind: 'activation',
    name: 'agent-1',
    role: 'executor',
    provider: 'deepseek-account',
    model: 'deepseek-flash',
  })
  assert.equal(host.starts.length, 1)
  assert.deepEqual(host.starts[0].prompt, [{ type: 'text', text: '# 任务\n实现后端接口并通过测试。' }])
  assert.equal(host.starts[0].provider, 'spawn')
  assert.equal(host.starts[0].parent, agent)
  assert.equal(host.starts[0].delivery, 'parent')
  assert.equal(host.starts[0].maxDepth, 1)
  assert.deepEqual(host.starts[0].agentOptions, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
  await assert.rejects(
    () => definition.execute(
      { role: 'reviewer', description: '审核', task: '审核任务' },
      { agent: { ...agent, session: { header: { origin: 'subagent', delegationDepth: 1 } } }, signal: new AbortController().signal },
    ),
    /只能由顶层总指挥会话调用/,
  )
  assert.equal(host.starts.length, 1)
})

test('status endpoint reports live routes and installed image/video tools', async () => {
  const host = await createHost()
  const { statusCode, body } = await host.status()
  assert.equal(statusCode, 200)
  assert.equal(body.ok, true)
  assert.equal(body.plugin, '@local/chllm-sota')
  assert.equal(body.roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(body.roles.reviewer.model, 'kimi-k3.2-flash')
  assert.equal(body.roles.executor.model, 'deepseek-flash')
  assert.equal(body.integrations.imageGen.available, true)
  assert.deepEqual(body.integrations.imageGen.tools, ['generate_image', 'edit_image'])
  assert.equal(body.integrations.videoTools.available, true)
  assert.equal(host.getRoute().path, STATUS_PATH)
})

test('initialize endpoint reports local Kimi and MiniMax client installation', async () => {
  let calls = 0
  const host = await createHost(CATALOG, {
    detectLocalEnvironment: async () => {
      calls += 1
      return {
        platform: 'win32',
        supported: true,
        clients: {
          kimi: {
            installed: true,
            running: false,
            installPath: 'C:\\Kimi\\Kimi.exe',
            version: '3.2.35.60',
            sources: ['start-menu', 'registry'],
          },
          minimax: {
            installed: false,
            running: false,
            installPath: null,
            version: null,
            sources: [],
          },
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
  assert.equal(calls, 1)
  assert.match(body.updatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(host.getRoute(INITIALIZE_PATH).path, INITIALIZE_PATH)
})

test('initialize endpoint rejects non-POST requests and reports probe failures', async () => {
  const host = await createHost(CATALOG, {
    detectLocalEnvironment: async () => {
      throw new Error('probe down')
    },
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

test('local environment detection normalizes probe evidence and unsupported platforms', async () => {
  const windows = await detectLocalEnvironment({
    platform: 'win32',
    runWindowsProbe: async () => ({
      clients: {
        kimi: {
          installed: true,
          running: true,
          installPath: 'C:\\Kimi\\Kimi.exe',
          version: '3.2.35.60',
          sources: ['process', 42],
        },
        minimax: {
          installed: false,
          running: false,
          installPath: '',
          version: '',
          sources: 'not-an-array',
        },
      },
    }),
  })
  assert.equal(windows.supported, true)
  assert.deepEqual(windows.clients.kimi, {
    installed: true,
    running: true,
    installPath: 'C:\\Kimi\\Kimi.exe',
    version: '3.2.35.60',
    sources: ['process'],
  })
  assert.deepEqual(windows.clients.minimax, {
    installed: false,
    running: false,
    installPath: null,
    version: null,
    sources: [],
  })

  const unsupported = await detectLocalEnvironment({ platform: 'linux' })
  assert.equal(unsupported.supported, false)
  assert.equal(unsupported.clients.kimi.installed, null)
  assert.equal(unsupported.clients.minimax.installed, null)
  await assert.rejects(
    () => detectLocalEnvironment({ platform: 'win32', runWindowsProbe: async () => ({}) }),
    /格式无效/,
  )
})

test('user input in an existing root Session is routed too; disabling restores the previous model', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const existing = createFakeAgent('session-existing', baseline)
  host.agents.push(existing)
  await host.emit('agent/inbox/inserted', {
    agent: existing,
    message: { source: { kind: 'user' } },
  })
  assert.equal(existing.selection().provider, 'moonshotai-cn')
  assert.equal(existing.selection().model, 'kimi-k3.1-pro')

  // Child Sessions never receive the commander model override.
  const child = createFakeAgent('session-child', baseline)
  child.session.header = { origin: 'subagent', parentSession: 'session-existing', delegationDepth: 1 }
  host.agents.push(child)
  await host.emit('agent/inbox/inserted', { agent: child, message: { source: { kind: 'user' } } })
  assert.deepEqual(child.selection(), baseline)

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
})

test('a resumed Session still on the commander route restores the DSH default on disable', async () => {
  const host = await createHost()
  const kimi = { provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max' }
  const resumed = createFakeAgent('session-resumed', kimi)
  host.agents.push(resumed)
  await host.emit('agent/inbox/inserted', { agent: resumed, message: { source: { kind: 'user' } } })
  assert.deepEqual(resumed.selection(), kimi)
  host.dispose()
  assert.deepEqual(resumed.selection(), {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
  })
})

test('DEFAULT_ROLES is immutable configuration', () => {
  assert.equal(Object.isFrozen(DEFAULT_ROLES), true)
  assert.equal(DEFAULT_ROLES.commander.model, 'kimi-k3.1-pro')
})
