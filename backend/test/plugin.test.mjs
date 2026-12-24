import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

import {
  DEFAULT_ROLES,
  INITIALIZE_PATH,
  STATUS_PATH,
  apply,
  buildCliInvocation,
  buildCommanderPrompt,
  cliProviderName,
  detectCliAgents,
  detectLocalEnvironment,
  findExecutable,
  isOrdinaryRootAgent,
  normalizeRoleDefinitions,
  parseKimiStreamOutput,
  parseMinimaxJsonOutput,
  resolveRoles,
  runCliAgent,
} from '../../frontend/index.js'

const CATALOG = [
  { id: 'deepseek-account', name: 'DeepSeek Account', models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash' }] },
  { id: 'moonshotai-cn', name: 'Moonshot AI CN', models: [{ id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro' }] },
]

const CLI_READY = {
  kimi: { command: 'kimi', available: true, path: 'C:\\Tools\\kimi.cmd' },
  minimax: { command: 'mcode', available: true, path: 'C:\\Tools\\mcode.exe' },
}

const CLI_MISSING = {
  kimi: { command: 'kimi', available: false, path: null },
  minimax: { command: 'mcode', available: false, path: null },
}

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

async function createHost(options = {}) {
  const handlers = new Map()
  const cleanup = []
  const agents = []
  const starts = []
  const routes = new Map()
  const providers = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    llm: {
      listProviders: () => CATALOG.map(({ id, name }) => ({ id, name })),
      listModels: async (id) => CATALOG.find((provider) => provider.id === id)?.models ?? [],
    },
    agents: { list: () => agents },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }) },
    subagents: {
      registerProvider: (provider) => {
        if (providers.has(provider.name)) throw new Error(`duplicate test provider ${provider.name}`)
        providers.set(provider.name, provider)
        return () => providers.delete(provider.name)
      },
      startActivation: async (request) => {
        starts.push(request)
        return { name: request.name || `agent-${starts.length}` }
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
  await apply(ctx, {}, { detectCliAgents: () => CLI_READY, ...options })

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
    providers,
    emit,
    status,
    initialize,
    dispose,
    getRoute: (path = STATUS_PATH) => routes.get(path),
  }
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
  assert.equal(definitions.reviewer.cliModel, 'k3.2-flash')
  assert.equal(definitions.designer.cli, 'minimax')
  assert.equal(definitions.video.cli, 'minimax')

  const roles = resolveRoles(definitions, CATALOG, CLI_READY)
  assert.equal(roles.commander.provider, 'moonshotai-cn')
  assert.equal(roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(roles.executor.provider, 'deepseek-account')
  assert.equal(roles.executor.model, 'deepseek-flash')
  assert.equal(roles.reviewer.available, true)
  assert.equal(roles.reviewer.transport, 'cli')
  assert.equal(roles.reviewer.command, 'kimi')
  assert.equal(roles.reviewer.model, 'k3.2-flash')
  assert.equal(roles.reviewer.subagentProvider, cliProviderName('reviewer'))
  assert.equal(roles.designer.transport, 'cli')
  assert.equal(roles.designer.command, 'mcode')
  assert.equal(roles.designer.providerName, 'MiniMax Code CLI')
  assert.equal(roles.designer.model, 'cli-default')
  assert.equal(roles.video.available, true)
  assert.ok(Object.values(roles).every((role) => role.available))
  const prompt = buildCommanderPrompt(definitions, roles)
  assert.match(prompt, /Kimi K3\.2 Flash/)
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

test('findExecutable and detectCliAgents read PATH and PATHEXT without running a shell', () => {
  const present = new Set(['C:\\Bin\\kimi.cmd', 'C:\\Tools\\mcode.exe'])
  const env = { PATH: 'C:\\Windows;C:\\Bin; C:\\Tools ', PATHEXT: '.EXE;.CMD' }
  const exists = (path) => present.has(path)
  assert.equal(findExecutable('kimi', { platform: 'win32', env, exists }), 'C:\\Bin\\kimi.cmd')
  assert.equal(findExecutable('mcode', { platform: 'win32', env, exists }), 'C:\\Tools\\mcode.exe')
  assert.equal(findExecutable('missing', { platform: 'win32', env, exists }), null)
  assert.equal(findExecutable('C:\\Bin\\kimi.cmd', { platform: 'win32', env, exists }), 'C:\\Bin\\kimi.cmd')
  assert.deepEqual(detectCliAgents({ platform: 'win32', env, exists }), {
    kimi: { command: 'kimi', available: true, path: 'C:\\Bin\\kimi.cmd' },
    minimax: { command: 'mcode', available: true, path: 'C:\\Tools\\mcode.exe' },
  })
  assert.deepEqual(detectCliAgents({ platform: 'win32', env: { PATH: '' }, exists: () => false }), CLI_MISSING)
})

test('CLI commands follow the documented non-interactive Kimi and MiniMax invocations', () => {
  const definitions = normalizeRoleDefinitions()
  const kimi = buildCliInvocation(definitions.reviewer, '# 审核任务\n请审核改动。')
  assert.equal(kimi.outputKind, 'kimi-stream-json')
  assert.deepEqual(kimi.args, ['--model', 'k3.2-flash', '--prompt', '--stdin', '--output-format', 'stream-json'])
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
  assert.deepEqual(minimax, { ok: true, text: '页面已经实现。', model: 'MiniMax-M4' })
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
  assert.equal(captured.args[1], 'k3.2-flash')
  assert.equal(captured.options.cwd, 'D:\\work')
  assert.equal(captured.options.stdio[0], 'pipe')
  assert.equal(stdin, '请检查这份改动。')
  assert.match(run.id, /^[0-9a-f-]{36}$/)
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

test('enabling routes a fresh root Session to Kimi and registers all three CLI providers', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-root', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })

  assert.deepEqual(agent.selection(), { provider: 'moonshotai-cn', model: 'kimi-k3.1-pro', reasoningEffort: 'max' })
  assert.ok(agent.events.some(([kind, value]) => kind === 'section' && value.name === 'chllm-sota:commander'))
  assert.deepEqual(agent.events.filter(([kind]) => kind === 'tool').map(([, name]) => name), ['team_delegate'])
  assert.deepEqual([...host.providers.keys()].sort(), [
    cliProviderName('designer'), cliProviderName('reviewer'), cliProviderName('video'),
  ].sort())
  assert.equal(host.providers.get(cliProviderName('reviewer')).inheritsParentContext, false)
  assert.deepEqual(host.providers.get(cliProviderName('reviewer')).capabilities, {
    agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false,
  })

  const definition = agent.tools[0]
  const result = await definition.execute(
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

test('team_delegate sends reviewer and MiniMax tasks to their CLI subagent providers without DSH model options', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-cli', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  const definition = agent.tools[0]
  const signal = new AbortController().signal

  const reviewer = await definition.execute(
    { role: 'reviewer', description: '审核接口', task: '审核这份实现并给出结论。', name: 'reviewer-1' },
    { agent, signal },
  )
  assert.deepEqual(reviewer, {
    kind: 'activation', name: 'reviewer-1', role: 'reviewer', provider: 'kimi-cli', model: 'k3.2-flash',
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
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const agent = createFakeAgent('session-cli-missing', baseline)
  host.agents.push(agent)
  await host.emit('agent/created', { agent, source: 'startup' })
  const definition = agent.tools[0]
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
  assert.equal(body.version, '0.3.0')
  assert.equal(body.roles.commander.model, 'kimi-k3.1-pro')
  assert.equal(body.roles.executor.model, 'deepseek-flash')
  assert.equal(body.roles.reviewer.transport, 'cli')
  assert.equal(body.roles.reviewer.model, 'k3.2-flash')
  assert.equal(body.roles.designer.transport, 'cli')
  assert.equal(body.roles.designer.command, 'mcode')
  assert.equal(body.cli.kimi.available, true)
  assert.equal(body.cli.minimax.command, 'mcode')
  assert.equal(body.integrations.imageGen.available, true)
  assert.deepEqual(body.integrations.imageGen.tools, ['generate_image', 'edit_image'])
  assert.equal(body.integrations.videoTools.available, true)
  assert.equal(host.getRoute().path, STATUS_PATH)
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

test('user input in an existing root Session is routed too; disabling restores the previous model', async () => {
  const host = await createHost()
  const baseline = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' }
  const existing = createFakeAgent('session-existing', baseline)
  host.agents.push(existing)
  await host.emit('agent/inbox/inserted', { agent: existing, message: { source: { kind: 'user' } } })
  assert.equal(existing.selection().provider, 'moonshotai-cn')
  assert.equal(existing.selection().model, 'kimi-k3.1-pro')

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
  assert.equal(host.providers.size, 0)
  assert.equal(host.getRoute(STATUS_PATH), undefined)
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
    provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high',
  })
})

test('DEFAULT_ROLES is immutable configuration', () => {
  assert.equal(Object.isFrozen(DEFAULT_ROLES), true)
  assert.equal(DEFAULT_ROLES.commander.model, 'kimi-k3.1-pro')
  assert.equal(DEFAULT_ROLES.reviewer.cli, 'kimi')
  assert.equal(DEFAULT_ROLES.designer.cli, 'minimax')
})
