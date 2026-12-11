/**
 * 鱼群战术：Host 侧服务。
 *
 * 职责：
 * 1. 持有子代理 preset 的规格（`presets/*.json`），启动时注册到 AgentPresetRegistry。
 * 2. 为主控工具提供能力目录、preset 的创建/更新/删除、任务派发与鱼群状态。
 *
 * 安全性：动态 preset 只能组合**已安装的 DSH 插件包**，与 DSH 既有 preset 机制
 * 的安全边界一致；本服务不引入任意代码执行。
 */

import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { CAPABILITIES, BASE_CAPABILITY_IDS, capabilityAvailability, capabilityById, inferCapabilities } from './capabilities.js'
import { SpecStore } from './store.js'
import {
  buildPresetDefinition,
  describeSpec,
  FishSpecError,
  normalizePresetId,
  normalizeSpec,
  SKILL_NAME_PATTERN,
  summarizeSpec,
} from './presets.js'
import { cloneJson, oneLine, slugify, truncate } from './text.js'
import { renderTaskBook, taskFromInput } from './taskbook.js'
import {
  TASK_STATUS,
  TaskLedger,
  normalizeReceipt,
  taskView,
} from './ledger.js'

/** 鱼群战术的领域错误。 */
export class FishSchoolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FishSchoolError'
  }
}

/** 默认状态目录。 */
function defaultStateDir() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'fish-school')
}

/** 本包内置技能源目录（`<package>/skills`）。 */
function sourceSkillsDir() {
  return fileURLToPath(new URL('../skills/', import.meta.url))
}

/** 递归复制目录（覆盖写），用于把包内技能同步到用户可编辑的技能目录。 */
async function copyDirectory(source, target) {
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await copyDirectory(from, to)
    else if (entry.isFile()) await writeFile(to, await readFile(from))
  }
}

/**
 * 组装 ctx.skills.list 的查询选项：scope 决定能看到哪个 preset 层注册的技能，
 * cwd 决定项目根技能目录的解析。
 * @param {object} context { agent, cwd, signal }
 * @returns {object}
 */
function skillLookupOptions({ agent, cwd, signal } = {}) {
  return {
    ...(cwd === undefined ? {} : { cwd }),
    ...(signal === undefined ? {} : { signal }),
    ...(agent === undefined ? {} : { scope: agent }),
  }
}

/** 判断一个名字是否可作为子代理名。 */
const AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** 只读任务中禁止的写文件工具。 */
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/** 不计入工作预算的协调工具（提交回执、查台账、维护清单）。 */
const COORDINATION_TOOL_NAMES = new Set([
  'fish_report', 'fish_crew', 'fish_deploy', 'fish_plan', 'todo_write', 'ask_user_question', 'skill', 'present',
])

/** 规范化写作用域，用于重叠检查。 */
function normalizeScope(scope) {
  return String(scope)
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .replace(/^\.\//, '')
}

/** 判断两个写作用域是否重叠。 */
function scopesOverlap(left, right) {
  const a = normalizeScope(left)
  const b = normalizeScope(right)
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`) || a.startsWith('*') || b.startsWith('*')
}

/** 默认配置。 */
const DEFAULT_CONFIG = {
  stateDir: defaultStateDir(),
  presetPrefix: 'fish-',
  orderBase: 100,
  deployProvider: 'spawn',
  maxFishPerDeploy: 6,
  bundledSkillsDir: undefined,
  reportContract: true,
  // 受管模式：台账 + 结构化回执 + caller 投递。false 时回退到旧行为（parent 投递、文本回执）。
  managed: true,
  // 受管派发的投递方式：caller 由服务消费结果并按回执通知；parent 保留宿主原生完成通知。
  delivery: 'caller',
  // 显式深度上限；省略时读取宿主 subagent 配置。
  maxDepth: undefined,
  // fish_crew 等待的默认与最大时长（毫秒）。
  waitTimeoutMs: 30000,
  maxWaitTimeoutMs: 300000,
  // 单步输入观测阈值：超过提醒、超过交接建议（仅记录，不阻塞）。
  inputWarningTokens: 32000,
  inputHandoffTokens: 64000,
}

/**
 * 校验并补齐插件配置（不依赖 schemastery，保持本包零第三方依赖）。
 * @param {object} config 插件行 config。
 * @returns {typeof DEFAULT_CONFIG} 完整配置。
 */
export function validateConfig(config = {}) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('fish-school: config 必须是对象')
  }
  const known = new Set(Object.keys(DEFAULT_CONFIG))
  for (const key of Object.keys(config)) {
    if (!known.has(key)) throw new Error(`fish-school: 未知配置字段 ${JSON.stringify(key)}；可用：${[...known].join(', ')}`)
  }
  const settings = { ...DEFAULT_CONFIG, ...config }
  if (typeof settings.stateDir !== 'string' || settings.stateDir.trim() === '') {
    throw new Error('fish-school: stateDir 必须是非空字符串')
  }
  if (typeof settings.presetPrefix !== 'string' || !/^[a-z][a-z0-9-]*$/.test(settings.presetPrefix)) {
    throw new Error('fish-school: presetPrefix 必须匹配 /^[a-z][a-z0-9-]*$/')
  }
  if (!Number.isSafeInteger(settings.orderBase) || settings.orderBase < 0) {
    throw new Error('fish-school: orderBase 必须是非负整数')
  }
  if (typeof settings.deployProvider !== 'string' || settings.deployProvider.trim() === '') {
    throw new Error('fish-school: deployProvider 必须是非空字符串')
  }
  if (!Number.isSafeInteger(settings.maxFishPerDeploy) || settings.maxFishPerDeploy < 1 || settings.maxFishPerDeploy > 32) {
    throw new Error('fish-school: maxFishPerDeploy 必须是 1–32 的整数')
  }
  if (settings.bundledSkillsDir === undefined) settings.bundledSkillsDir = join(settings.stateDir, 'skills')
  if (typeof settings.bundledSkillsDir !== 'string' || settings.bundledSkillsDir.trim() === '') {
    throw new Error('fish-school: bundledSkillsDir 必须是非空字符串')
  }
  if (typeof settings.reportContract !== 'boolean') throw new Error('fish-school: reportContract 必须是布尔值')
  if (typeof settings.managed !== 'boolean') throw new Error('fish-school: managed 必须是布尔值')
  if (settings.delivery !== 'caller' && settings.delivery !== 'parent') {
    throw new Error("fish-school: delivery 必须是 'caller' 或 'parent'")
  }
  if (settings.maxDepth !== undefined && (!Number.isSafeInteger(settings.maxDepth) || settings.maxDepth < 0)) {
    throw new Error('fish-school: maxDepth 必须是非负整数或省略')
  }
  if (!Number.isSafeInteger(settings.waitTimeoutMs) || settings.waitTimeoutMs < 1) {
    throw new Error('fish-school: waitTimeoutMs 必须是正整数')
  }
  if (!Number.isSafeInteger(settings.maxWaitTimeoutMs) || settings.maxWaitTimeoutMs < settings.waitTimeoutMs) {
    throw new Error('fish-school: maxWaitTimeoutMs 必须是不小于 waitTimeoutMs 的整数')
  }
  if (!Number.isSafeInteger(settings.inputWarningTokens) || settings.inputWarningTokens < 1) {
    throw new Error('fish-school: inputWarningTokens 必须是正整数')
  }
  if (!Number.isSafeInteger(settings.inputHandoffTokens) || settings.inputHandoffTokens < settings.inputWarningTokens) {
    throw new Error('fish-school: inputHandoffTokens 必须是不小于 inputWarningTokens 的整数')
  }
  return settings
}

/**
 * 鱼群战术服务。
 */
export class FishSchoolService {
  /** @type {SpecStore} */
  store

  /** @type {Map<string, () => Promise<void>>} preset id → 注销函数 */
  registrations = new Map()

  /** @type {Map<string, Promise<TaskLedger>>} 根会话 ID → 台账 */
  ledgers = new Map()

  /** @type {Map<string, Set<object>>} 根会话 ID → 等待修订号的 waiter */
  waiters = new Map()

  /** @type {Map<string, {rootId: string, taskId: string}>} 子会话 ID → 台账任务 */
  taskIndex = new Map()

  /** @type {Map<string, string>} 子会话 ID → runId（start 事件先于 deploy 更新时暂存） */
  pendingRunIds = new Map()

  /** @type {Map<string, {tool_calls: number, images: number}>} 任务 ID → 运行时预算计数 */
  usageCounters = new Map()

  /** @type {Map<string, {verdict: object | undefined}>} 工具调用 ID → 守卫结论（多 preset 监听器去重） */
  guardedCalls = new Map()

  /** @type {string[]} 启动/运行过程中的问题，供 catalog 展示。 */
  problems = []

  constructor(ctx, settings) {
    this.ctx = ctx
    this.config = settings
    this.store = new SpecStore(this.config.stateDir)
    this.loadingLedgers = new Map()
  }

  /**
   * 把包内 `skills/` 同步到 `bundledSkillsDir`（默认 `<stateDir>/skills`）。
   * preset 的 skill-filesystem 以该目录作为 bundled 根，因此用户可以直接在这里
   * 增改技能；升级插件时内置技能会被刷新。
   */
  async syncBundledSkills() {
    try {
      await copyDirectory(sourceSkillsDir(), this.config.bundledSkillsDir)
    } catch (error) {
      this.problems.push(`同步内置技能失败：${String(error)}`)
    }
  }

  /** 启动：加载持久化规格并注册为 DSH preset。 */
  async start() {
    const ctx = this.ctx
    // 子代理生命周期事件：把 runId 与结束原因写进任务台账，并唤醒等待者。
    ctx.on('subagent/start', (info) => {
      void this.noteRunStarted(info).catch(() => {})
    })
    ctx.on('subagent/end', (info) => {
      void this.noteRunEnded(info).catch(() => {})
    })
    // 单步输入观测：Host scope 能收到所有会话的 assistant/message usage。
    ctx.on('session/event', (session, event) => {
      if (event?.type !== 'assistant/message') return
      const usage = event.data?.usage
      if (usage === undefined) return
      try {
        this.noteStepUsage(session.id, usage)
      } catch { /* 观测失败不影响会话 */ }
    })
    await this.syncBundledSkills()
    await this.loadPersisted()
    await this.writeStatus()
  }

  /**
   * 把当前 roster、能力可用性与注册情况写到 `<stateDir>/status.json`。
   * 这是给用户与排障用的只读诊断文件，写入失败不影响主流程。
   */
  async writeStatus() {
    try {
      const presets = this.ctx.get('agentPresets')
      const roster = presets === undefined ? [] : await presets.list()
      const availability = capabilityAvailability(this.ctx)
      const status = {
        updatedAt: new Date().toISOString(),
        stateDir: this.config.stateDir,
        presets: roster.map(row => ({ id: row.id, name: row.name, broken: row.broken })),
        capabilities: [...availability.entries()].map(([id, missing]) => ({ id, missing })),
        registrations: [...this.registrations.keys()],
        problems: this.problems,
      }
      await mkdir(this.config.stateDir, { recursive: true })
      await writeFile(join(this.config.stateDir, 'status.json'), `${JSON.stringify(status, null, 2)}\n`, 'utf8')
    } catch (error) {
      this.problems.push(`写入 status.json 失败：${String(error)}`)
    }
  }

  /** 停止：注销本服务注册的全部 preset，并释放等待者。 */
  async stop() {
    for (const [, set] of this.waiters) {
      for (const waiter of [...set]) {
        clearTimeout(waiter.timer)
        waiter.resolve({ changed: false, revision: waiter.revisionAtWait })
      }
    }
    this.waiters.clear()
    for (const [id, unregister] of [...this.registrations]) {
      try {
        await unregister()
      } catch (error) {
        this.problems.push(`注销 ${id} 失败：${String(error)}`)
      }
    }
    this.registrations.clear()
  }

  /** 读取磁盘上的规格并注册为 DSH preset。 */
  async loadPersisted() {
    const specs = await this.store.load()
    this.problems = [...this.store.problems]
    for (const spec of specs) {
      try {
        await this.registerSpec(spec)
      } catch (error) {
        this.problems.push(`注册 ${spec.id} 失败：${String(error)}`)
      }
    }
  }

  /** 编译并注册一份规格，返回激活状态。 */
  async registerSpec(spec) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) throw new FishSchoolError('当前部署没有可用的 AgentPreset 服务，无法创建子代理 preset')
    const definition = buildPresetDefinition(spec, { bundledSkillDir: this.config.bundledSkillsDir })
    const unregister = await presets.register(definition)
    try {
      const row = await this.verifyActivation(spec.id)
      if (row?.broken !== undefined) {
        await unregister()
        throw new FishSchoolError(`preset ${spec.id} 激活失败：${row.broken}`)
      }
      this.registrations.set(spec.id, unregister)
      return { preset: spec.id, activation: 'ok' }
    } catch (error) {
      if (!this.registrations.has(spec.id)) {
        // 未登记成功时确保释放本次注册。
        try { await unregister() } catch { /* 注册回滚失败不掩盖原始错误 */ }
      }
      throw error
    }
  }

  /** 等待 registry 完成审计并返回该 preset 的当前行。 */
  async verifyActivation(id) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) return undefined
    const rows = await presets.list()
    return rows.find(row => row.id === id)
  }

  /**
   * 注册或更新一份规格。
   * @returns {Promise<object>} 摘要与警告。
   */
  async savePreset(input, context = {}) {
    if (input === null || typeof input !== 'object') throw new FishSchoolError('preset 参数必须是对象')
    let existingId
    let candidateId
    const target = typeof input.preset === 'string' ? input.preset.trim() : ''
    if (target !== '') {
      if (this.store.has(target)) existingId = target
      else if (await this.rosterHas(target)) {
        throw new FishSchoolError(
          `preset ${target} 是 DSH 原生 preset，不能通过鱼群修改；请用不同的 id 创建新 preset（可用 base 参数继承它的能力集）`,
        )
      } else candidateId = target
    } else if (typeof input.id === 'string' && input.id.trim() !== '') {
      const normalized = normalizePresetId(input.id, this.config.presetPrefix)
      if (this.store.has(normalized)) existingId = normalized
      else candidateId = normalized
    } else {
      candidateId = await this.uniqueId(`${this.config.presetPrefix}${slugify(input.name ?? 'fish')}`)
    }
    const existing = existingId === undefined ? undefined : this.store.get(existingId)

    // 从原生 preset 派生能力集。
    let derived = {}
    if (existingId === undefined && typeof input.base === 'string' && input.base.trim() !== '') {
      derived = await this.deriveFromBase(input.base.trim())
    }

    const raw = {
      ...input,
      id: candidateId,
      capabilities: input.capabilities ?? derived.capabilities,
    }
    const spec = normalizeSpec(raw, {
      prefix: this.config.presetPrefix,
      orderBase: this.config.orderBase,
      existingId,
      existing,
    })
    this.assertCapabilitiesAvailable(spec)

    const previous = this.registrations.get(spec.id)
    if (previous !== undefined) {
      await previous()
      this.registrations.delete(spec.id)
    }
    try {
      await this.registerSpec(spec)
    } catch (error) {
      if (existing !== undefined) {
        try { await this.registerSpec(existing) } catch { /* 回滚失败已记录在错误中 */ }
      }
      throw new FishSchoolError(`注册 preset ${spec.id} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
    await this.store.write(spec)
    await this.writeStatus()
    const warnings = []
    if (spec.skills.length > 0) {
      const missing = await this.missingSkills(spec.skills, context)
      if (missing.length > 0) warnings.push(`以下技能当前不存在，子代理将无法加载：${missing.join('、')}`)
    }
    return {
      ...summarizeSpec(spec, { activation: 'ok' }),
      warnings,
      message: previous === undefined ? `已创建子代理 preset ${spec.id}，现在可以用 fish_deploy 派发。` : `已更新子代理 preset ${spec.id}。`,
    }
  }

  /** 检查能力依赖的 Host 服务是否齐全。 */
  assertCapabilitiesAvailable(spec) {
    const availability = capabilityAvailability(this.ctx)
    const unavailable = []
    for (const id of [...BASE_CAPABILITY_IDS, ...spec.capabilities]) {
      const missing = availability.get(id)
      if (missing !== undefined && missing.length > 0) unavailable.push(`${id}（缺少 Host 服务：${missing.join(', ')}）`)
    }
    if (unavailable.length > 0) {
      throw new FishSchoolError(`以下能力在当前部署不可用：${unavailable.join('；')}。详见 fish_catalog 的 unavailable 标记。`)
    }
  }

  /** 该 id 是否已被 DSH roster 占用（含原生与自建）。 */
  async rosterHas(id) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) return false
    const rows = await presets.list()
    return rows.some(row => row.id === id)
  }

  /** 生成一个当前未被占用的 preset id。 */
  async uniqueId(base) {
    const root = base.replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || this.config.presetPrefix + 'fish'
    if (!(await this.rosterHas(root)) && !this.store.has(root)) return root
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${root}-${index}`
      if (!(await this.rosterHas(candidate)) && !this.store.has(candidate)) return candidate
    }
    throw new FishSchoolError('无法为子代理生成唯一的 preset id，请显式提供 id')
  }

  /** 从已有 preset 派生能力集。 */
  async deriveFromBase(baseId) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) throw new FishSchoolError('当前部署没有可用的 AgentPreset 服务')
    const row = await presets.resolve(baseId)
    if (row.broken !== undefined) throw new FishSchoolError(`base preset ${baseId} 当前不可用：${row.broken}`)
    const inventory = await presets.compositionInventory()
    const composition = inventory.find(item => item.id === baseId)
    const rows = composition?.rows ?? []
    const inferred = inferCapabilities(rows)
    const mapped = []
    for (const id of inferred) {
      if (id === 'files') { mapped.push('files-read', 'files-write'); continue }
      if (id === 'fish-tools') continue
      if (capabilityById(id) !== undefined) mapped.push(id)
    }
    return { capabilities: mapped }
  }

  /** 查询不存在的技能名（带调用 agent 的 scope 与 cwd，才能看到 preset 层技能）。 */
  async missingSkills(names, context = {}) {
    const skills = this.ctx.get('skills')
    if (skills === undefined) return []
    try {
      const summaries = await skills.list(skillLookupOptions(context))
      const available = new Set(summaries.map(summary => summary.name))
      return names.filter(name => !available.has(name))
    } catch {
      return []
    }
  }

  /** 删除一份自建规格并注销 preset。 */
  async deletePreset(id) {
    const spec = this.store.get(id)
    if (spec === undefined) {
      throw new FishSchoolError(`preset ${id} 不是鱼群自建的 preset，不能删除（原生 preset 请通过插件管理调整）`)
    }
    const unregister = this.registrations.get(id)
    if (unregister !== undefined) {
      await unregister()
      this.registrations.delete(id)
    }
    await this.store.remove(id)
    await this.writeStatus()
    return { deleted: id }
  }

  /** 能力目录 + 现有 preset 摘要 + 技能。 */
  async catalog(context = {}) {
    const presets = this.ctx.get('agentPresets')
    const roster = presets === undefined ? [] : await presets.list()
    const compositions = presets === undefined ? [] : await presets.compositionInventory()
    const compositionById = new Map(compositions.map(item => [item.id, item]))
    const availability = capabilityAvailability(this.ctx)
    const skills = await this.listSkills(context)

    const presetEntries = roster.map((row) => {
      const spec = this.store.get(row.id)
      if (spec !== undefined) {
        return {
          preset: row.id,
          name: row.name ?? row.id,
          description: row.description ?? '',
          origin: 'fish',
          broken: row.broken,
          summary: summarizeSpec(spec),
        }
      }
      const composition = compositionById.get(row.id)
      const modules = (composition?.rows ?? [])
        .filter(entry => entry.enabled !== false)
        .map(entry => ({ name: entry.moduleName }))
      return {
        preset: row.id,
        name: row.name ?? row.id,
        description: row.description ?? '',
        origin: 'builtin',
        broken: row.broken,
        summary: {
          capabilities: inferCapabilities(modules),
          modules: modules.map(entry => entry.name),
        },
      }
    })

    const capabilityEntries = [...CAPABILITIES, ...BASE_CAPABILITY_IDS.map(id => capabilityById(id))].map((capability) => {
      const missing = availability.get(capability.id) ?? []
      return {
        id: capability.id,
        name: capability.name,
        summary: capability.summary,
        tags: capability.tags,
        readOnly: capability.readOnly,
        base: BASE_CAPABILITY_IDS.includes(capability.id),
        unavailable: missing.length === 0 ? undefined : `缺少 Host 服务：${missing.join(', ')}`,
      }
    })

    const subagents = this.ctx.get('subagents')
    const hostMaxDepth = subagents !== undefined && typeof subagents.resolveMaxDepth === 'function'
      ? subagents.resolveMaxDepth(undefined)
      : undefined
    return {
      presets: presetEntries,
      capabilities: capabilityEntries,
      skills,
      stateDir: this.config.stateDir,
      maxFishPerDeploy: this.config.maxFishPerDeploy,
      managed: this.config.managed,
      ...(hostMaxDepth === undefined ? {} : { hostMaxDepth }),
      problems: [...this.problems],
    }
  }

  /** 列出当前可用技能（按调用 agent 的 scope 与 cwd 解析预设层技能）。 */
  async listSkills(context = {}) {
    const skills = this.ctx.get('skills')
    if (skills === undefined) return []
    try {
      const summaries = await skills.list(skillLookupOptions(context))
      return summaries
        .filter(summary => summary.modelInvocable !== false)
        .map(summary => ({ name: summary.name, description: oneLine(summary.description, 200) }))
    } catch (error) {
      this.problems.push(`读取技能目录失败：${String(error)}`)
      return []
    }
  }

  /** 一个 preset 的详细信息。 */
  async presetDetail(id) {
    const spec = this.store.get(id)
    if (spec !== undefined) {
      const row = await this.verifyActivation(id)
      const definition = buildPresetDefinition(spec, { bundledSkillDir: this.config.bundledSkillsDir })
      return {
        ...describeSpec(spec, { activation: row?.broken === undefined ? 'ok' : `broken: ${row.broken}` }),
        implementation: 'fish',
        compiledPlugins: summarizePlugins(definition.plugins),
      }
    }
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) throw new FishSchoolError('当前部署没有可用的 AgentPreset 服务')
    const row = await presets.resolve(id)
    const inventory = await presets.compositionInventory()
    const composition = inventory.find(item => item.id === id)
    let yaml
    try {
      yaml = await presets.readDocument(id)
    } catch {
      yaml = undefined
    }
    return {
      preset: id,
      name: row.id,
      origin: 'builtin',
      activation: row.broken === undefined ? 'ok' : `broken: ${row.broken}`,
      plugins: (composition?.rows ?? []).map(entry => ({
        module: entry.moduleName,
        enabled: entry.enabled,
      })),
      ...(yaml === undefined ? {} : { definedAs: truncate(yaml.content, 20000) }),
    }
  }

  /**
   * 派发一批子代理：登记任务台账、渲染任务书、启动受管子会话，并异步收尾。
   *
   * @param {object} parent 调用工具的 Agent（主控或模块负责人）。
   * @param {object[]} fishes 原始鱼参数（未渲染）。
   * @param {AbortSignal | undefined} signal 工具取消信号。
   * @param {object} [options] { reportContract, parentCwd }
   * @returns {Promise<object>} 派发结果、警告与台账修订号。
   */
  async deploy(parent, fishes, signal, options = {}) {
    if (!Array.isArray(fishes) || fishes.length === 0) throw new FishSchoolError('至少需要一条鱼')
    if (fishes.length > this.config.maxFishPerDeploy) {
      throw new FishSchoolError(`一次最多派发 ${this.config.maxFishPerDeploy} 条鱼（当前 ${fishes.length} 条）；请拆成多批，避免上下文与成本失控`)
    }
    const presets = this.ctx.get('agentPresets')
    const subagents = this.ctx.get('subagents')
    if (presets === undefined) throw new FishSchoolError('当前部署没有可用的 AgentPreset 服务')
    if (subagents === undefined) throw new FishSchoolError('当前部署没有可用的 subagent 服务')

    const root = subagents.rootOf(parent)
    const ledger = await this.ledgerForRootId(root.id)
    const parentTask = ledger.taskForChild(parent.id)
    const parentDepth = Number.isSafeInteger(parent.options?.subagentDepth) ? parent.options.subagentDepth : 0
    const parentCwd = options.parentCwd ?? parent.session?.header?.cwd
    const reportContract = options.reportContract ?? this.config.reportContract
    const managed = this.config.managed
    const warnings = []
    const results = []
    const usedNames = new Set()
    const reservations = []
    const activeWrites = []
    // 祖先任务的范围不算冲突：子范围本就取自父范围，父级写入由 pre-execute 守卫约束。
    const ancestorIds = new Set()
    let ancestor = parentTask
    while (ancestor !== undefined) {
      ancestorIds.add(ancestor.taskId)
      ancestor = ancestor.parentTaskId === null ? undefined : ledger.task(ancestor.parentTaskId)
    }
    for (const task of ledger.tasks.values()) {
      if (task.status !== TASK_STATUS.running && task.status !== TASK_STATUS.pending) continue
      if (ancestorIds.has(task.taskId)) continue
      for (const scope of task.writeScope) activeWrites.push({ name: task.name ?? task.preset, scope })
    }

    for (const rawFish of fishes) {
      const task = taskFromInput(rawFish ?? {})
      const presetId = String(rawFish?.preset ?? '').trim()
      if (presetId === '') {
        results.push({ preset: undefined, error: '缺少 preset' })
        continue
      }
      let row
      try {
        row = await presets.resolve(presetId)
      } catch (error) {
        results.push({ preset: presetId, error: `未知 preset：${error instanceof Error ? error.message : String(error)}` })
        continue
      }
      if (row.broken !== undefined) {
        results.push({ preset: presetId, error: `preset 不可用：${row.broken}` })
        continue
      }
      if (task.objective === '') {
        results.push({ preset: presetId, error: '缺少 objective（任务目标）' })
        continue
      }

      // 需求引用必须能在需求表中解析；未知引用在激活前拒绝。
      let requirements = []
      try {
        requirements = ledger.resolveRequirements(task.requirementRefs ?? [])
      } catch (error) {
        results.push({ preset: presetId, error: `需求引用无法解析：${error instanceof Error ? error.message : String(error)}` })
        continue
      }

      // 派工去重：同一父任务下的 request_key 只登记一次；参数冲突则明确报错。
      if (task.requestKey !== undefined) {
        const existing = ledger.findByRequest(parentTask?.taskId, task.requestKey)
        if (existing !== undefined) {
          if (existing.preset !== presetId || existing.objective !== task.objective) {
            results.push({
              preset: presetId,
              request_key: task.requestKey,
              error: `request_key ${JSON.stringify(task.requestKey)} 已用于另一条任务（preset 或目标不同），拒绝重复登记`,
            })
            continue
          }
          results.push({
            task_id: existing.taskId,
            name: existing.name,
            preset: existing.preset,
            status: 'duplicate',
            note: '该 request_key 已派发过，返回原任务',
          })
          continue
        }
      }

      const writeScope = (rawFish.write_scope ?? rawFish.writeScope ?? []).map(item => String(item))
      // 任务依赖：被依赖任务必须存在且已经完成。
      const dependsOn = (task.dependsOn ?? []).map(String)
      let dependencyError
      for (const dependencyId of dependsOn) {
        const dependency = ledger.task(dependencyId)
        if (dependency === undefined) {
          dependencyError = `依赖的任务 ${dependencyId} 不在本台账中。`
          break
        }
        if (dependency.status !== TASK_STATUS.done && dependency.status !== TASK_STATUS.partial) {
          dependencyError = `依赖的任务 ${dependencyId} 尚未完成（当前 ${dependency.status}）；先等它结束再派。`
          break
        }
      }
      if (dependencyError !== undefined) {
        results.push({ preset: presetId, objective: truncate(oneLine(task.objective, 120), 120), error: dependencyError })
        continue
      }
      // 独占资源：同一资源不能并行占用（浏览器 profile、端口、公共输出目录等）。
      const exclusiveResources = (task.exclusiveResources ?? []).map(String)
      const busyResources = new Map()
      for (const item of ledger.tasks.values()) {
        if (item.status !== TASK_STATUS.running && item.status !== TASK_STATUS.pending) continue
        for (const resource of item.exclusiveResources ?? []) busyResources.set(resource, item.name ?? item.taskId)
      }
      for (const item of reservations) {
        for (const resource of item.resources ?? []) busyResources.set(resource, item.name)
      }
      let resourceConflict
      for (const resource of exclusiveResources) {
        const holder = busyResources.get(resource)
        if (holder !== undefined) {
          resourceConflict = `独占资源 \`${resource}\` 正被 ${holder} 占用；等它结束或换一份资源（独立 profile/端口/目录）。`
          break
        }
      }
      if (resourceConflict !== undefined) {
        results.push({ preset: presetId, objective: truncate(oneLine(task.objective, 120), 120), error: resourceConflict })
        continue
      }
      let conflict
      for (const scope of writeScope) {
        for (const other of [...activeWrites, ...reservations]) {
          if (scopesOverlap(scope, other.scope) && conflict === undefined) {
            conflict = { other, scope }
          }
        }
      }
      // 写作用域冲突在启动前拒绝：并行写同一片文件会互相覆盖，排队语义由调用方决定。
      if (conflict !== undefined) {
        results.push({
          preset: presetId,
          objective: truncate(oneLine(task.objective, 120), 120),
          error: `写作用域冲突：${conflict.other.name} 的 \`${conflict.other.scope}\` 与本次 \`${conflict.scope}\` 重叠；`
            + '请改用互斥范围，或等前一条任务结束后再派。',
        })
        continue
      }

      const requestedName = typeof rawFish.name === 'string' ? rawFish.name.trim() : ''
      let name = requestedName
      if (name !== '' && (!AGENT_NAME_PATTERN.test(name) || name === 'lead')) {
        warnings.push(`子代理名 ${JSON.stringify(name)} 不合法（小写字母开头、只含小写字母数字连字符、≤32），已改用自动命名`)
        name = ''
      }
      if (name !== '' && usedNames.has(name)) {
        warnings.push(`子代理名 ${JSON.stringify(name)} 重复，已改用自动命名`)
        name = ''
      }
      if (name !== '') usedNames.add(name)

      let limits
      try {
        limits = normalizeLimits(task.limits)
      } catch (error) {
        results.push({ preset: presetId, error: error instanceof Error ? error.message : String(error) })
        continue
      }
      const cwd = resolveCwd(parentCwd, rawFish.cwd)
      const model = this.resolveModel(rawFish.model, presetId)
      const agentOptions = model === undefined
        ? undefined
        : {
            provider: model.provider,
            model: model.model,
            ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
          }
      const hostMax = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth(undefined) : undefined
      const caps = [this.config.maxDepth, hostMax].filter(value => Number.isSafeInteger(value))
      const maxDepth = caps.length === 0 ? undefined : Math.min(...caps)

      const hostMaxForCheck = typeof subagents.resolveMaxDepth === 'function' ? subagents.resolveMaxDepth(undefined) : undefined
      if (task.delegation !== undefined && hostMaxForCheck !== undefined && parentDepth + 2 > hostMaxForCheck) {
        warnings.push(
          `宿主委派深度上限为 ${hostMaxForCheck}，低于「你 + 模块负责人 + 细节鱼」所需深度；`
          + '本次 delegation 授权将无法真正生效。可提高宿主 subagent.maxDepth，或由你直接派细节鱼。',
        )
      }
      const delegationError = validateChildDeploy(ledger, parentTask, task, presetId, writeScope, limits, hostMaxForCheck === undefined ? this.config.maxDepth : hostMaxForCheck)
      if (delegationError !== undefined) {
        results.push({ preset: presetId, objective: truncate(oneLine(task.objective, 120), 120), error: delegationError })
        continue
      }
      const record = ledger.createTask({
        parentTaskId: parentTask?.taskId ?? null,
        parentSessionId: parent.id,
        depth: parentDepth + 1,
        preset: presetId,
        name: name === '' ? undefined : name,
        requestKey: task.requestKey,
        requirementRefs: task.requirementRefs ?? [],
        objective: task.objective,
        resolvedCwd: cwd,
        writeScope,
        limits: limits ?? {},
        delegation: task.delegation,
        dependsOn,
        exclusiveResources,
      })

      // v2 契约使用结构化回执；v1 沿用文本契约并保持旧行为。
      const contractVersion = Number.isSafeInteger(task.contractVersion) ? task.contractVersion : 1
      const prompt = renderTaskBook(task, {
        label: truncate(oneLine(task.objective, 80), 80),
        preset: presetId,
        ...(cwd === undefined ? {} : { cwd }),
        reportContract,
        structuredReport: managed && contractVersion >= 2,
        requirements,
      })

      try {
        signal?.throwIfAborted()
        const activation = await subagents.startActivation({
          provider: this.config.deployProvider,
          label: truncate(oneLine(task.objective, 80), 80),
          ...(name === '' ? {} : { name }),
          agentPreset: presetId,
          prompt: [{ type: 'text', text: prompt }],
          parent,
          ...(agentOptions === undefined ? {} : { agentOptions }),
          ...(cwd === undefined ? {} : { cwd }),
          ...(maxDepth === undefined ? {} : { maxDepth }),
          signal,
          delivery: managed ? this.config.delivery : 'parent',
        })
        record.name = activation.name
        record.childSessionId = activation.childId
        ledger.updateTask(record.taskId, {
          status: TASK_STATUS.running,
          name: activation.name,
          childSessionId: activation.childId,
          startedAt: new Date().toISOString(),
        })
        this.taskIndex.set(activation.childId, { rootId: root.id, taskId: record.taskId })
        const earlyRunId = this.pendingRunIds.get(activation.childId)
        if (earlyRunId !== undefined) {
          this.pendingRunIds.delete(activation.childId)
          ledger.updateTask(record.taskId, { runIds: [earlyRunId] })
        }
        // 受管模式由服务消费结果；parent 模式仍消费结果以补全台账，不重复通知。
        void activation.result.then(
          result => this.finalizeFromResult(root.id, record.taskId, result).catch(() => {}),
          error => this.finalizeFromError(root.id, record.taskId, error).catch(() => {}),
        )
        results.push({
          task_id: record.taskId,
          name: activation.name,
          preset: presetId,
          objective: truncate(oneLine(task.objective, 120), 120),
          status: 'started',
        })
        for (const scope of writeScope) reservations.push({ name: activation.name, scope })
        if (exclusiveResources.length > 0) reservations.push({ name: activation.name, scope: '', resources: exclusiveResources })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ledger.updateTask(record.taskId, {
          status: TASK_STATUS.failed,
          diagnostic: message.slice(0, 300),
          endedAt: new Date().toISOString(),
        })
        results.push({ task_id: record.taskId, preset: presetId, objective: truncate(oneLine(task.objective, 120), 120), error: message })
      }
    }
    if (results.some(item => item.status === 'started')) {
      await ledger.flush()
    }
    return {
      deployed: results,
      warnings: [...new Set(warnings)],
      revision: ledger.revision,
      ...(managed
        ? { note: '派工已登记。先做你能并行推进的事，再用 fish_crew({ wait: true, since_revision }) 等待回执；回执是短摘要，完整证据按引用查看。' }
        : { note: '子代理已启动并异步运行；完成时你会自动收到通知。' }),
    }
  }

  /** 解析模型路由：鱼参数优先，其次 preset 规格，最后继承主控。 */
  resolveModel(rawModel, presetId) {
    if (rawModel !== undefined && rawModel !== null) return normalizeModelInput(rawModel)
    const spec = this.store.get(presetId)
    if (spec?.model !== undefined) return spec.model
    return undefined
  }

  /** 取得（或懒加载）根会话的任务台账，并做一次重启对账。 */
  async ledgerForRootId(rootId) {
    const existing = this.ledgers.get(rootId)
    if (existing !== undefined) return existing
    const loading = this.loadingLedgers.get(rootId)
    if (loading !== undefined) return loading
    const promise = (async () => {
      const ledger = new TaskLedger({
        stateDir: this.config.stateDir,
        rootSessionId: rootId,
        onRevision: (id, revision) => this.notifyRevision(id, revision),
      })
      await ledger.load()
      const repaired = ledger.reconcile(childId => this.ctx.agents?.get?.(childId) !== undefined)
      if (repaired > 0) await ledger.flush()
      this.ledgers.set(rootId, ledger)
      this.loadingLedgers.delete(rootId)
      return ledger
    })()
    this.loadingLedgers.set(rootId, promise)
    return promise
  }

  /** 记录子代理 runId，便于区分同一子会话的不同执行。 */
  async noteRunStarted(info) {
    this.pendingRunIds.set(info.id, info.runId)
    const entry = this.taskIndex.get(info.id)
    if (entry === undefined) return
    const ledger = await this.ledgerForRootId(entry.rootId)
    const task = ledger.task(entry.taskId)
    if (task === undefined || task.runIds.includes(info.runId)) return
    ledger.updateTask(task.taskId, { runIds: [...task.runIds, info.runId] })
  }

  /** 记录子代理结束原因；状态由回执或结果收尾逻辑决定。 */
  async noteRunEnded(info) {
    const entry = this.taskIndex.get(info.id)
    if (entry === undefined) return
    const ledger = await this.ledgerForRootId(entry.rootId)
    const task = ledger.task(entry.taskId)
    if (task === undefined) return
    ledger.updateTask(task.taskId, {
      stopReason: info.stopReason,
      endedAt: task.endedAt ?? new Date().toISOString(),
    })
  }

  /** 子代理结果结算：有结构化回执则采用回执状态，否则记 unreported 并附短诊断。 */
  async finalizeFromResult(rootId, taskId, result) {
    const ledger = await this.ledgerForRootId(rootId)
    const task = ledger.task(taskId)
    if (task === undefined) return
    const reported = task.receipts.filter(receipt => receipt.source === 'reported').at(-1)
    if (reported === undefined) {
      const derived = deriveReceipt(result)
      task.receipts.push({ ...derived.receipt, source: 'derived', at: new Date().toISOString() })
      if (task.receipts.length > 8) task.receipts = task.receipts.slice(-8)
      ledger.updateTask(taskId, {
        status: TASK_STATUS.unreported,
        diagnostic: derived.diagnostic,
        ...(derived.receipt.needs === undefined ? {} : { needs: derived.receipt.needs }),
        stopReason: result.stopReason,
        endedAt: task.endedAt ?? new Date().toISOString(),
      })
      return
    }
    ledger.updateTask(taskId, {
      ...(task.status === TASK_STATUS.running || task.status === TASK_STATUS.pending
        ? { status: statusFromOutcome(reported.outcome) }
        : {}),
      stopReason: result.stopReason,
      endedAt: task.endedAt ?? new Date().toISOString(),
    })
  }

  /** 结果结算失败（基础设施异常）。 */
  async finalizeFromError(rootId, taskId, error) {
    const ledger = await this.ledgerForRootId(rootId)
    const task = ledger.task(taskId)
    if (task === undefined) return
    ledger.updateTask(taskId, {
      status: TASK_STATUS.failed,
      diagnostic: `结果结算失败：${error instanceof Error ? error.message : String(error)}`.slice(0, 300),
      endedAt: task.endedAt ?? new Date().toISOString(),
    })
  }

  /**
   * 登记/更新需求表（`fish_plan`）。同一 ID 的新内容产生新版本。
   * @param {object} agent 调用者。
   * @param {object[]} requirements 需求条目。
   * @returns {Promise<object>}
   */
  async planRequirements(agent, requirements) {
    if (!Array.isArray(requirements) || requirements.length === 0) throw new FishSchoolError('requirements 至少需要一条')
    const subagents = this.ctx.get('subagents')
    const root = subagents === undefined ? agent : subagents.rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const versions = ledger.upsertRequirements(requirements)
    await ledger.flush()
    return {
      revision: ledger.revision,
      requirements: versions.map(({ id, version }) => ledger.resolveRequirements([`${id}@${version}`])[0]),
    }
  }

  /**
   * 记录一次模型步骤的单步输入（inputTokens + cacheReadTokens），并在超过阈值时提示交接。
   * 输入量只能观测，不能硬拦截；主控看到 `input_handoff_suggested` 后应安排阶段交接。
   * @param {string} sessionId 会话 ID。
   * @param {{inputTokens?: number, cacheReadTokens?: number}} usage 模型 usage。
   */
  noteStepUsage(sessionId, usage) {
    if (!Number.isFinite(usage?.inputTokens)) return
    const input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
    if (input <= 0) return
    for (const ledger of this.ledgers.values()) {
      const task = ledger.taskForChild(sessionId)
      if (task === undefined) continue
      if (input > (task.usage.inputTokensPeak ?? 0)) {
        task.usage.inputTokensPeak = input
        if (input >= this.config.inputHandoffTokens) task.usage.inputHandoffSuggested = true
      }
      const peak = task.usage.inputTokensPeak
      if (peak >= this.config.inputWarningTokens && task.inputWarned !== true) {
        task.inputWarned = true
        task.updatedAt = new Date().toISOString()
        ledger.touch()
      }
      return
    }
  }

  /**
   * 工具调用守卫（由 worker 插件在 `tools/pre-execute` 中调用）：
   * - 只读任务拒绝写文件工具；
   * - 任务预算在工作调用 dispatch 前原子扣减，超限即拒绝并提示提交 partial 回执。
   * @param {object | undefined} agent 调用工具的 agent。
   * @param {string} toolName 工具名。
   * @param {unknown} _args 工具参数（当前只用于读图计数）。
   * @param {string} [callId] 工具调用 ID；多个 preset 的监听器共用一次结论。
   * @returns {Promise<object | undefined>} deny 决策，或 undefined 表示放行。
   */
  async guardToolCall(agent, toolName, _args, callId) {
    if (callId !== undefined) {
      const cached = this.guardedCalls.get(callId)
      if (cached !== undefined) return cached.verdict
    }
    const verdict = await this.evaluateToolCall(agent, toolName)
    if (callId !== undefined) {
      if (this.guardedCalls.size > 2000) this.guardedCalls.clear()
      this.guardedCalls.set(callId, { verdict })
    }
    return verdict
  }

  /** 实际计算一次工具调用守卫结论。 */
  async evaluateToolCall(agent, toolName) {
    if (agent === undefined) return undefined
    const subagents = this.ctx.get('subagents')
    if (subagents === undefined || typeof subagents.rootOf !== 'function') return undefined
    let root
    try {
      root = subagents.rootOf(agent)
    } catch {
      return undefined
    }
    const ledger = await this.ledgerForRootId(root.id)
    const task = ledger.taskForChild(agent.id)
    if (task === undefined) return undefined
    if (task.writeScope.length === 0 && WRITE_TOOL_NAMES.has(toolName)) {
      return { kind: 'deny', reason: `只读任务不得写文件（${toolName}）。需要改动请提交 blocked 回执，由主控另派施工鱼。` }
    }
    // 父级写权转交：已划给运行中细节鱼的范围，父级不能再写。
    if (WRITE_TOOL_NAMES.has(toolName) && task.writeScope.length > 0) {
      const target = extractWritePath(_args)
      if (target !== undefined) {
        const resolved = normalizeScope(resolveScopePath(task.resolvedCwd, target))
        for (const child of ledger.tasks.values()) {
          if (child.parentTaskId !== task.taskId) continue
          if (child.status !== TASK_STATUS.running && child.status !== TASK_STATUS.pending) continue
          for (const scope of child.writeScope) {
            if (scopeContains(resolveScopePath(task.resolvedCwd, scope), resolved)) {
              return {
                kind: 'deny',
                reason: `\`${scope}\` 已划给你的细节鱼 \`${child.name ?? child.taskId}\`；它结束前你不能写该范围。`
                  + '请先做其他部分，或用 fish_crew 等待它完成。',
              }
            }
          }
        }
      }
    }
    const counted = !COORDINATION_TOOL_NAMES.has(toolName)
    if (!counted) return undefined
    const usage = this.usageFor(task)
    if (task.limits.tool_calls !== undefined && usage.tool_calls >= task.limits.tool_calls) {
      this.markBudgetExhausted(ledger, task, `工具调用预算已用完（${task.limits.tool_calls} 次）`)
      return { kind: 'deny', reason: `工具调用预算已用完（${task.limits.tool_calls} 次）。立即调用 fish_report 提交 partial 回执，别再继续尝试。` }
    }
    if (toolName === 'read_image' && task.limits.images !== undefined && usage.images >= task.limits.images) {
      this.markBudgetExhausted(ledger, task, `读图预算已用完（${task.limits.images} 次）`)
      return { kind: 'deny', reason: `读图预算已用完（${task.limits.images} 次）。改用数值诊断，并尽快提交回执。` }
    }
    usage.tool_calls += 1
    task.usage.toolCalls = usage.tool_calls
    if (toolName === 'read_image') {
      usage.images += 1
      task.usage.images = usage.images
    }
    // 计数在内存中累加，每 10 次落盘一次，避免每次工具调用都写盘。
    if (usage.tool_calls % 10 === 0) void ledger.flush()
    return undefined
  }

  /** 取任务的运行时预算计数（首次从台账恢复）。 */
  usageFor(task) {
    const existing = this.usageCounters.get(task.taskId)
    if (existing !== undefined) return existing
    const counter = {
      tool_calls: Number.isSafeInteger(task.usage?.toolCalls) ? task.usage.toolCalls : 0,
      images: Number.isSafeInteger(task.usage?.images) ? task.usage.images : 0,
    }
    this.usageCounters.set(task.taskId, counter)
    return counter
  }

  /** 预算耗尽时在台账留下阻塞说明（只写一次）。 */
  markBudgetExhausted(ledger, task, message) {
    if (task.needs !== undefined) return
    ledger.updateTask(task.taskId, { needs: `${message}；请提交 partial 回执。` })
  }

  /**
   * 提交一条结构化回执（`fish_report`，子代理侧工具）。
   * @param {object} agent 调用者（受管子代理）。
   * @param {object} raw 原始回执。
   * @returns {Promise<object>}
   */
  async report(agent, raw) {
    const subagents = this.ctx.get('subagents')
    const root = subagents === undefined ? agent : subagents.rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const task = ledger.taskForChild(agent.id)
    if (task === undefined) {
      throw new FishSchoolError('当前会话不是受管鱼（没有对应任务台账），无法提交回执；请把结果写进最终回答。')
    }
    const { receipt, truncated } = normalizeReceipt(raw)
    // 完整回执落盘，台账只保留短摘要与引用；父代理可 read 该文件查看完整内容。
    let ref
    try {
      const safeRoot = String(root.id).replace(/[^A-Za-z0-9._-]/g, '_')
      const receiptsDir = join(this.config.stateDir, 'roots', safeRoot, 'receipts')
      await mkdir(receiptsDir, { recursive: true })
      const file = join(receiptsDir, `${task.taskId}-${Date.now()}.json`)
      const payload = JSON.stringify({ task_id: task.taskId, root_session_id: root.id, received_at: new Date().toISOString(), receipt: raw }, null, 2)
      await writeFile(file, payload.length > 16000 ? `${payload.slice(0, 16000)}\n…（完整回执超过 16KB，已截断存储）` : payload, 'utf8')
      ref = file
    } catch (error) {
      this.problems.push(`写入完整回执失败：${String(error)}`)
    }
    const updated = ledger.addReceipt(task.taskId, { ...receipt, source: 'reported', truncated, ...(ref === undefined ? {} : { ref }) })
    await ledger.flush()
    return {
      task_id: task.taskId,
      revision: ledger.revision,
      outcome: updated.status,
      truncated,
      ...(ref === undefined ? {} : { receipt_ref: ref }),
    }
  }

  /**
   * 鱼群/任务视图；`wait: true` 时等待台账修订号变化后返回（B 阶段的等待入口）。
   * @param {object} agent 调用者。
   * @param {object} [options] { wait, since_revision, timeout_ms }
   * @returns {Promise<object>}
   */
  async crew(agent, options = {}) {
    const subagents = this.ctx.get('subagents')
    const root = subagents === undefined ? agent : subagents.rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const since = Number.isSafeInteger(options.since_revision) ? options.since_revision : ledger.revision
    let revision = ledger.revision
    let timedOut = false
    if (options.wait === true) {
      const requested = Number(options.timeout_ms ?? this.config.waitTimeoutMs)
      const timeout = Math.min(Math.max(Number.isFinite(requested) ? Math.trunc(requested) : this.config.waitTimeoutMs, 1), this.config.maxWaitTimeoutMs)
      if (revision <= since) {
        const settled = await this.waitForChange(root.id, since, timeout, revision)
        revision = settled.revision
        timedOut = settled.changed === false
      }
    }
    const summary = ledger.summary()
    const tasks = this.visibleTasks(agent, ledger)
    return {
      revision,
      root_session_id: root.id,
      ...(timedOut ? { timed_out: true } : {}),
      counts: summary.counts,
      blocking: summary.blocking ?? [],
      tasks: tasks.map(task => taskView(task)),
    }
  }

  /** 调用者可见的任务：根看全树，受管子代理看自己与后代。 */
  visibleTasks(agent, ledger) {
    const self = ledger.taskForChild(agent.id)
    if (self === undefined) return [...ledger.tasks.values()]
    const visible = new Set([self.taskId])
    let changed = true
    while (changed) {
      changed = false
      for (const task of ledger.tasks.values()) {
        if (task.parentTaskId !== null && visible.has(task.parentTaskId) && !visible.has(task.taskId)) {
          visible.add(task.taskId)
          changed = true
        }
      }
    }
    return [...ledger.tasks.values()].filter(task => visible.has(task.taskId))
  }

  /** 等待根会话台账的修订号超过 since。 */
  waitForChange(rootId, since, timeoutMs, revisionAtWait) {
    return new Promise((resolve) => {
      const current = this.ledgers.get(rootId)?.revision
      if (current !== undefined && current > since) {
        resolve({ changed: true, revision: current })
        return
      }
      const waiter = { since, revisionAtWait, resolve, timer: undefined }
      let set = this.waiters.get(rootId)
      if (set === undefined) {
        set = new Set()
        this.waiters.set(rootId, set)
      }
      set.add(waiter)
      waiter.timer = setTimeout(() => {
        set.delete(waiter)
        resolve({ changed: false, revision: this.ledgers.get(rootId)?.revision ?? revisionAtWait })
      }, timeoutMs)
    })
  }

  /** 台账修订号变化时唤醒对应等待者。 */
  notifyRevision(rootId, revision) {
    const set = this.waiters.get(rootId)
    if (set === undefined) return
    for (const waiter of [...set]) {
      if (revision <= waiter.since) continue
      clearTimeout(waiter.timer)
      set.delete(waiter)
      waiter.resolve({ changed: true, revision })
    }
  }


  /**
   * 创建/更新一个技能。
   * @param {object} input { name, description, body, scope }
   * @returns {Promise<object>}
   */
  async saveSkill(input) {
    const name = String(input.name ?? '').trim()
    if (!SKILL_NAME_PATTERN.test(name)) {
      throw new FishSchoolError(`技能名 ${JSON.stringify(name)} 非法：要求 kebab-case（小写字母、数字、连字符）`)
    }
    const description = String(input.description ?? '').trim()
    if (description === '') throw new FishSchoolError('技能 description 是必填项：它决定模型何时加载该技能')
    const body = String(input.body ?? '').trim()
    if (body === '') throw new FishSchoolError('技能 body 不能为空')
    const scope = input.scope === 'project' ? 'project' : 'user'
    const dir = scope === 'project'
      ? join(String(input.project_root ?? process.cwd()), '.agents', 'skills', name)
      : join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'skills', name)
    const { mkdir, writeFile } = await import('node:fs/promises')
    await mkdir(dir, { recursive: true })
    const frontmatter = [
      '---',
      `name: ${name}`,
      `description: ${JSON.stringify(description)}`,
      '---',
      '',
      body,
      '',
    ].join('\n')
    await writeFile(join(dir, 'SKILL.md'), frontmatter, 'utf8')
    return { name, path: join(dir, 'SKILL.md'), scope }
  }
}

/**
 * 判断父作用域是否包含子作用域（按路径前缀；`**` 结尾视为通配）。
 * @param {string} parent 父写作用域。
 * @param {string} child 子写作用域。
 * @returns {boolean}
 */
function scopeContains(parent, child) {
  const p = normalizeScope(parent).replace(/\/\*\*$/, '')
  const c = normalizeScope(child)
  if (p === '' || p === '*' || p === '**') return true
  if (c === p) return true
  return c.startsWith(`${p}/`)
}

/**
 * 从写文件工具的参数里取出目标路径（write/edit/path 等）。
 * @param {unknown} args 工具参数。
 * @returns {string | undefined}
 */
function extractWritePath(args) {
  if (args === null || typeof args !== 'object') return undefined
  const record = /** @type {Record<string, unknown>} */ (args)
  const candidate = record.file_path ?? record.path ?? record.filePath
  return typeof candidate === 'string' && candidate.trim() !== '' ? candidate.trim() : undefined
}

/**
 * 受管二级派工的启动前校验：委派授权、允许模板、深度、写作用域包含与预算划拨。
 * @param {object} ledger 任务台账。
 * @param {object | undefined} parentTask 调用者的任务（主控为 undefined）。
 * @param {object} task 新任务的结构化任务。
 * @param {string} presetId 子代理 preset。
 * @param {readonly string[]} writeScope 子任务写作用域。
 * @param {object | undefined} limits 子任务预算。
 * @param {number | undefined} maxDepth 绝对深度上限。
 * @returns {string | undefined} 拒绝原因；undefined 表示通过。
 */
function validateChildDeploy(ledger, parentTask, task, presetId, writeScope, limits, maxDepth) {
  if (parentTask === undefined) return undefined
  const delegation = parentTask.delegation
  if (delegation === undefined || (delegation.max_children ?? 0) <= 0) {
    return '当前任务没有二级派工授权（任务书未给出 delegation.max_children），请在完成本职后回报 partial/blocked，由主控决定是否再派。'
  }
  const allowed = delegation.allowed_presets ?? []
  if (allowed.length > 0 && !allowed.includes(presetId)) {
    return `本次委派只允许这些模板：${allowed.join(', ')}；${presetId} 不在授权列表内。`
  }
  const children = [...ledger.tasks.values()].filter(item => item.parentTaskId === parentTask.taskId)
  if (children.length >= delegation.max_children) {
    return `委派额度已用完：本任务最多派 ${delegation.max_children} 条细节鱼，已派 ${children.length} 条。`
  }
  if (maxDepth !== undefined && parentTask.depth + 1 > maxDepth) {
    return `委派深度超限：细节鱼深度 ${parentTask.depth + 1} 超过宿主上限 ${maxDepth}。请自己完成这部分，或把剩余工作交回主控。`
  }
  // 子写作用域必须落在父写作用域内；父只读则子只能只读。
  const parentScopes = parentTask.writeScope ?? []
  if (writeScope.length > 0) {
    if (parentScopes.length === 0) {
      return '父任务是只读的，细节鱼不能获得写入范围。'
    }
    for (const scope of writeScope) {
      if (!parentScopes.some(parent => scopeContains(parent, scope))) {
        return `子任务写作用域 \`${scope}\` 超出父任务授权范围（${parentScopes.join(', ')}）。`
      }
    }
  }
  // 预算划拨：子任务预算从父任务额度中划出，不得超过剩余额度。
  if (limits?.tool_calls !== undefined && parentTask.limits?.tool_calls !== undefined) {
    const allocated = children.reduce((sum, item) => sum + (item.limits?.tool_calls ?? 0), 0)
    const remaining = parentTask.limits.tool_calls - allocated
    if (limits.tool_calls > remaining) {
      return `子任务预算超出父任务剩余额度：申请 ${limits.tool_calls} 次，剩余 ${remaining} 次。`
    }
  }
  return undefined
}

/** 校验并归一化 limits（v2 精确预算）。 */
function normalizeLimits(raw) {
  if (raw === undefined || raw === null) return undefined
  const limits = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!['tool_calls', 'images', 'wall_minutes'].includes(key)) {
      throw new FishSchoolError(`limits 不支持字段 ${JSON.stringify(key)}；可用 tool_calls、images、wall_minutes`)
    }
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new FishSchoolError(`limits.${key} 必须是正整数`)
    }
    limits[key] = value
  }
  return Object.keys(limits).length === 0 ? undefined : limits
}

/** 解析任务工作目录：绝对路径原样，相对路径相对父代理当前目录。 */
function resolveCwd(parentCwd, rawCwd) {
  if (typeof rawCwd !== 'string' || rawCwd.trim() === '') return undefined
  const clean = rawCwd.trim()
  if (isAbsolute(clean)) return clean
  return parentCwd === undefined ? clean : resolvePath(parentCwd, clean)
}

/** 把相对/绝对路径统一成相对于任务目录的规范形式，便于作用域比较。 */
function resolveScopePath(taskCwd, value) {
  const clean = String(value ?? '').trim()
  if (clean === '') return ''
  if (!isAbsolute(clean)) return clean
  if (taskCwd === undefined) return clean
  let rel = relative(taskCwd, clean).replaceAll('\\', '/')
  if (rel === '') rel = '.'
  return rel
}

/** 回执结论 → 工作状态。 */
function statusFromOutcome(outcome) {
  if (outcome === 'done') return TASK_STATUS.done
  if (outcome === 'blocked') return TASK_STATUS.blocked
  return TASK_STATUS.partial
}

/**
 * 从子代理最终结果推导一条临时回执（子代理没有调用 fish_report 时使用）。
 * 任务状态仍记为 unreported，避免把「没交回执」误当成「已完成」。
 */
function deriveReceipt(result) {
  const output = Array.isArray(result?.output) ? result.output : []
  const text = output
    .filter(block => block?.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim()
  const stopReason = result?.stopReason ?? 'error'
  let outcome = stopReason === 'completed' ? 'done' : (stopReason === 'error' || stopReason === 'refusal') ? 'blocked' : 'partial'
  const matched = /(?:^|\n)\s*status\s*[:：]\s*(done|partial|blocked)/i.exec(text)
  if (matched !== null) outcome = matched[1].toLowerCase()
  const summary = oneLine(text, 200) || `子代理结束（${stopReason}），未提交回执`
  return {
    receipt: { outcome, summary, evidence_refs: [] },
    diagnostic: `缺少 fish_report 回执；stopReason=${stopReason}`,
  }
}

/** 归一化模型输入。 */
function normalizeModelInput(raw) {
  if (typeof raw === 'string') {
    const [provider, ...rest] = raw.split('/')
    if (provider === undefined || rest.length === 0) throw new FishSchoolError('model 字符串格式应为 "provider/model"')
    return { provider, model: rest.join('/') }
  }
  if (typeof raw !== 'object' || raw === null) throw new FishSchoolError('model 必须是对象或 "provider/model" 字符串')
  return {
    provider: String(raw.provider ?? ''),
    model: String(raw.model ?? ''),
    ...(raw.reasoningEffort === undefined ? {} : { reasoningEffort: String(raw.reasoningEffort) }),
  }
}

/** 把编译后的 entry list 摘要成便于模型阅读的形状。 */
function summarizePlugins(plugins) {
  const out = []
  const walk = (rows) => {
    for (const row of rows) {
      if (row.group === true) {
        out.push({ module: 'cordis:group', children: [] })
        walk(row.config)
        continue
      }
      out.push({ module: row.name, ...(row.config === undefined ? {} : { config: cloneJson(row.config) }) })
    }
  }
  walk(plugins)
  return out
}

export default FishSchoolService
