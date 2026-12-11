// 使用本机 DSH 的真实 profile、工具注册器及执行器。临时 profile 无需模型或账户。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const anchor = process.env.DSH_TEST_INSTALL
const project = fileURLToPath(new URL('../', import.meta.url))

function modelCall(mode, name, args) {
  const request = mode === 'ptc'
    ? { description: '验证受管工具调用', code: 'return await tools[' + JSON.stringify(name) + '](' + JSON.stringify(args) + ')' }
    : args
  return { type: 'tool-call', id: crypto.randomUUID(), name: mode === 'ptc' ? 'run_code' : name, arguments: JSON.stringify(request) }
}

for (const mode of ['native', 'ptc']) {
  test(`DSH ${mode} 隔离、中文工具契约与真实调用`, { skip: !anchor && '需指定 DSH_TEST_INSTALL' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'fish-host-'))
    const savedHome = process.env.DSH_HOME
    const savedTelemetry = process.env.DSH_TELEMETRY_DISABLED
    process.env.DSH_HOME = home
    process.env.DSH_TELEMETRY_DISABLED = '1'
    t.after(async () => {
      if (savedHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedHome
      if (savedTelemetry === undefined) delete process.env.DSH_TELEMETRY_DISABLED
      else process.env.DSH_TELEMETRY_DISABLED = savedTelemetry
      await rm(home, { recursive: true, force: true })
    })
    const require = createRequire(resolve(anchor))
    const { loadLayeredEnv } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')))
    const { runProfile } = await import(pathToFileURL(join(dirname(resolve(anchor)), 'lib/profile-boot.js')))
    const dir = join(home, 'profiles', 'fish-check')
    await mkdir(join(dir, 'node_modules', '@local'), { recursive: true })
    await symlink(project, join(dir, 'node_modules', '@local', 'dsh-fish-school'), 'dir')
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-fish-check', private: true, dependencies: { '@local/dsh-fish-school': 'link:' + project },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-fish-school'] } },
    }))
    await writeFile(join(dir, 'cordis.patch.yml'), [
      '- insert:', '    - id: agent-preset-registry', "      name: '@deepseek-ai/dsh-agent-preset-registry'",
      '      config:', '        default: fish-commander',
      '    - id: ordinary-preset', "      name: '@deepseek-ai/dsh-agent-preset'",
      '      config:', '        id: ordinary', '        plugins: []',
      '- id: credentials', '  disabled: true', '- id: authorization', '  disabled: true',
      '- id: deepseek-account', '  disabled: true',
      '- id: tool-executor-native', `  disabled: ${mode === 'ptc'}`,
      '- id: tool-executor-ptc', `  disabled: ${mode === 'native'}`,
    ].join('\n'))
    const { ctx } = await runProfile({ profile: 'fish-check', args: [], patchFiles: [], environment: loadLayeredEnv('fish-check', home) })
    try {
      const roles = await ctx.agentPresets.list()
      for (const role of roles) assert.equal(role.broken, undefined, role.id + ' ' + role.broken)
      const handles = []
      const open = async preset => {
        const handle = await ctx.agents.create({ sessionId: crypto.randomUUID(), meta: { cwd: home }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset) } })
        handles.push(handle)
        return handle.agent
      }
      const signal = AbortSignal.timeout(15000)
      const admission = agent => ctx.tools.resolve({ agent, modelSelection: { provider: 'offline', model: 'offline' }, signal })
      const names = async agent => {
        const set = await admission(agent)
        try { return ctx.tools.schemas(agent, set).map(tool => tool.name) } finally { set.dispose() }
      }
      const execute = async (agent, name, args) => {
        const set = await admission(agent)
        try {
          const call = modelCall(mode, name, args)
          const { results } = await ctx.tools.execute({ agent, toolSet: set, calls: [call], signal })
          return results[0].result
        } finally { set.dispose() }
      }
      try {
        const root = await open('fish-commander')
        const scout = await open('fish-scout')
        const ordinary = await open('ordinary')
        const builder = await open('fish-builder')
        assert((await names(ordinary)).includes('bash'))
        assert(!(await names(ordinary)).some(name => name.startsWith('fish_')))
        const rootNames = await names(root)
        assert(rootNames.includes('fish_guide') && rootNames.includes('read'))
        for (const name of ['bash', 'write', 'terminal_open', 'workflow', 'subagent', 'interrupt_agent', 'fish_report']) assert(!rootNames.includes(name), name)
        const scoutNames = await names(scout)
        assert(scoutNames.includes('fish_probe') && scoutNames.includes('read'))
        for (const name of ['bash', 'write', 'fish_deploy', 'fish_crew', 'fish_plan', 'list_agents']) assert(!scoutNames.includes(name), name)
        assert((await names(builder)).includes('write'))
        const schema = ctx.tools.schemas(root).find(item => item.name === 'fish_deploy')
        assert.equal(schema.parameters.type, 'object')
        assert(schema.parameters.properties.fish.items.required.includes('objective'))
        assert.match(schema.parameters.properties.fish.items.properties.required_actions.description, /所需操作/)
        const getTool = ctx.tools.get('fish_deploy', root)
        assert.match(getTool.presentCall({ fish: [{ preset: 'fish-scout', objective: '核对' }] }).title, /派发任务/)
        const late = ctx.tools.register({ name: 'global_fixture', description: '测试全局工具', parameters: { type: 'object' },
          output: { schema: { type: 'boolean' }, render: () => [] }, async execute() { return true } })
        assert((await names(ordinary)).includes('global_fixture'))
        assert(!(await names(root)).includes('global_fixture'))
        assert(!(await names(scout)).includes('global_fixture'))
        late()
        await ctx.fishSchool.savePreset({ id: 'readonly-copy', persona: '只读核对资料。', base: 'fish-scout' })
        const custom = await open('fish-readonly-copy')
        const customNames = await names(custom)
        assert(customNames.includes('fish_probe') && customNames.includes('read') && !customNames.includes('write') && !customNames.includes('bash'))
        const result = await execute(root, 'fish_catalog', { focus: 'presets' })
        assert(!result.isError, JSON.stringify(result.content))
        assert.match(JSON.stringify(result.content), /fish-scout/)
        const denied = await execute(root, 'bash', { command: 'pwd' })
        assert(denied.isError, '不可见工具必须同时阻止执行')
        const probe = await execute(scout, 'fish_probe', { paths: ['profiles'] })
        assert(!probe.isError, JSON.stringify(probe.content))
        assert.match(JSON.stringify(probe.content), /directory/)
        const ledger = await ctx.fishSchool.ledgerForRootId(scout.id)
        const task = ledger.createTask({ parentSessionId: root.id, depth: 1, delegation: { max_children: 1, allowed_presets: ['fish-builder'] } })
        ledger.updateTask(task.taskId, { childSessionId: scout.id })
        assert((await names(scout)).includes('fish_deploy'))
        assert(!(await names(builder)).includes('fish_deploy'))
        await ctx.agentPresets.select(ordinary, 'fish-commander')
        assert(!(await names(ordinary)).includes('bash'))
        await ctx.agentPresets.select(ordinary, 'ordinary')
        assert((await names(ordinary)).includes('bash'))
        assert(!(await names(ordinary)).includes('fish_deploy'))
        const { LlmAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')))
        const requests = []
        const script = [
          ['fish_probe', { paths: ['profiles'] }],
          ['fish_probe', {}],
          ['fish_report', { outcome: 'done', summary: '已核实临时目录', evidence_refs: ['profiles'] }],
        ]
        class LocalWorker extends LlmAdapter {
          async *stream(options) {
            const step = script[requests.length]
            requests.push(options)
            const block = step ? modelCall(mode, ...step) : { type: 'text', text: '已交回执。' }
            yield { type: 'block-start', index: 0, blockType: block.type }
            if (step) yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
            else yield { type: 'text-delta', index: 0, text: block.text }
            yield { type: 'block-end', index: 0, block }
            yield { type: 'finish', reason: { kind: step ? 'tool-calls' : 'stop' } }
          }
        }
        const unregister = ctx.llm.registerAdapter(['fish-offline'], new LocalWorker())
        try {
          const brief = { contract_version: 3, preset: 'fish-scout', objective: '验证临时目录', request_key: 'offline',
            required_actions: ['probe', 'report'], limits: { tool_calls: 1 }, model: 'fish-offline/scripted' }
          const rejected = await execute(root, 'fish_deploy', { fish: [{ ...brief, required_actions: ['exec'] }] })
          assert.match(JSON.stringify(rejected.content), /缺少所需操作/)
          const deployed = await execute(root, 'fish_deploy', { fish: [brief] })
          assert.match(JSON.stringify(deployed.content), /task-1/, JSON.stringify(deployed.content))
          let view = await ctx.fishSchool.crew(root)
          const deadline = Date.now() + 12000
          while (view.tasks[0]?.active && Date.now() < deadline) {
            view = await ctx.fishSchool.crew(root, { wait: true, since_revision: view.revision, focus: ['task-1'], timeout_ms: 500 })
          }
          assert.equal(view.tasks[0]?.status, 'done', JSON.stringify(view))
          assert.equal(view.tasks[0]?.active, false)
          assert.equal(view.tasks[0]?.receipt.source, 'reported')
          assert.equal(view.tasks[0]?.usage.tool_calls, 1)
          assert.equal(requests.length, 4)
          assert.match(JSON.stringify(requests[2].messages), /预算已用完/)
          if (mode === 'ptc') {
            assert.deepEqual(requests[0].tools.map(tool => tool.name), ['run_code'])
            const prompt = JSON.stringify(requests[0].messages[0])
            assert.match(prompt, /只读查看工作目录/)
            assert.doesNotMatch(prompt, /fish_preset_save:/)
          }
        } finally { unregister() }
        await ledger.flush()
      } finally {
        for (const handle of handles.reverse()) await handle.dispose()
      }
    } finally { await ctx.fiber.dispose() }
  })
}
