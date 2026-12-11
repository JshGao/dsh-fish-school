/**
 * 鱼群战术的离线单元测试：用 Node 内置 test runner 与最小 mock 的 Host 上下文，
 * 验证 preset 编译、任务书渲染、持久化、注册/回滚与派发逻辑。
 *
 * 运行：node --test test/
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import { FishSchoolService, validateConfig } from '../lib/service.js'
import { SpecStore } from '../lib/store.js'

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
  const services = { agentPresets: presets, subagents, agents: { get: () => undefined }, skills }
  const unavailable = new Set(missingServices)
  const ctx = {
    presets,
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
    budget: '≤15 次工具调用',
  })
  const text = renderTaskBook(task, { preset: 'fish-scout', structuredReport: false })
  for (const expected of ['# 任务书', '## 1. 目标', '## 4. 输入', '## 5. 范围边界', '## 6. 验收标准', '## 7. 交付物', '## 8. 预算', '回报格式', 'fish-scout']) {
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
      { preset, objective: '实现登出接口', write_scope: ['src/auth/**'] },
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
      { preset, objective: 'v2 任务', contract_version: 2, request_key: 'r1', limits: { tool_calls: 10 } },
    ], undefined)
    const promptOf = index => ctx.subagents.calls[index].prompt[0].text
    assert.match(promptOf(0), /范围边界（原文照录，逐条遵守）/)
    assert.match(promptOf(0), /- 只改 docs\//)
    assert.match(promptOf(0), /回报格式（必须严格遵守）/)
    assert.match(promptOf(1), /工具调用上限：10 次/)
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

test('guard blocks writes for read-only tasks and enforces tool budget', async () => {
  const { service, ctx, dir } = await makeService()
  try {
    const { preset } = await service.savePreset({ name: '侦察', persona: '你是侦察鱼。', capabilities: ['files-read'] })
    const parent = { id: 'root-guard', session: { header: { cwd: '/tmp' } }, options: {} }
    const deployed = await service.deploy(parent, [
      { preset, objective: '只读侦察', name: 'scout-a' },
      { preset, objective: '带预算的侦察', name: 'scout-b', contract_version: 2, limits: { tool_calls: 2 } },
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
    // 预算：两次工作调用后第三次被拒绝（协调工具不计）
    assert.equal(await service.guardToolCall(childB, 'read', {}, 'b1'), undefined)
    assert.equal(await service.guardToolCall(childB, 'read', {}, 'b2'), undefined)
    const deniedBudget = await service.guardToolCall(childB, 'glob', {}, 'b3')
    assert.equal(deniedBudget?.kind, 'deny')
    assert.match(deniedBudget.reason, /预算已用完/)
    assert.equal(await service.guardToolCall(childB, 'fish_report', {}, 'b4'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('managed delegation enforces authorization, presets, scope, budget and depth', async () => {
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
      limits: { tool_calls: 20 },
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
    // 3) 预算超父剩余 → 拒绝
    const overBudget = await service.deploy(leadAgent, [{ preset, objective: '细节 2', limits: { tool_calls: 25 } }])
    assert.match(overBudget.deployed[0].error, /超出父任务剩余额度/)
    // 4) 正常细节鱼 → 通过，depth=2，parentTaskId 正确
    const ok = await service.deploy(leadAgent, [{ preset, objective: '细节 3', write_scope: ['src/a/part/**'], limits: { tool_calls: 8 } }])
    assert.equal(ok.deployed[0].status, 'started')
    const ledger = await service.ledgerForRootId(parent.id)
    const child = ledger.task(ok.deployed[0].task_id)
    assert.equal(child.parentTaskId, leadTaskId)
    assert.equal(child.depth, 2)
    // 5) 细节鱼没有委派授权 → 再次派发被拒绝（细节鱼会话是本次第 2 个激活）
    const detailAgent = { id: `child-${ctx.subagents.calls.length}`, root: parent, options: { subagentDepth: 2 }, session: { header: { cwd: '/tmp' } } }
    const detailRes = await service.deploy(detailAgent, [{ preset, objective: '细节的细节' }])
    assert.match(detailRes.deployed[0].error, /没有二级派工授权|委派额度/)
    // 6) 模块负责人额度用完 → 拒绝
    // 已派 1 条（ok）；再派 1 条用满 2 条
    const second = await service.deploy(leadAgent, [{ preset, objective: '细节 4', limits: { tool_calls: 1 } }])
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
