/**
 * 鱼群战术的离线单元测试：用 Node 内置 test runner 与最小 mock 的 Host 上下文，
 * 验证 preset 编译、任务书渲染、持久化、注册/回滚与派发逻辑。
 *
 * 运行：node --test test/
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

import { buildCapabilityRows, capabilityById, inferCapabilities } from '../lib/capabilities.js'
import {
  buildPresetDefinition,
  composePersona,
  normalizePresetId,
  normalizeSpec,
  summarizeDefinition,
} from '../lib/presets.js'
import { renderTaskBook, taskFromInput } from '../lib/taskbook.js'
import { FishSchoolService, chooseExecutor, validateConfig } from '../lib/service.js'
import { installToolIsolation, registerFishTool } from '../lib/tool-scope.js'
import { SpecStore } from '../lib/store.js'
import { installPresetIsolation, isFishSubagentPreset } from '../lib/preset-scope.js'
import { cloneToolDefinition, isCloneableTool } from '../lib/tool-clone.js'
import { buildPtcGuide } from '../lib/ptc-guide.js'
import { apply as applyPtcRegistry } from '../ptc/index.js'

/** 模拟 AgentPresetRegistry。 */
class FakePresets {
  constructor() {
    this.definitions = new Map()
    this.registerCalls = 0
    this.unregisterCalls = 0
  }

  async register(definition) {
    if (this.definitions.has(definition.id)) throw new Error(`Duplicate agent preset: ${definition.id}`)
    this.definitions.set(definition.id, definition)
    this.registerCalls += 1
    return async () => {
      this.definitions.delete(definition.id)
      this.unregisterCalls += 1
    }
  }

  async list() {
    return [...this.definitions.values()].map(definition => ({
      id: definition.id,
      name: definition.name,
      description: definition.description,
    }))
  }

  async resolve(id) {
    const definition = this.definitions.get(id)
    if (definition === undefined) throw new Error(`Unknown agent preset: ${id}`)
    return { id: definition.id }
  }

  async select(_agent, id) {
    if (!this.definitions.has(id)) throw new Error(`Unknown agent preset: ${id}`)
    return id
  }

  async acquireScope(id) {
    return { key: this.definitions.get(id), async [Symbol.asyncDispose]() {} }
  }

  async compositionInventory() {
    return [...this.definitions.values()].map(definition => ({
      id: definition.id,
      rows: definition.plugins
        .filter(row => row.group !== true)
        .map(row => ({ moduleName: row.name, enabled: true })),
    }))
  }

  async readDocument(id) {
    if (!this.definitions.has(id)) throw new Error(`Unknown agent preset: ${id}`)
    return { agentPreset: id, content: 'plugins: []' }
  }
}

/** 模拟 subagents 服务。 */
class FakeSubagents {
  constructor() {
    this.calls = []
    this.hostMaxDepth = 2
  }

  resolveMaxDepth() {
    return this.hostMaxDepth
  }

  rootOf(agent) {
    return agent.root ?? agent
  }

  async startActivation(spec) {
    this.calls.push(spec)
    const index = this.calls.length
    const childId = `child-${index}`
    // 默认保持「运行中」：result 由测试显式释放，便于验证资源/写作用域占用。
    const deferred = Promise.withResolvers()
    this.resolvers = this.resolvers ?? []
    this.resolvers.push(deferred)
    return {
      name: spec.name ?? `agent-${index}`,
      childId,
      result: deferred.promise,
      dispose: async () => {},
    }
  }

  /** 结束所有 fake 子代理（触发服务的 result 收尾逻辑）。 */
  releaseAll() {
    for (const deferred of this.resolvers ?? []) {
      deferred.resolve({
        output: [{ type: 'text', text: 'status: done\n已按任务书完成。' }],
        stopReason: 'completed',
      })
    }
    this.resolvers = []
  }
}

/** 构建带 mock 服务的 Host ctx。 */
function makeContext({ missingServices = [] } = {}) {
  const presets = new FakePresets()
  const subagents = new FakeSubagents()
  const skills = { list: async () => [{ name: 'fish-worker', description: '子代理规范', modelInvocable: true }] }
  const workerTool = { name: 'fish_report' }
  registerFishTool({ tools: { register() {} } }, workerTool)
  const tools = {
    get() {},
    getAll(definition) {
      return (definition?.plugins ?? []).flatMap(row => {
        if (row.name === '@local/dsh-fish-school/worker') return [workerTool, ...(row.config?.probe ? [{ name: 'fish_probe' }] : [])]
        if (row.name === '@deepseek-ai/dsh-tool-fs') return ['read', ...(row.config?.write === false ? [] : ['write'])].map(name => ({ name }))
        if (row.name === '@deepseek-ai/dsh-tool-bash') return [{ name: 'bash' }]
        if (row.name === '@deepseek-ai/dsh-tool-web') return [{ name: 'web_fetch' }]
        return []
      })
    },
  }
  const fs = { resolve: async (path, { cwd }) => ({ targetKey: resolve(cwd, path), displayPath: path }) }
  const services = { tools, fs, agentPresets: presets, subagents, agents: { get: () => undefined }, skills }
  const unavailable = new Set(missingServices)
  const ctx = {
    ...services, presets,
    subagents,
    get(name) {
      if (unavailable.has(name)) return undefined
      return services[name] ?? {}
    },
    on() { return () => {} },
    logger: { warn() {}, info() {}, debug() {} },
  }
  return ctx
}

/** 创建临时状态目录并返回 service。 */
async function makeService(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fish-school-test-'))
  const ctx = makeContext(options)
  const service = new FishSchoolService(ctx, validateConfig({ stateDir: dir, ...options.config }))
  await service.start()
  return { service, ctx, dir }
}

test('capability rows compile to valid Cordis entries', () => {
  const rows = buildCapabilityRows({ capabilities: ['time', 'instructions', 'identity', 'compaction', 'files-read', 'bash'] })
  assert.ok(rows.length > 0)
  for (const row of rows) {
    assert.equal(typeof row.name, 'string')
    assert.ok(row.name.length > 0)
    if (row.group === true) {
      assert.ok(Array.isArray(row.config))
      for (const child of row.config) assert.equal(typeof child.name, 'string')
    }
  }
  // 基础能力固定在最前与最后：persona 由调用方插入，compaction 收尾。
  assert.equal(rows.at(-1).group, true)
  const names = rows.filter(row => row.group !== true).map(row => row.name)
  assert.ok(names.includes('@deepseek-ai/dsh-tool-fs'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-bash'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-jobs'))
})

test('files-write supersedes files-read', () => {
  const spec = normalizeSpec({
    id: 'codewriter',
    persona: '你是施工鱼。',
    capabilities: ['files-read', 'files-write', 'bash'],
  }, { prefix: 'fish-', orderBase: 100 })
  assert.deepEqual(spec.capabilities, ['files-write', 'bash'])
  const definition = buildPresetDefinition(spec, { bundledSkillDir: '/tmp/fish-skills' })
  assert.equal(definition.id, 'fish-codewriter')
  const names = definition.plugins.map(row => row.name)
  assert.equal(names[0], '@deepseek-ai/dsh-persona')
  assert.ok(names.includes('@deepseek-ai/dsh-tool-fs'))
  assert.ok(names.includes('@deepseek-ai/dsh-tool-bash'))
  assert.ok(!names.includes('@deepseek-ai/dsh-tool-web'))
})

test('skills capability wires the bundled skill dir', () => {
  const spec = normalizeSpec({
    id: 'reader',
    persona: '你是侦察鱼。',
    capabilities: ['skills'],
    skills: ['fish-worker'],
  }, { prefix: 'fish-', orderBase: 100 })
  const definition = buildPresetDefinition(spec, { bundledSkillDir: '/tmp/fish-skills' })
  const skillRow = definition.plugins.find(row => row.name === '@deepseek-ai/dsh-skill-filesystem')
  assert.deepEqual(skillRow.config, { bundledSkillDir: '/tmp/fish-skills' })
  assert.match(composePersona(spec), /fish-worker/)
})

test('invalid spec is rejected with actionable errors', () => {
  assert.throws(() => normalizeSpec({ id: 'x', capabilities: [] }, { prefix: 'fish-', orderBase: 1 }), /persona/)
  assert.throws(() => normalizeSpec({ id: 'x', persona: 'y', capabilities: ['nope'] }, { prefix: 'fish-', orderBase: 1 }), /未知能力/)
  assert.throws(() => normalizeSpec({ id: 'x', persona: 'y', skills: ['Bad_Skill'] }, { prefix: 'fish-', orderBase: 1 }), /技能名/)
  assert.throws(() => normalizePresetId('', 'fish-'), /不能为空/)
})

test('task book renders the full contract', () => {
  const task = taskFromInput({
    objective: '定位 token 刷新逻辑并列出调用链',
    context: '我们要修复刷新竞态',
    inputs: ['src/auth/**', 'docs/auth.md'],
    boundaries: ['不要修改任何文件'],
    acceptance: ['列出 3 个文件:行号'],
    deliverable: '.fish/recon.md',
    budget: '≤15 分钟内完成',
  })
  const text = renderTaskBook(task, { preset: 'fish-scout', structuredReport: false })
  for (const expected of ['# 任务书', '## 1. 目标', '## 4. 输入', '## 5. 范围边界', '## 6. 验收标准', '## 7. 交付物', '## 8. 墙钟与停止条件', '回报格式', 'fish-scout']) {
    assert.ok(text.includes(expected), `missing ${expected}`)
  }
  assert.match(text, /只读任务：不得创建、修改或删除任何文件/)
  assert.match(text, /status/)
})

test('spec store round-trips and skips corrupt files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fish-store-'))
  const store = new SpecStore(dir)
  await store.write({ id: 'fish-a', persona: 'p', name: 'A', description: '', capabilities: [], skills: [], order: 100 })
  assert.equal(store.get('fish-a').name, 'A')
  const reloaded = new SpecStore(dir)
  await reloaded.load()
  assert.equal(reloaded.list().length, 1)
  await store.remove('fish-a')
  assert.equal(store.get('fish-a'), undefined)
  await rm(dir, { recursive: true, force: true })
})

test('service registers, updates, describes and deletes a preset', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const saved = await service.savePreset({
      name: '测试鱼',
      persona: '你是测试鱼，只做只读侦察。',
      capabilities: ['files-read', 'todo', 'skills'],
    })
    assert.match(saved.preset, /^fish/)
    assert.equal(ctx.presets.definitions.has(saved.preset), true)

    const detail = await service.presetDetail(saved.preset)
    assert.equal(detail.activation, 'ok')
    assert.match(detail.persona, /测试鱼/)

    const updated = await service.savePreset({
      preset: saved.preset,
      persona: '你是升级后的测试鱼。',
      capabilities: ['files-read', 'web'],
    })
    assert.equal(updated.capabilities.includes('web'), true)
    assert.equal(ctx.presets.definitions.get(saved.preset).plugins.some(row => row.name === '@deepseek-ai/dsh-tool-web'), true)

    const catalog = await service.catalog()
    assert.ok(catalog.presets.some(item => item.preset === saved.preset && item.origin === 'fish'))
    assert.ok(catalog.capabilities.some(item => item.id === 'files-read'))
    assert.ok(catalog.skills.some(skill => skill.name === 'fish-worker'))

    const deleted = await service.deletePreset(saved.preset)
    assert.equal(deleted.deleted, saved.preset)
    assert.equal(ctx.presets.definitions.has(saved.preset), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service refuses to modify a native preset and unavailable capabilities', async () => {
  const { service, ctx, dir } = await makeService({ missingServices: ['web'] })
  try {
    await ctx.presets.register({ id: 'standard', name: 'standard', plugins: [] })
    await assert.rejects(
      () => service.savePreset({ preset: 'standard', persona: 'x' }),
      /原生 preset/,
    )
    await assert.rejects(
      () => service.savePreset({ name: '联网鱼', persona: 'x', capabilities: ['web'] }),
      /不可用/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service deploys fish into a ledger with task ids and warns on write overlap', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({
      name: '施工',
      persona: '你是施工鱼。',
      capabilities: ['files-write', 'bash'],
    })
    const parent = { id: 'root-1', session: { header: { cwd: '/tmp/project' } }, options: {} }
    const result = await service.deploy(parent, [
      { preset, objective: '实现登录接口', write_scope: ['src/auth/**'], cwd: 'work' },
      { preset, objective: '实现登出接口', write_scope: ['work/src/auth/**'] },
    ], undefined)
    assert.equal(result.deployed.length, 2)
    assert.equal(result.deployed[0].status, 'started')
    assert.equal(typeof result.deployed[0].task_id, 'string')
    assert.match(result.deployed[1].error, /写作用域冲突/)
    assert.equal(ctx.subagents.calls.length, 1)
    // 互斥范围可以并行
    const parallel = await service.deploy(parent, [
      { preset, objective: '写文档', write_scope: ['docs/**'] },
      { preset, objective: '写代码', write_scope: ['src/app/**'] },
    ], undefined)
    assert.equal(parallel.deployed.filter(item => item.status === 'started').length, 2)
    assert.equal(ctx.subagents.calls.length, 3)
    assert.equal(ctx.subagents.calls[0].agentPreset, preset)
    assert.equal(ctx.subagents.calls[0].delivery, 'caller')
    assert.equal(ctx.subagents.calls[0].cwd, '/tmp/project/work')
    assert.equal(ctx.subagents.calls[1].cwd, undefined)
    assert.equal(ctx.subagents.calls[0].maxDepth, 2)

    const crew = await service.crew(parent)
    assert.equal(crew.tasks.length, 3)
    assert.equal(crew.tasks[0].preset, preset)
    assert.equal(crew.tasks[0].cwd, '/tmp/project/work')
    assert.ok(crew.revision >= 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service renders v1 task books with text contract and v2 with structured receipt', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-v2', session: { header: { cwd: '/tmp' } }, options: {} }
    await service.deploy(parent, [
      { preset, objective: 'v1 任务', boundaries: ['只改 docs/'] },
      { preset, objective: 'v2 任务', contract_version: 2, request_key: 'r1', limits: { wall_minutes: 10 } },
    ], undefined)
    const promptOf = index => ctx.subagents.calls[index].prompt[0].text
    assert.match(promptOf(0), /范围边界（原文照录，逐条遵守）/)
    assert.match(promptOf(0), /- 只改 docs\//)
    assert.match(promptOf(0), /回报格式（必须严格遵守）/)
    assert.match(promptOf(1), /墙钟上限：10 分钟/)
    assert.match(promptOf(1), /fish_report/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service dedupes by request_key and rejects conflicting reuse', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-dedupe', session: { header: { cwd: '/tmp' } }, options: {} }
    const first = await service.deploy(parent, [{ preset, objective: 'A', contract_version: 2, request_key: 'same' }])
    assert.equal(first.deployed[0].status, 'started')
    const second = await service.deploy(parent, [{ preset, objective: 'A', contract_version: 2, request_key: 'same' }])
    assert.equal(second.deployed[0].status, 'duplicate')
    assert.equal(second.deployed[0].task_id, first.deployed[0].task_id)
    const third = await service.deploy(parent, [{ preset, objective: 'B', contract_version: 2, request_key: 'same' }])
    assert.match(third.deployed[0].error, /request_key/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service records fish_report receipts and wakes crew waiters', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-report', session: { header: { cwd: '/tmp' } }, options: {} }
    await service.deploy(parent, [{ preset, objective: '侦察', contract_version: 2, request_key: 'recon' }])
    const before = await service.crew(parent)
    // 模拟受管子代理：child-1 的任务身份
    const child = { id: 'child-1', root: parent }
    const reported = await service.report(child, {
      outcome: 'done',
      summary: '找到 3 个相关文件，均不含认证实现。',
      evidence_refs: ['reports/recon.md'],
    })
    assert.equal(reported.task_id, before.tasks[0].task_id)
    const after = await service.crew(parent)
    assert.equal(after.tasks[0].status, 'done')
    assert.equal(after.tasks[0].receipt.summary, '找到 3 个相关文件，均不含认证实现。')
    assert.ok(after.revision > before.revision)
    // 非受管子代理提交回执应被拒绝
    await assert.rejects(() => service.report({ id: 'stranger', root: parent }, { outcome: 'done', summary: 'x' }), /不是受管鱼/)
    // 等待：修订号已过，立即返回
    const waited = await service.crew(parent, { wait: true, since_revision: before.revision - 1, timeout_ms: 1000 })
    assert.notEqual(waited.timed_out, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service registers requirement versions and rejects unknown refs', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-req', session: { header: { cwd: '/tmp' } }, options: {} }
    const planned = await service.planRequirements(parent, [
      { id: 'INT-VIEW', text: '从街角看进店内', kind: 'explicit', criterion: '三栏计数' },
    ])
    assert.equal(planned.requirements[0].version, 1)
    const v2 = await service.planRequirements(parent, [
      { id: 'INT-VIEW', text: '从街角看进店内（含门洞）', kind: 'explicit' },
    ])
    assert.equal(v2.requirements[0].version, 2)
    await service.deploy(parent, [{ preset, objective: '按需求侦察', contract_version: 2, requirement_refs: ['INT-VIEW@1'] }])
    const prompt = ctx.subagents.calls.at(-1).prompt[0].text
    assert.match(prompt, /INT-VIEW@1/)
    assert.match(prompt, /从街角看进店内/)
    const bad = await service.deploy(parent, [{ preset, objective: '未知引用', contract_version: 2, requirement_refs: ['NOPE@1'] }])
    assert.match(bad.deployed[0].error, /未知需求|无法解析/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('guard blocks writes for read-only tasks and no longer enforces call budgets', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-guard', session: { header: { cwd: '/tmp' } }, options: {} }
    const deployed = await service.deploy(parent, [
      { preset, objective: '只读侦察', name: 'scout-a' },
      { preset, objective: '旧额度字段应被忽略', name: 'scout-b', contract_version: 2, limits: { tool_calls: 2, images: 1, wall_minutes: 10 } },
    ])
    assert.equal(deployed.deployed.length, 2)
    const childA = { id: ctx.subagents.calls[0].childId ?? 'child-1', root: parent }
    const childB = { id: 'child-2', root: parent }
    // 只读任务：写文件工具被拒绝
    const deniedWrite = await service.guardToolCall(childA, 'write', { file_path: 'x' }, 'call-w1')
    assert.equal(deniedWrite?.kind, 'deny')
    assert.match(deniedWrite.reason, /只读任务/)
    // 读工具放行，且同一 callId 重复判定用缓存
    assert.equal(await service.guardToolCall(childA, 'read', {}, 'call-r1'), undefined)
    assert.equal(await service.guardToolCall(childA, 'read', {}, 'call-r1'), undefined)
    // 旧 tool_calls/images 字段被忽略：连续调用不再被额度拦截，只做计量。
    for (let i = 0; i < 5; i++) assert.equal(await service.guardToolCall(childB, 'read', {}, `b${i}`), undefined)
    const ledger = await service.ledgerForRootId(parent.id)
    assert.equal(ledger.task('task-2').usage.toolCalls, 5)
    assert.equal(await service.guardToolCall(childB, 'fish_report', {}, 'report-after'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('最终回执后的锁定在任务重新打开后解除', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-reopen', session: { header: { cwd: '/tmp' } }, options: {} }
    const deployed = await service.deploy(parent, [{ preset, objective: '只读侦察', name: 'scout-reopen' }])
    const taskId = deployed.deployed[0].task_id
    const child = { id: ctx.subagents.calls[0].childId ?? 'child-1', root: parent }
    await service.report(child, { outcome: 'done', summary: '完成', evidence_refs: [] })
    const locked = await service.guardToolCall(child, 'read', {}, 'after-final')
    assert.equal(locked?.kind, 'deny')
    assert.match(locked.reason, /最终回执/)
    const amended = await service.amend(parent, { task_id: taskId, limits: { wall_minutes: 5 } })
    assert.equal(amended.reopened, true)
    assert.equal(amended.status, 'running')
    const sent = []
    ctx.subagents.sendMessage = async (...args) => { sent.push(args) }
    const guided = await service.guide(parent, { task_id: taskId, mode: 'guide', message: '继续补充证据' })
    assert.equal(guided.resumed, false)
    assert.equal(sent.length, 1)
    assert.equal(await service.guardToolCall(child, 'read', {}, 'after-reopen'), undefined)
  } finally {
    try { await service.stop() } catch {}
    await rm(dir, { recursive: true, force: true })
  }
})

test('看门狗在长时间无活动时写入 needs，恢复活动后清除', async () => {
  const { service, ctx, dir } = await makeService({ config: { watchdogIntervalMs: 1000, stallTimeoutMs: 1000 } })
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-watchdog', session: { header: { cwd: '/tmp' } }, options: {} }
    const deployed = await service.deploy(parent, [{ preset, objective: '长任务' }])
    const ledger = await service.ledgerForRootId(parent.id)
    const task = ledger.task(deployed.deployed[0].task_id)
    task.lastActivityAt = new Date(Date.now() - 5000).toISOString()
    const before = (await service.crew(parent)).revision
    const waiting = service.crew(parent, { wait: true, until: 'settled', since_revision: before, focus: [task.taskId], coalesce_ms: 0, timeout_ms: 500 })
    await service.scanStalled()
    const woken = await waiting
    assert.notEqual(woken.timed_out, true)
    assert.match(JSON.stringify(woken.tasks), /看门狗/)
    assert.match(task.needs, /看门狗/)
    assert.equal(task.lastEventKind, 'stalled')
    assert(task.stallNotifiedAt)
    const child = { id: ctx.subagents.calls[0].childId ?? 'child-1', root: parent }
    assert.equal(await service.guardToolCall(child, 'read', {}, 'activity'), undefined)
    assert.equal(task.needs, undefined)
    assert.equal(task.stallNotifiedAt, undefined)
  } finally {
    await service.stop()
    await rm(dir, { recursive: true, force: true })
  }
})

test('managed delegation enforces authorization, presets, scope and depth', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '施工', persona: '你是施工鱼。', capabilities: ['files-write', 'bash'] })
    const parent = { id: 'root-deleg', session: { header: { cwd: '/tmp' } }, options: {} }
    // 主控派模块负责人，并给出委派授权
    const lead = await service.deploy(parent, [{
      preset,
      objective: '交付模块 A',
      name: 'lead-a',
      contract_version: 2,
      write_scope: ['src/a/**'],
      limits: { wall_minutes: 20 },
      delegation: { max_children: 2, allowed_presets: [preset] },
    }])
    assert.equal(lead.deployed[0].status, 'started')
    const leadTaskId = lead.deployed[0].task_id
    const leadAgent = { id: ctx.subagents.calls[0].childId ?? 'child-1', root: parent, options: { subagentDepth: 1 }, session: { header: { cwd: '/tmp' } } }

    // 1) 子任务写作用域超出父范围 → 拒绝
    const outside = await service.deploy(leadAgent, [{ preset, objective: '细节 1', write_scope: ['src/b/**'] }])
    assert.match(outside.deployed[0].error, /超出父任务授权范围/)
    // 2) 未授权模板 → 需要另一条 preset：用一个新 preset 验证
    const { preset: other } = await service.savePreset({ name: '另一条', persona: '你是另一条鱼。', capabilities: ['files-read'] })
    const badPreset = await service.deploy(leadAgent, [{ preset: other, objective: '细节 x' }])
    assert.match(badPreset.deployed[0].error, /不在授权列表/)
    // 3) 正常细节鱼 → 通过，depth=2，parentTaskId 正确
    const ok = await service.deploy(leadAgent, [{ preset, objective: '细节 3', write_scope: ['src/a/part/**'], limits: { wall_minutes: 10 } }])
    assert.equal(ok.deployed[0].status, 'started')
    const ledger = await service.ledgerForRootId(parent.id)
    const child = ledger.task(ok.deployed[0].task_id)
    assert.equal(child.parentTaskId, leadTaskId)
    assert.equal(child.depth, 2)
    // 4) 细节鱼没有委派授权 → 再次派发被拒绝（细节鱼会话是本次第 2 个激活）
    const detailAgent = { id: `child-${ctx.subagents.calls.length}`, root: parent, options: { subagentDepth: 2 }, session: { header: { cwd: '/tmp' } } }
    const detailRes = await service.deploy(detailAgent, [{ preset, objective: '细节的细节' }])
    assert.match(detailRes.deployed[0].error, /没有二级派工授权|委派额度/)
    // 5) 模块负责人最多派 2 条 → 第三条拒绝
    // 已派 1 条（ok）；再派 1 条用满 2 条
    const second = await service.deploy(leadAgent, [{ preset, objective: '细节 4' }])
    assert.equal(second.deployed[0].status, 'started')
    const third = await service.deploy(leadAgent, [{ preset, objective: '细节 5' }])
    assert.match(third.deployed[0].error, /委派额度已用完/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('task dependencies and exclusive resources are enforced', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-deps', session: { header: { cwd: '/tmp' } }, options: {} }
    const first = await service.deploy(parent, [{ preset, objective: '第一步', name: 'step-1', contract_version: 2, request_key: 'd1' }])
    const firstId = first.deployed[0].task_id
    // 依赖未完成 → 拒绝
    const blocked = await service.deploy(parent, [{ preset, objective: '第二步', depends_on: [firstId] }])
    assert.match(blocked.deployed[0].error, /尚未完成/)
    // 未知依赖 → 拒绝
    const unknown = await service.deploy(parent, [{ preset, objective: '第三步', depends_on: ['task-999'] }])
    assert.match(unknown.deployed[0].error, /不在本台账/)
    // 独占资源冲突 → 拒绝
    const holder = await service.deploy(parent, [{ preset, objective: '占用端口', name: 'port-holder', exclusive_resources: ['port:3000'] }])
    assert.equal(holder.deployed[0].status, 'started')
    const conflict = await service.deploy(parent, [{ preset, objective: '也要端口', exclusive_resources: ['port:3000'] }])
    assert.match(conflict.deployed[0].error, /正被 port-holder 占用/)
    // 不同资源可以并行
    const other = await service.deploy(parent, [{ preset, objective: '另一个端口', exclusive_resources: ['port:3001'] }])
    assert.equal(other.deployed[0].status, 'started')
    // 台账记录依赖与资源
    const ledger = await service.ledgerForRootId(parent.id)
    const task = ledger.task(holder.deployed[0].task_id)
    assert.deepEqual(task.exclusiveResources, ['port:3000'])
    assert.deepEqual(ledger.task(firstId).dependsOn, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service rejects oversized deployment and bad names gracefully', async () => {
  const { service, ctx, dir } = await makeService({ config: { maxFishPerDeploy: 2 } })
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-limit', session: { header: { cwd: '/tmp' } }, options: {} }
    await assert.rejects(
      () => service.deploy(parent, [1, 2, 3].map(() => ({ preset, objective: 'x' }))),
      /最多派发 2 条鱼/,
    )
    const result = await service.deploy(parent, [{ preset, objective: 'x', name: 'Bad Name' }])
    assert.equal(result.deployed[0].status, 'started')
    assert.ok(result.warnings.some(warning => warning.includes('不合法')))
    assert.equal(ctx.subagents.calls.at(-1).name, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('result settlement marks missing receipts unreported and keeps reported status', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-final', session: { header: { cwd: '/tmp' } }, options: {} }
    await service.deploy(parent, [{ preset, objective: '没有回执的任务', name: 'no-receipt' }])
    ctx.subagents.releaseAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    let crew = await service.crew(parent)
    assert.equal(crew.tasks[0].status, 'unreported')
    assert.match(crew.tasks[0].receipt.summary, /任务书完成|未提交|status/)

    await service.deploy(parent, [{ preset, objective: '有回执的任务', name: 'with-receipt' }])
    await service.report({ id: 'child-2', root: parent }, { outcome: 'done', summary: '完成了' })
    ctx.subagents.releaseAll()
    await new Promise(resolve => setTimeout(resolve, 20))
    crew = await service.crew(parent)
    const reported = crew.tasks.find(task => task.name === 'with-receipt')
    assert.equal(reported.status, 'done')
    assert.equal(reported.receipt.summary, '完成了')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('service persists definitions and reloads them on restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fish-restart-'))
  try {
    const firstCtx = makeContext()
    const first = new FishSchoolService(firstCtx, validateConfig({ stateDir: dir }))
    await first.start()
    const { preset } = await first.savePreset({ name: '持久鱼', persona: '你是持久鱼。', capabilities: ['files-read'] })
    assert.ok((await readFile(join(dir, 'presets', `${preset}.json`), 'utf8')).includes('持久鱼'))

    const secondCtx = makeContext()
    const second = new FishSchoolService(secondCtx, validateConfig({ stateDir: dir }))
    await second.start()
    assert.equal(secondCtx.presets.definitions.has(preset), true)
    assert.equal(second.store.get(preset).name, '持久鱼')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('inferCapabilities summarizes a composition', () => {
  const inferred = inferCapabilities([
    { name: '@deepseek-ai/dsh-tool-fs' },
    { name: '@deepseek-ai/dsh-tool-bash' },
    { name: '@deepseek-ai/dsh-tool-web' },
  ])
  assert.deepEqual(inferred.slice(0, 3), ['files', 'bash', 'web'])
})

test('summarizeDefinition reads persona preview', () => {
  const summary = summarizeDefinition({
    id: 'x',
    plugins: [{ name: '@deepseek-ai/dsh-persona', config: { prefix: '你是测试。\n更多内容' } }],
  })
  assert.match(summary.personaPreview, /你是测试/)
})

async function scenario(t) {
  const { ctx, service, dir } = await makeService()
  t.after(async () => { await service.stop(); await rm(dir, { recursive: true, force: true }) })
  const { preset: reader } = await service.savePreset({ id: 'reader', persona: '只读定位。', capabilities: ['files-read', 'env-read'] })
  const { preset: writer } = await service.savePreset({ id: 'writer', persona: '施工并验证。', capabilities: ['files-write', 'bash'] })
  const root = { id: 'root', session: { header: { cwd: dir } } }
  const ledger = await service.ledgerForRootId(root.id)
  const child = task => ({ id: ledger.task(task.task_id).childSessionId, root, options: { subagentDepth: 1 }, session: root.session })
  return { ctx, service, dir, reader, writer, root, ledger, child }
}

test('契约 3 在激活前核对实际操作、写入范围和重试键', async t => {
  const { ctx, service, root, reader, writer } = await scenario(t)
  const request = { preset: reader, objective: '准备依赖和结论文件', contract_version: 3, request_key: 'env', required_actions: ['exec', 'write'], write_scope: ['deps'] }
  const deploy = async task => (await service.deploy(root, [task])).deployed[0]
  assert.match((await deploy(request)).error, /缺少所需操作.*exec.*write/)
  assert.match((await deploy({ ...request, preset: writer, write_scope: [] })).error, /write_scope/)
  assert.match((await deploy({ ...request, request_key: undefined })).error, /request_key/)
  assert.equal(ctx.subagents.calls.length, 0)
  assert.equal((await deploy({ ...request, preset: writer })).status, 'started')
  assert.equal((await deploy({ ...request, preset: writer })).status, 'duplicate')
  assert.match((await deploy({ ...request, preset: writer, write_scope: ['other'] })).error, /任务书已改变/)
  assert.equal(ctx.subagents.calls.length, 1)
  assert.equal((await deploy({ ...request, request_key: 'probe', required_actions: ['probe', 'report'], write_scope: [] })).status, 'started')
})

test('增量只返回变化与关注项，等待超时不复述阻塞，子树汇总不泄露同级任务', async t => {
  const { service, root, reader, ledger, child } = await scenario(t)
  const all = (await service.deploy(root, ['a', 'b', 'c'].map(name => ({ name, preset: reader, objective: name })))).deployed
  const snapshot = await service.crew(root)
  await service.report(child(all[0]), { outcome: 'blocked', summary: '需样本', needs: '请提供唯一标记样本' })
  const delta = await service.crew(root, { since_revision: snapshot.revision })
  assert.deepEqual(delta.tasks.map(task => task.name), ['a'])
  const focused = await service.crew(root, { since_revision: delta.revision, focus: [all[1].task_id] })
  assert.deepEqual(focused.tasks.map(task => task.name), ['b'])
  const result = await service.crew(root, { wait: true, since_revision: delta.revision, timeout_ms: 10 })
  assert.equal(result.timed_out, true)
  assert.deepEqual(result.tasks, [])
  assert(!JSON.stringify(result).includes('唯一标记样本'))
  const subtree = await service.crew(child(all[1]))
  assert.equal(subtree.total, 1)
  assert.deepEqual(subtree.counts, { running: 1 })
  assert.deepEqual(subtree.blocking, [])
  const wait = service.crew(child(all[1]), { since_revision: ledger.revision, wait: true, timeout_ms: 30 })
  await service.report(child(all[2]), { outcome: 'done', summary: '完成' })
  assert.equal((await wait).timed_out, true)
  const before = ledger.revision
  service.noteStepUsage(child(all[1]).id, { inputTokens: 33000 })
  assert.equal((await service.crew(root, { since_revision: before })).tasks.length, 1)
  const warning = ledger.revision
  service.noteStepUsage(child(all[1]).id, { inputTokens: 65000 })
  assert.equal((await service.crew(root, { since_revision: warning })).tasks[0].usage.input_handoff_suggested, true)
})

test('实际经过 17 分 34 秒仍可工作，到期后仍能从 PTC 保存阶段证据和最终回执', async t => {
  const { service, root, reader, ledger, child } = await scenario(t)
  const [entry] = (await service.deploy(root, [{ preset: reader, objective: '带墙钟的验证', limits: { wall_minutes: 30 } }])).deployed
  const task = ledger.task(entry.task_id)
  const started = Date.now() - 1054000
  Object.assign(task, { startedAt: new Date(started).toISOString(), deadlineAt: new Date(started + 1800000).toISOString() })
  Object.assign(task.usage, { toolCalls: 74, images: 10 })
  const usage = (await service.crew(root)).tasks[0].usage
  assert(usage.elapsed_seconds >= 1054 && usage.elapsed_seconds < 1056)
  assert.deepEqual([usage.tool_calls, usage.images, usage.wall_minutes_limit], [74, 10, 30])
  assert.equal(usage.tool_calls_limit, undefined)
  assert.equal(usage.images_limit, undefined)
  const agent = child(entry)
  assert.equal(await service.guardToolCall(agent, 'read', {}, 'ok'), undefined)
  task.deadlineAt = new Date(Date.now() - 10).toISOString()
  assert.match((await service.guardToolCall(agent, 'read', {}, 'late')).reason, /墙钟/)
  assert.equal(await service.guardToolCall(agent, 'run_code', {}, 'transport'), undefined)
  assert.equal(await service.guardToolCall(agent, 'fish_report', {}, 'receipt'), undefined)
  await service.report(agent, { stage: 'checkpoint', outcome: 'partial', summary: '已核对第一项', evidence_refs: ['result.txt'] })
  assert.equal(task.status, 'running')
  assert.deepEqual(task.checkpoint.evidence_refs, ['result.txt'])
  const final = await service.report(agent, { outcome: 'partial', summary: '还需复验一项' })
  assert.equal(final.stage, 'final')
  const persisted = JSON.parse(await readFile(final.receipt_ref, 'utf8'))
  assert.equal(persisted.receipt.summary, '还需复验一项')
})

test('同一实际路径的并发派工只登记一次，稳定输入可共享，最终回执不提前释放占用', async t => {
  const { service, root, writer, reader, ledger, child } = await scenario(t)
  const producer = { preset: writer, objective: '写接口', write_scope: ['shared/**'] }
  const [a, b] = await Promise.all([
    service.deploy(root, [producer]),
    service.deploy(root, [{ ...producer, cwd: 'shared', write_scope: ['./api'] }]),
  ])
  const entries = [a.deployed[0], b.deployed[0]]
  assert.equal(entries.filter(x => x.status === 'started').length, 1)
  assert.match(entries.find(x => x.error).error, /写作用域冲突/)
  const active = entries.find(x => x.status === 'started')
  const otherRoot = { ...root, id: 'other' }
  assert.match((await service.deploy(otherRoot, [producer])).deployed[0].error, /其他会话/)
  const consumer = { preset: reader, objective: '读取稳定接口', depends_on: [active.task_id], read_scope: ['shared'], read_scope_mode: 'lock' }
  await service.report(child(active), { outcome: 'done', summary: '已写好' })
  assert.match((await service.deploy(root, [consumer])).deployed[0].error, /尚未完成/)
  await service.finalizeFromResult(root.id, active.task_id, { stopReason: 'completed' })
  const readers = await service.deploy(root, [consumer, consumer])
  assert(readers.deployed.every(x => x.status === 'started'))
  assert.match((await service.deploy(root, [producer])).deployed[0].error, /稳定输入/)
  assert.equal(ledger.tasks.size, 3)
})

test('按实际写入路径检查父子权限与子任务租约', async t => {
  const { ctx, service, root, writer, child, ledger, dir } = await scenario(t)
  const [lead] = (await service.deploy(root, [{ preset: writer, objective: '模块', write_scope: ['src'],
    delegation: { max_children: 2, allowed_presets: [writer] } }])).deployed
  const parent = child(lead)
  const guard = (toolName, path, callId) => service.guardToolCall(parent, toolName, { file_path: path }, callId)
  assert.match((await guard('write', 'src/../other.js', 'escape')).reason, /超出/)
  await Promise.all([guard('edit', 'src/a', 'once'), guard('edit', 'src/a', 'once')])
  assert.equal(ledger.task(lead.task_id).usage.toolCalls, 1)
  const detail = { preset: writer, objective: '组件', cwd: 'src', write_scope: ['a'] }
  assert.match((await service.deploy(parent, [detail])).deployed[0].error, /进行中的写入/)
  service.finishToolCall(parent, 'once')
  const [accepted] = (await service.deploy(parent, [detail])).deployed
  assert.equal(accepted.status, 'started')
  assert.match((await guard('write', join(dir, 'src/a'), 'leased')).reason, /已划给细节鱼/)
  for (let i = 0; i < 4; i++) assert.equal(await guard('read_image', 'p' + i + '.png', 'image' + i), undefined)
  for (let i = 0; i < 4; i++) assert.equal(await guard('read', 'z' + i, 'read' + i), undefined)
  const otherRoot = { ...root, id: 'other' }
  await service.deploy(otherRoot, [{ preset: writer, objective: '其他根任务' }])
  const other = { id: 'child-' + ctx.subagents.calls.length, root: otherRoot }
  for (let i = 0; i < 4; i++) assert.equal(await service.guardToolCall(other, 'read', {}, 'once' + i), undefined)
})

test('交接只联系直属运行任务，异常结束仍可回收检查点', async t => {
  const { ctx, service, root, reader, ledger, child } = await scenario(t)
  const [task] = (await service.deploy(root, [{ preset: reader, objective: '核对' }])).deployed
  const sent = []
  ctx.subagents.sendMessage = async (...args) => { sent.push(args) }
  const args = { task_id: task.task_id, mode: 'handoff', message: '优先交接已核对的输入' }
  await assert.rejects(() => service.guide({ id: 'sibling', root }, args), /直属/)
  await service.guide(root, args)
  await service.guide(root, args)
  assert.equal(sent.length, 1)
  assert.match(sent[0][2][0].text, /fish_report/)
  await service.report(child(task), { stage: 'checkpoint', outcome: 'partial', summary: '两项已确认' })
  await service.finalizeFromResult(root.id, task.task_id, { stopReason: 'interrupted' })
  assert.equal(ledger.task(task.task_id).status, 'unreported')
  assert.equal((await service.crew(root)).tasks[0].checkpoint.summary, '两项已确认')
  await service.guide(root, args)
  assert.equal(sent.length, 2)
  assert.equal(ledger.task(task.task_id).status, 'running')
})

test('显式多层授权逐层收窄，普通授权不能传递，宿主深度优先', async t => {
  const { ctx, service, root, writer, reader, child, ledger } = await scenario(t)
  const grant = { levels: 2, max_children: 2, allowed_presets: [writer] }
  const main = { preset: writer, objective: '集成模块', delegation: grant, write_scope: ['src'] }
  assert.match((await service.deploy(root, [main])).deployed[0].error, /宿主深度/)
  ctx.subagents.hostMaxDepth = 3
  const [lead] = (await service.deploy(root, [main])).deployed
  const parent = child(lead)
  const sub = { preset: writer, objective: '子模块', write_scope: ['src/a'], delegation: { ...grant, levels: 1 } }
  assert.match((await service.deploy(parent, [{ ...sub, delegation: { ...sub.delegation, allowed_presets: [reader] } }])).deployed[0].error, /转授权/)
  const [module] = (await service.deploy(parent, [sub])).deployed
  assert.equal(module.status, 'started')
  const [detail] = (await service.deploy(child(module), [{ preset: writer, objective: '细节', write_scope: ['src/a/b'] }])).deployed
  assert.equal(ledger.task(detail.task_id).depth, 3)
  assert.equal(await service.canDelegate(child(detail)), false)
})

test('同一调用者自动续读，允许重取快照，取消等待能释放监听器', async t => {
  const { root, reader, service } = await scenario(t)
  await service.deploy(root, [{ preset: reader, objective: '读' }])
  const firstWait = await service.readCrew({ ...root }, { wait: true, timeout_ms: 10 })
  assert.equal(firstWait.tasks.length, 1)
  assert.equal(firstWait.timed_out, undefined)
  // 首次等待先返回现状，但它是快照而不是里程碑事件。
  assert.equal(firstWait.wake_reason, 'initial')
  const first = await service.readCrew(root, {})
  assert.equal(first.mode, 'snapshot')
  assert.deepEqual((await service.readCrew(root, {})).tasks, [])
  assert.equal((await service.readCrew(root, { snapshot: true })).tasks.length, 1)
  const controller = new AbortController()
  const pending = service.readCrew(root, { wait: true }, controller.signal)
  await new Promise(resolve => setImmediate(resolve))
  controller.abort(new Error('测试取消'))
  await assert.rejects(pending, /测试取消/)
  assert.equal(service.waiters.size, 0)
})

test('等待只在语义事件唤醒，状态更新不会打断主控', async t => {
  const { service, root, reader, ledger, child } = await scenario(t)
  const all = (await service.deploy(root, ['a', 'b'].map(name => ({ name, preset: reader, objective: name })))).deployed
  const snapshot = await service.crew(root)
  const waiter = service.crew(root, { wait: true, since_revision: snapshot.revision, timeout_ms: 500 })
  await new Promise(resolve => setTimeout(resolve, 20))
  await service.report(child(all[0]), { outcome: 'done', summary: '完成' })
  const result = await waiter
  assert.equal(result.tasks.length, 1)
  assert.equal(result.tasks[0].status, 'done')
  assert.equal(result.timed_out, undefined)
  assert.equal(result.wake_reason, 'milestone')

  const quiet = service.crew(root, { wait: true, since_revision: result.revision, timeout_ms: 80 })
  await new Promise(resolve => setTimeout(resolve, 10))
  ledger.updateTask(all[1].task_id, { diagnostic: '只是更新诊断' })
  const timed = await quiet
  assert.equal(timed.timed_out, true)
  assert.deepEqual(timed.tasks, [])
})

test('until settled 等全部任务终态，coalesce 合并同时完成', async t => {
  const { service, root, reader, child } = await scenario(t)
  const all = (await service.deploy(root, ['a', 'b', 'c'].map(name => ({ name, preset: reader, objective: name })))).deployed
  const snapshot = await service.crew(root)
  const settled = service.crew(root, { wait: true, until: 'settled', since_revision: snapshot.revision, timeout_ms: 500 })
  await new Promise(resolve => setTimeout(resolve, 10))
  await service.report(child(all[0]), { outcome: 'done', summary: '完成 a' })
  await service.report(child(all[1]), { outcome: 'done', summary: '完成 b' })
  await service.report(child(all[2]), { outcome: 'done', summary: '完成 c' })
  const result = await settled
  assert.equal(result.tasks.length, 3)
  assert.equal(result.wake_reason, 'settled')

  const second = (await service.deploy(root, ['d', 'e'].map(name => ({ name, preset: reader, objective: name })))).deployed
  const before = (await service.crew(root)).revision
  const coalesced = service.crew(root, { wait: true, since_revision: before, coalesce_ms: 40, timeout_ms: 500 })
  await new Promise(resolve => setTimeout(resolve, 10))
  await service.report(child(second[0]), { outcome: 'done', summary: '完成 d' })
  await service.report(child(second[1]), { outcome: 'done', summary: '完成 e' })
  const quiet = await coalesced
  assert.equal(quiet.tasks.length, 2)
  assert.equal(quiet.wake_reason, 'milestone')
})

test('dry_run 只预检不登记，append_scope 允许并行追加', async t => {
  const { ctx, service, root, reader, writer, ledger } = await scenario(t)
  const beforeCalls = ctx.subagents.calls.length
  const dry = await service.deploy(root, [{
    preset: reader, objective: '预检', contract_version: 3, request_key: 'dry-1',
    required_actions: ['read', 'report'], limits: { wall_minutes: 3 },
  }], undefined, { dryRun: true })
  assert.equal(dry.deployed[0].status, 'ready')
  assert.equal(ctx.subagents.calls.length, beforeCalls)
  assert.equal(ledger.tasks.size, 0)

  const appended = await service.deploy(root, [
    { preset: writer, objective: '截图 a', append_scope: ['shots/'] },
    { preset: writer, objective: '截图 b', append_scope: ['shots/'] },
  ])
  assert.equal(appended.deployed.filter(item => item.status === 'started').length, 2)
})

test('验收绑定候选：文件变化后 pass 必须复审，amend 可续跑', async t => {
  const { ctx, service, root, reader, dir, child, ledger } = await scenario(t)
  const [task] = (await service.deploy(root, [{ preset: reader, objective: '验收', limits: { wall_minutes: 10 } }])).deployed
  const findings = { task_id: task.task_id, findings: [{ requirement_id: 'REQ-1', verdict: 'fail', evidence: 'shot.png', fix: '调亮招牌', severity: 'major' }] }
  const recorded = await service.reportFindings(child(task), findings.findings)
  assert.equal(recorded.findings[0].requirement_id, 'REQ-1')
  const file = join(dir, 'candidate.txt')
  await writeFile(file, 'v1', 'utf8')
  const sha = createHash('sha256').update('v1').digest('hex')
  await service.accept(root, { task_id: task.task_id, verdict: 'pass', note: '通过', candidate: { sha256: 'build-1', files: { 'candidate.txt': sha } } })
  assert.equal(ledger.task(task.task_id).verdict, 'pass')
  await writeFile(file, 'v2', 'utf8')
  await assert.rejects(() => service.accept(root, { task_id: task.task_id, verdict: 'pass', note: '再次通过', candidate: { sha256: 'build-1', files: { 'candidate.txt': sha } } }), /候选在审查后已变化/)

  await service.report(child(task), { outcome: 'done', summary: '完成' })
  const sent = []
  ctx.subagents.sendMessage = async (...args) => { sent.push(args) }
  await service.amend(root, { task_id: task.task_id, limits: { wall_minutes: 10 }, reopen: true })
  assert.equal(ledger.task(task.task_id).status, 'running')
  const guided = await service.guide(root, { task_id: task.task_id, mode: 'guide', message: '继续补齐' })
  assert.equal(guided.resumed, false)
  assert.equal(sent.length, 1)
})

test('交付门禁检查待验收与未完成', async t => {
  const { service, root, reader, child } = await scenario(t)
  const [task] = (await service.deploy(root, [{ preset: reader, objective: '交付' }])).deployed
  const before = await service.crew(root, { snapshot: true, delivery_check: true })
  assert.equal(before.delivery.ready, false)
  assert(before.delivery.blockers.some(item => item.includes('仍在运行')))
  await service.report(child(task), { outcome: 'done', summary: '完成' })
  const pending = await service.crew(root, { snapshot: true, delivery_check: true })
  assert(pending.delivery.blockers.some(item => item.includes('待验收')))
  await service.accept(root, { task_id: task.task_id, verdict: 'pass', note: '通过' })
  const ready = await service.crew(root, { snapshot: true, delivery_check: true })
  assert.equal(ready.delivery.ready, true)
})

test('自动执行器按任务复杂度选择 PTC', () => {
  const tools = ['fish_report', 'bash', 'read', 'write']
  assert.equal(chooseExecutor({ executor: 'native' }, tools), 'native')
  assert.equal(chooseExecutor({ executor: 'ptc' }, tools), 'ptc')
  assert.equal(chooseExecutor({ requiredActions: ['exec'] }, tools), 'native')
  assert.equal(chooseExecutor({ requiredActions: ['read'], inputs: ['a', 'b', 'c'] }, tools), 'native')
  assert.equal(chooseExecutor({ delegation: { max_children: 2, allowed_presets: ['fish-scout'] } }, tools), 'ptc')
  assert.equal(chooseExecutor({ requiredActions: ['exec'], writeScope: ['src/'], readScope: ['package.json'] }, tools), 'ptc')
  assert.equal(chooseExecutor({ requiredActions: ['exec'], inputs: ['a', 'b', 'c'] }, tools), 'ptc')
})

test('鱼群 PTC 只本地化自己的注册表，保留动态参数和运行时说明', async () => {
  let program, mounted = 0, timeout = false
  class PtcToolRegistry {
    constructor(ctx, options) {
      assert.equal(options.name, 'run_code')
      assert.equal(options.host, 'bound')
      program = {
        name: options.name, description: options.description + ' runtime',
        get parameters() {
          return { type: 'object', properties: { code: { type: 'string' }, ...(timeout ? { timeoutMs: { type: 'number' } } : {}) } }
        },
      }
    }
    get(name) { if (name === 'run_code') return program }
    mountRoot() { mounted++ }
  }
  let dispose
  await applyPtcRegistry({
    loader: { async import(id) {
      if (id === '@deepseek-ai/dsh-scope') return { scopeOf: () => ({}) }
      assert.equal(id, '@deepseek-ai/dsh-tool-registry-ptc')
      return { PtcToolRegistry }
    } },
    effect(init) { dispose = init() },
  })
  assert.equal(mounted, 1)
  assert.match(program.description, /PTC 模式.*runtime/)
  assert.match(program.parameters.properties.code.description, /TypeScript/)
  assert(!program.parameters.properties.timeoutMs)
  timeout = true
  assert.match(program.parameters.properties.timeoutMs.description, /毫秒/)
  dispose()
})

test('按当前会话同步查询委派权限，授权收回后下次查询即隐藏工具', () => {
  const agent = {}, preset = {}, other = {}
  let grant = false, source
  const ctx = { tools: { include(value) { source = value } } }
  const tool = { name: 'fish_deploy' }
  registerFishTool(ctx, tool, { when: view => view.agent === agent && grant }, preset)
  assert.deepEqual(source.getAll(preset), [tool])
  assert.deepEqual(source.getAll(agent), [])
  assert.equal(source.get('fish_deploy', agent), undefined)
  grant = true
  assert.equal(source.get('fish_deploy', agent), tool)
  assert.deepEqual(source.getAll(other), [])
  grant = false
  assert.deepEqual(source.getAll(agent), [])
})

test('任务书渲染执行器选择', () => {
  const task = taskFromInput({ preset: 'fish-builder', objective: '实现功能', executor: 'ptc', required_actions: ['write', 'report'] })
  assert.match(renderTaskBook(task, { preset: 'fish-builder', structuredReport: true }), /执行器.*PTC/)
})

test('PTC 中文说明包含 run_code 与实际挂载的工具', () => {
  const guide = buildPtcGuide(['bash', 'read', 'fish_report', 'not-a-tool'])
  assert.match(guide, /run_code/)
  assert.match(guide, /tools\.bash/)
  assert.match(guide, /tools\.fish_report/)
  assert.doesNotMatch(guide, /not-a-tool|tools\.glob|return \{/)
  assert.match(guide, /inspect\(/)
  assert.doesNotMatch(buildPtcGuide(['read']), /tools\.fish_report/)
})

test('生成的鱼群 preset 使用 complete persona 且不挂载提示词注入插件', () => {
  const spec = normalizeSpec({ id: 'fish-probe-test', persona: '你是测试鱼。', capabilities: ['files-read'] }, { prefix: 'fish-', orderBase: 100 })
  assert.match(composePersona(spec), /只用中文思考/)
  const definition = buildPresetDefinition(spec)
  const persona = definition.plugins.find(row => row.name === '@deepseek-ai/dsh-persona')
  assert.equal(persona.config.complete, true)
  assert.equal(persona.config.includeRuntimeContext, false)
  assert(!definition.plugins.some(row => row.name === '@deepseek-ai/dsh-time-context' || row.name === '@deepseek-ai/dsh-agent-instructions'))
})

test('工具克隆保留同名执行并中文化说明', async () => {
  let called
  const original = {
    name: 'read',
    description: 'Read a UTF-8 text file and return line-numbered content.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: { file_path: { type: 'string', description: 'Path to read.' }, offset: { type: 'number', description: 'First line.' } },
      required: ['file_path'],
    },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute(args) { called = args; return 'ok' },
  }
  const clone = cloneToolDefinition(original)
  assert.equal(clone.name, 'read')
  assert.match(clone.description, /读取/)
  assert.match(clone.parameters.properties.file_path.description, /文件/)
  assert.match(clone.parameters.properties.offset.description, /第几行/)
  assert.equal(await clone.execute({ file_path: 'a.txt' }, {}), 'ok')
  assert.deepEqual(called, { file_path: 'a.txt' })
  assert.match(original.description, /Read a UTF-8/)
  assert.equal(isCloneableTool(original), true)
  assert.equal(isCloneableTool({ name: 'fish_report' }), false)
  assert.equal(isCloneableTool({ name: 'run_code' }), false)
})

test('DSH 0.3 通过 getAll 创建普通会话，并只对鱼群会话应用预设限制', () => {
  const handlers = new Map()
  const restrictions = []
  const preset = {}
  const fishTool = { name: 'fish_catalog' }
  const tools = {
    getAll(scope) { return scope === commander || scope === preset ? [fishTool] : [] },
    get() {},
    register() { return () => {} },
    restrict({ allow }) { restrictions.push(allow); return () => {} },
    guard() { return () => {} },
  }
  const ordinary = { ctx: { tools } }
  const commander = { ctx: { tools } }
  const ctx = {
    tools,
    agents: { list: () => [] },
    on(event, handler) { handlers.set(event, handler) },
    effect() {},
  }
  registerFishTool(ctx, fishTool, {}, preset)
  installToolIsolation(ctx, agent => agent === commander ? preset : {})
  const created = handlers.get('agent/created')
  created({ agent: ordinary })
  assert.deepEqual(restrictions, [])
  created({ agent: commander })
  assert.deepEqual(restrictions, [['fish_catalog']])
})

test('插件重载时 fish 工具重新就绪会补建工具隔离', async () => {
  const presetScope = { key: 'fish-preset' }
  const fishDef = {
    name: 'fish_catalog',
    description: '查询鱼群目录',
    parameters: {},
    output: { schema: { type: 'object' }, render: () => [] },
    async execute() { return {} },
  }
  let fishReady = true
  const restrictions = []
  const guards = []
  const tools = {
    // 只有 preset 作用域贡献 fish 工具；agent 视图是从该作用域继承出来的。
    getAll(scope) {
      if (scope !== presetScope && scope !== agent) return []
      return fishReady ? [fishDef] : []
    },
    get() { return undefined },
    register() { return () => {} },
    restrict(filter) {
      restrictions.push(filter)
      return () => {}
    },
    guard(fn) {
      guards.push(fn)
      return () => {}
    },
  }
  const agent = { id: 'root', ctx: { tools } }
  const handlers = new Map()
  const ctx = {
    tools,
    agents: { list: () => [agent], get: id => (id === 'root' ? agent : undefined) },
    on(event, callback) {
      handlers.set(event, [...(handlers.get(event) ?? []), callback])
      return () => {}
    },
    effect() { return () => {} },
  }
  registerFishTool(ctx, fishDef, {}, presetScope)
  installToolIsolation(ctx, () => presetScope)
  assert.equal(restrictions.length, 1)
  assert.deepEqual(restrictions[0].allow, ['fish_catalog'])
  assert.equal(guards[0]({ name: 'fish_catalog', definition: { origin: fishDef } }), undefined)
  assert.match(guards[0]({ name: 'fish_catalog', definition: { ...fishDef } }), /执行范围/)

  // 重载时标记暂时消失，此时不允许任何继承工具。
  fishReady = false
  for (const handler of handlers.get('tools/change') ?? []) handler()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(restrictions.at(-1).allow, [])

  // fish 工具重新注册后，tools/change 必须补建隔离，而不是让主控永久看到全局工具。
  fishReady = true
  for (const handler of handlers.get('tools/change') ?? []) handler()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(restrictions.length, 3)
  assert.deepEqual(restrictions.at(-1).allow, ['fish_catalog'])
  assert.equal(guards.length, 3)
})

test('鱼群子代理 preset 识别与主控入口保留', async () => {
  assert.equal(isFishSubagentPreset('fish-scene-builder'), true)
  assert.equal(isFishSubagentPreset('fish-commander'), false)
  assert.equal(isFishSubagentPreset('standard'), false)

  const { ctx, service, dir } = await makeService()
  try {
    ctx.agentPresets.definitions.set('fish-commander', { id: 'fish-commander', plugins: [] })
    ctx.agentPresets.definitions.set('fish-scene-builder', { id: 'fish-scene-builder', plugins: [] })
    const restore = installPresetIsolation(ctx, service)
    await assert.rejects(() => ctx.agentPresets.select({}, 'fish-scene-builder'), /直接选择/)
    assert.equal(await ctx.agentPresets.select({}, 'fish-commander'), 'fish-commander')
    assert.equal((await service.listAllPresets()).length, 2)
    restore()
    assert.equal(await ctx.agentPresets.select({}, 'fish-scene-builder'), 'fish-scene-builder')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
