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

function modelCall(name, args) {
  return { type: 'tool-call', id: crypto.randomUUID(), name, arguments: JSON.stringify(args) }
}

test('DSH 0.3 Native 隔离、派发回执与 PTC 预设', { skip: !anchor && '需指定 DSH_TEST_INSTALL' }, async t => {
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
    const signal = AbortSignal.timeout(45000)
    const { projectToolSchema } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools')))
    const { ToolStep } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-tools/pipeline')))
    const schemas = agent => ctx.tools.getAll(agent).map(tool => projectToolSchema(tool, false))
    const names = agent => ctx.tools.getAll(agent).map(tool => tool.name)
    const execute = async (agent, name, args) => {
      const toolStep = ToolStep.capture(ctx.tools, agent)
      const { results } = await ctx.tools.execute({ agent, toolStep, calls: [modelCall(name, args)], signal })
      return results[0].result
    }
    try {
      const root = await open('fish-commander')
      const scout = await open('fish-scout')
      const ordinary = await open('ordinary')
      const builder = await open('fish-builder')
      const scoutPrompt = await ctx.systemPrompt.assemble({ scope: scout })
      assert.equal(scoutPrompt.sections.length, 1, '鱼群 persona 应使用 complete 模式，只有自身区段')
      assert(scoutPrompt.contexts.every(context => context.text === ''), '鱼群会话不应注入有内容的 runtime context')
      assert.match(scoutPrompt.sections[0].text, /只读侦察/)
      assert.match(scoutPrompt.sections[0].text, /只用中文思考/)
      const rootPrompt = await ctx.systemPrompt.assemble({ scope: root })
      assert.equal(rootPrompt.sections.length, 1, '主控 persona 也应使用 complete 模式')
      assert.match(rootPrompt.sections[0].text, /鱼群主控/)
      assert.match(rootPrompt.sections[0].text, /只用中文思考/)
      const promptRead = rootPrompt.tools.find(tool => tool.name === 'read')
      assert.match(promptRead?.description ?? '', /读取/, '系统提示词中的鱼群工具也应为中文克隆')
      assert(names(ordinary).includes('bash'))
      assert(!names(ordinary).some(name => name.startsWith('fish_')))
      await assert.rejects(() => ctx.agentPresets.select(ordinary, 'fish-scene-builder'), /直接选择/)
      const rootNames = names(root)
      assert(rootNames.includes('fish_guide') && rootNames.includes('read'))
      for (const name of ['fish_accept', 'fish_findings', 'fish_amend', 'fish_close']) assert(rootNames.includes(name), name)
      for (const name of ['bash', 'write', 'terminal_open', 'workflow', 'subagent', 'interrupt_agent', 'fish_report']) assert(!rootNames.includes(name), name)
      const scoutNames = names(scout)
      assert(scoutNames.includes('fish_probe') && scoutNames.includes('read'))
      for (const name of ['bash', 'write', 'fish_deploy', 'fish_crew', 'fish_plan', 'fish_accept', 'fish_amend', 'fish_close', 'list_agents']) assert(!scoutNames.includes(name), name)
      const builderNames = names(builder)
      assert(builderNames.includes('write') && builderNames.includes('bash') && builderNames.includes('fish_report') && builderNames.includes('fish_findings'))
      for (const tool of schemas(builder).filter(item => item.name.startsWith('fish_'))) {
        assert.match(tool.description ?? '', /[\u4e00-\u9fff]/, `${tool.name} description`)
      }
      for (const name of ['fish_deploy', 'fish_crew', 'fish_accept', 'fish_amend', 'fish_close']) assert(!builderNames.includes(name), name)
      const rootSchemas = schemas(root)
      for (const tool of rootSchemas.filter(item => item.name.startsWith('fish_'))) {
        assert.match(tool.description ?? '', /[\u4e00-\u9fff]/, `${tool.name} description`)
        for (const [key, property] of Object.entries(tool.parameters?.properties ?? {})) {
          if (property?.description !== undefined) assert.match(property.description, /[\u4e00-\u9fff]/, `${tool.name}.${key} description`)
        }
      }
      const clonedRead = rootSchemas.find(item => item.name === 'read')
      assert.match(clonedRead?.description ?? '', /读取/, '鱼群 read 应使用中文克隆定义')
      assert.match(clonedRead?.parameters?.properties?.file_path?.description ?? '', /文件/, 'read.file_path 说明应为中文')
      const ordinaryRead = schemas(ordinary).find(item => item.name === 'read')
      assert.notEqual(ordinaryRead?.description, clonedRead?.description, '标准会话应保留官方定义')
      const builderSchemas = schemas(builder)
      for (const schema of builderSchemas) assert.match(schema.description ?? '', /[\u4e00-\u9fff]/, `${schema.name} description`)
      const clonedBash = builderSchemas.find(item => item.name === 'bash')
      assert.match(clonedBash?.description ?? '', /bash/, '鱼群 bash 应使用中文克隆定义')
      assert.match(clonedBash?.parameters?.properties?.command?.description ?? '', /命令/, 'bash.command 说明应为中文')
      const clonedReadResult = await execute(root, 'read', { file_path: join(home, 'profiles', 'fish-check', 'package.json') })
      assert(!clonedReadResult.isError, JSON.stringify(clonedReadResult.content))
      assert.match(JSON.stringify(clonedReadResult.content), /dsh-profile-fish-check/)
      const crewSchema = schemas(root).find(item => item.name === 'fish_crew')
      assert(crewSchema.parameters.properties.until.enum.includes('settled'))
      const deploySchema = schemas(root).find(item => item.name === 'fish_deploy')
      assert.equal(deploySchema.parameters.properties.dry_run.type, 'boolean')
      const acceptSchema = schemas(root).find(item => item.name === 'fish_accept')
      assert(acceptSchema.parameters.properties.verdict.enum.includes('pass'))
      const ordinaryFish = await execute(ordinary, 'fish_catalog', { focus: 'presets' })
      assert(ordinaryFish.isError, '普通预设不能调用鱼群工具')
      const schema = schemas(root).find(item => item.name === 'fish_deploy')
      assert.equal(schema.parameters.type, 'object')
      assert(schema.parameters.properties.fish.items.required.includes('objective'))
      assert.match(schema.parameters.properties.fish.items.properties.required_actions.description, /所需操作/)
      const getTool = ctx.tools.get('fish_deploy', root)
      assert.match(getTool.presentCall({ fish: [{ preset: 'fish-scout', objective: '核对' }] }).title, /派发任务/)
      const late = ctx.tools.register({ name: 'global_fixture', description: '测试全局工具', parameters: { type: 'object' },
        output: { schema: { type: 'boolean' }, render: () => [] }, async execute() { return true } })
      assert(names(ordinary).includes('global_fixture'))
      assert(!names(root).includes('global_fixture'))
      assert(!names(scout).includes('global_fixture'))
      late()
      await ctx.fishSchool.savePreset({ id: 'readonly-copy', persona: '只读核对资料。', base: 'fish-scout' })
      const custom = await open('fish-readonly-copy')
      const customNames = names(custom)
      assert(customNames.includes('fish_probe') && customNames.includes('read') && !customNames.includes('write') && !customNames.includes('bash'))
      const result = await execute(root, 'fish_catalog', { focus: 'presets' })
      assert(!result.isError, JSON.stringify(result.content))
      assert.match(JSON.stringify(result.content), /fish-scout/)
      const denied = await execute(root, 'bash', { command: 'pwd' })
      assert(denied.isError, '不可见工具必须同时阻止执行')
      const probe = await execute(scout, 'fish_probe', { paths: ['profiles'] })
      assert(!probe.isError, JSON.stringify(probe.content))
      assert.match(JSON.stringify(probe.content), /directory/)
      // PTC 预设需要独立的工具目录。模型只能直接看到 run_code，内层只能看到本角色允许的工具。
      const variant = await ctx.fishSchool.ptcVariant('fish-scout', scoutNames)
      const ptcScout = await open(variant.id)
      assert.deepEqual(names(ptcScout), ['run_code'])
      assert.match(schemas(ptcScout)[0].parameters.properties.code.description, /TypeScript/)
      assert.match(schemas(ptcScout)[0].description, /PTC 模式/)
      assert((await execute(ptcScout, 'fish_probe', {})).isError)
      const resultPtc = await execute(ptcScout, 'run_code', {
        description: '验证受管工具隔离与调用',
        code: 'inspect({ probe: await tools.fish_probe({ paths: ["profiles"] }), write: typeof tools.write, bash: typeof tools.bash, delegate: typeof tools.fish_deploy, read: typeof tools.read })',
      })
      const ptcText = resultPtc.content.map(block => block.text).join(' ')
      assert(!resultPtc.isError, ptcText)
      assert.match(ptcText, /directory/)
      for (const name of ['write', 'bash', 'delegate']) assert.match(ptcText, new RegExp(name + '.{0,8}undefined'))
      assert.match(ptcText, /read.{0,8}function/)
      assert(!names(ordinary).includes('run_code'))
      const ledger = await ctx.fishSchool.ledgerForRootId(scout.id)
      const task = ledger.createTask({ parentSessionId: root.id, depth: 1, delegation: { max_children: 1, allowed_presets: ['fish-builder'] } })
      ledger.updateTask(task.taskId, { childSessionId: scout.id })
      assert(names(scout).includes('fish_deploy'))
      assert(!names(builder).includes('fish_deploy'))
      await ctx.agentPresets.select(ordinary, 'fish-commander')
      assert(!names(ordinary).includes('bash'))
      await ctx.agentPresets.select(ordinary, 'ordinary')
      assert(names(ordinary).includes('bash'))
      assert(!names(ordinary).includes('fish_deploy'))
      const { LlmAdapter } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')))
      const requests = []
      const script = [
        ['fish_probe', { paths: ['profiles'] }],
        ['fish_probe', {}],
        ['fish_report', { outcome: 'done', summary: '已核实临时目录', evidence_refs: ['profiles'] }],
        ['run_code', {
          description: '在程序中确认权限并交回回执',
          code: 'if (typeof tools.fish_deploy !== "undefined") throw new Error("未授权派工"); await tools.fish_report({ outcome: "done", summary: "已验证 PTC 权限" })',
        }],
      ]
      class LocalWorker extends LlmAdapter {
        async *stream(options) {
          const step = script[requests.length]
          requests.push(options)
          const block = step ? modelCall(...step) : { type: 'text', text: '已交回执。' }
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
          required_actions: ['probe', 'report'], limits: { wall_minutes: 10 }, model: 'fish-offline/scripted' }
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
        assert.equal(view.tasks[0]?.usage.tool_calls, 2, '两次 probe 都应被放行并计量，不再有工具额度拦截')
        assert.equal(requests.length, 3, '最终回执应结束本轮，不再产生收尾文本步')
        assert.match(JSON.stringify(requests[2].messages), /fish_probe|参数|错误/)
        {
          const auto = await execute(root, 'fish_deploy', { fish: [{
            contract_version: 3, preset: 'fish-builder', objective: '实现复杂模块并运行验证', request_key: 'ptc-auto',
            required_actions: ['exec', 'write', 'report'], write_scope: ['out/'], read_scope: ['package.json'], acceptance: ['产物存在'],
            limits: { wall_minutes: 40 }, model: 'fish-offline/scripted',
          }] })
          assert.match(JSON.stringify(auto.content), /task-2/, JSON.stringify(auto.content))
          const snapshot = await ctx.fishSchool.crew(root, { snapshot: true })
          const complex = snapshot.tasks.find(task => task.task_id === 'task-2')
          assert.equal(complex?.executor, 'ptc', JSON.stringify(snapshot))
          assert.match(complex?.execution_preset ?? '', /fish-builder-ptc/)
          const hidden = await execute(root, 'fish_catalog', { focus: 'presets' })
          assert.doesNotMatch(JSON.stringify(hidden.content), /fish-builder-ptc/)
          const ledger = await ctx.fishSchool.ledgerForRootId(root.id)
          const record = ledger.task('task-2')
          const childAgent = ctx.agents.list().find(agent => agent.session.id === record.childSessionId)
          assert(childAgent !== undefined, 'PTC 子代理应已创建')
          const ptcPrompt = await ctx.systemPrompt.assemble({ scope: childAgent })
          assert.equal(ptcPrompt.sections.length, 1, 'PTC 变体仍只保留 persona 区段')
          assert.match(ptcPrompt.sections[0].text, /## PTC 程序化执行/)
          assert.match(ptcPrompt.sections[0].text, /tools\.fish_report/)
          assert.deepEqual(ptcPrompt.tools.map(tool => tool.name), ['run_code'])
          assert.match(ptcPrompt.tools[0].description, /PTC 模式/)
          assert.match(ptcPrompt.tools[0].parameters.properties.code.description, /TypeScript/)
          const timeout = Date.now() + 12000
          let state = snapshot
          while (state.tasks.find(row => row.task_id === 'task-2')?.active && Date.now() < timeout) {
            state = await ctx.fishSchool.crew(root, { wait: true, since_revision: state.revision, focus: ['task-2'], timeout_ms: 500 })
          }
          const completed = state.tasks.find(row => row.task_id === 'task-2')
          assert.equal(completed?.status, 'done', JSON.stringify(completed))
          assert.equal(completed?.active, false)
          assert.equal(completed?.receipt.source, 'reported')
          assert.deepEqual(requests[3].tools.map(tool => tool.name), ['run_code'])
          assert.equal(requests.length, 4, 'PTC 最终回执应结束本轮')
        }
      } finally { unregister() }
      await ledger.flush()
    } finally {
      for (const handle of handles.reverse()) await handle.dispose()
    }
  } finally { await ctx.fiber.dispose() }
})
