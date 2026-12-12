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

import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve as resolvePath } from 'node:path'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { CAPABILITIES, BASE_CAPABILITY_IDS, capabilityAvailability, capabilityById, inferCapabilities } from './capabilities.js'
import { ACTION_TOOLS, availableActions, isWorkerTool, presetTools } from './tool-scope.js'
import { accessConflict, canonicalPath, holdsLease, leasePaths, scopeContains, scopePrefix } from './task-access.js'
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
import { buildPtcGuide } from './ptc-guide.js'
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

/** 不计工作调用的协调工具（提交回执、查台账、维护清单）。 */
const COORDINATION_TOOL_NAMES = new Set([
  'fish_report', 'fish_crew', 'fish_guide', 'fish_deploy', 'fish_accept', 'fish_findings', 'fish_amend', 'fish_close',
  'todo_write', 'skill', 'present', 'ask_user_question', 'job_output', 'job_list', 'job_kill', 'run_code',
])

/** 任务终态：不再持有租约，等待「settled」时视为已完成。 */
const TERMINAL_STATUSES = new Set(['done', 'partial', 'blocked', 'unreported', 'interrupted', 'failed', 'closed'])

/** 取一个已注册 preset 的完整定义（用于派生 PTC 变体；不可用时返回 undefined）。 */
function presetDefinitionOf(presets, id) {
  const record = presets?.definitions?.get?.(id)
  return record?.config
}

/** 在 persona 末尾追加 PTC 中文使用说明。 */
function appendPtcGuide(prefix, toolNames) {
  const text = String(prefix ?? '').trim()
  if (/## PTC 程序化执行/.test(text)) return text
  return `${text}\n${buildPtcGuide(toolNames)}`
}

/**
 * 自动判断是否给一条鱼使用 PTC。
 * 复杂且需要执行命令/多范围/委派的任务更可能从程序化调用中受益；
 * 只读侦察、轻量修补保持 Native。
 * @param {object} task 任务书。
 * @param {readonly string[]} toolNames 该预设实际挂载的工具名。
 * @returns {'ptc'|'native'}
 */
export function chooseExecutor(task, toolNames = []) {
  const requested = task.executor ?? 'auto'
  if (requested === 'native') return 'native'
  const worker = toolNames.includes('fish_report')
  if (!worker) return 'native'
  if (requested === 'ptc') return 'ptc'
  const actions = new Set(task.requiredActions ?? [])
  const declaredActions = Array.isArray(task.requiredActions) && task.requiredActions.length > 0
  const exec = declaredActions
    ? actions.has('exec')
    : toolNames.includes('bash') || toolNames.includes('pwsh')
  const scopes = (task.writeScope?.length ?? 0) + (task.appendScope?.length ?? 0) + (task.readScope?.length ?? 0)
  const longContext = (task.context?.length ?? 0) >= 500 || (task.inputs?.length ?? 0) >= 3
  if (task.delegation !== undefined) return 'ptc'
  if (exec && (scopes >= 2 || longContext)) return 'ptc'
  return 'native'
}

/** 默认唤醒事件。 */
const DEFAULT_WAKE_ON = ['done', 'partial', 'blocked', 'unreported', 'failed', 'closed', 'needs', 'stalled', 'findings', 'verdict']

/** 判断任务是否处于终态。 */
function isTerminalTask(task) {
  return TERMINAL_STATUSES.has(task.status) || task.endedAt !== undefined
}

/** 最终回执之后是否仍处于锁定状态；fish_guide 续跑后的新回合应解除。 */
function finalReceiptLocked(task) {
  const last = task.receipts.filter(item => item.source === 'reported').at(-1) ?? task.receipts.at(-1)
  if (last === undefined) return false
  if (task.reopenedAt === undefined) return true
  // 同一毫秒内先提交回执再由 fish_amend 重新打开时，按“已重新打开”处理。
  return Date.parse(last.at) > Date.parse(task.reopenedAt)
}

/** 归一化等待模式。 */
function normalizeUntil(options) {
  const raw = typeof options.until === 'string' ? options.until : undefined
  if (raw !== undefined) {
    if (!['milestone', 'settled', 'decision', 'focus_settled', 'any', 'snapshot'].includes(raw)) {
      throw new FishSchoolError('until 只能是 milestone、settled、decision、focus_settled、any 或 snapshot')
    }
    return raw
  }
  if (options.wait === true) return 'milestone'
  // 显式游标且不等待时保持旧的增量语义。
  if (options.since_revision !== undefined) return 'any'
  return 'snapshot'
}

/** 是否需要唤醒主控的事件。 */
function isWakeEvent(task, since, until, wakeOn) {
  if (task.revision <= since) return false
  if (until === 'any') return true
  if (isTerminalTask(task)) {
    if (wakeOn.has(task.status)) return true
    if (wakeOn.has('done') && task.status === 'done') return true
    if (wakeOn.has('partial') && task.status === 'partial') return true
    if (wakeOn.has('blocked') && task.status === 'blocked') return true
    return false
  }
  if (task.needs !== undefined && wakeOn.has('needs')) return true
  if (task.lastEventKind === 'findings' && wakeOn.has('findings')) return true
  if (task.lastEventKind === 'verdict' && wakeOn.has('verdict')) return true
  if (task.lastEventKind === 'stalled' && wakeOn.has('stalled')) return true
  return false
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
  // 语义等待下，长等待是预期的；主控可以用 15 分钟窗口等一批任务落定。
  maxWaitTimeoutMs: 900000,
  // 单步输入观测阈值：超过提醒、超过交接建议（仅记录，不阻塞）。
  inputWarningTokens: 32000,
  inputHandoffTokens: 64000,
  // 看门狗：任务长时间没有活动时唤醒主控，避免父代理一直等待。
  watchdogIntervalMs: 30000,
  stallTimeoutMs: 12 * 60 * 1000,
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
  if (!Number.isSafeInteger(settings.watchdogIntervalMs) || settings.watchdogIntervalMs < 1000) {
    throw new Error('fish-school: watchdogIntervalMs 必须是不小于 1000 的整数')
  }
  if (!Number.isSafeInteger(settings.stallTimeoutMs) || settings.stallTimeoutMs < settings.watchdogIntervalMs) {
    throw new Error('fish-school: stallTimeoutMs 必须是不小于 watchdogIntervalMs 的整数')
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

  // 以任务对象分区，不同根会话可以有相同的任务编号和模型调用编号。
  guardedCalls = new WeakMap()
  inflightWrites = new WeakMap()
  reporting = new WeakMap()
  crewCursors = new WeakMap()

  /** @type {string[]} 启动/运行过程中的问题，供 catalog 展示。 */
  problems = []

  constructor(ctx, settings) {
    this.ctx = ctx
    this.config = settings
    this.store = new SpecStore(this.config.stateDir)
    this.loadingLedgers = new Map()
    // preset 隔离安装后由 Host 保存「全量 list」，catalog/status 仍能看到鱼群 preset。
    this.presetsListAll = undefined
    // 候选构建哈希的短期缓存，避免每次 fish_crew 都重读大文件。
    this.candidateCache = new Map()
    // PTC 变体：基础 preset id → { id, unregister }；变体不会出现在模型目录或预览里。
    this.ptcVariants = new Map()
    this.ptcVariantIds = new Set()
    this.ptcPending = new Map()
    /** @type {NodeJS.Timeout | undefined} */
    this.watchdogTimer = undefined
  }

  /** 读取全量 preset（供鱼群内部使用；DSH 页面的可见性由隔离层处理）。 */
  async listAllPresets() {
    if (typeof this.presetsListAll === 'function') return this.presetsListAll()
    const presets = this.ctx.get('agentPresets')
    return presets === undefined ? [] : presets.list()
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
    this.startWatchdog()
  }

  /** 启动看门狗；只负责唤醒，不自动杀任务。 */
  startWatchdog() {
    if (this.watchdogTimer !== undefined) return
    this.watchdogTimer = setInterval(() => {
      void this.scanStalled().catch(error => this.problems.push(`看门狗巡检失败：${String(error)}`))
    }, this.config.watchdogIntervalMs)
    this.watchdogTimer.unref?.()
  }

  /**
   * 扫描长时间无活动的 running 任务，写入 needs 并唤醒等待者。
   * 不改变任务终态；父代理决定 fish_guide、fish_close 还是改派。
   */
  async scanStalled() {
    const now = Date.now()
    for (const ledger of this.ledgers.values()) {
      for (const task of ledger.tasks.values()) {
        if (!holdsLease(task) || task.endedAt !== undefined || finalReceiptLocked(task) || task.handoffAt) continue
        if (task.stallNotifiedAt !== undefined) continue
        const last = Date.parse(task.lastActivityAt ?? task.startedAt ?? task.createdAt)
        if (!Number.isFinite(last) || now - last < this.config.stallTimeoutMs) continue
        const minutes = Math.max(1, Math.round((now - last) / 60000))
        task.stallNotifiedAt = new Date(now).toISOString()
        ledger.updateTask(task.taskId, {
          needs: `看门狗：超过 ${minutes} 分钟没有活动；请用 fish_guide 联系、fish_close 关闭或改派新任务。`,
          stallNotifiedAt: task.stallNotifiedAt,
        }, { kind: 'stalled' })
        void ledger.flush().catch(error => this.problems.push(String(error)))
      }
    }
  }

  /**
   * 把当前 roster、能力可用性与注册情况写到 `<stateDir>/status.json`。
   * 这是给用户与排障用的只读诊断文件，写入失败不影响主流程。
   */
  async writeStatus() {
    try {
      const presets = this.ctx.get('agentPresets')
      const roster = presets === undefined ? [] : await this.listAllPresets()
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
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = undefined
    }
    await Promise.all([...this.ledgers.values()].map(ledger => ledger.flush()))
    for (const [, set] of this.waiters) {
      for (const waiter of [...set]) {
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
    await Promise.allSettled([...this.ptcPending.values()])
    for (const [baseId, entry] of [...this.ptcVariants]) {
      try {
        await entry.unregister()
      } catch (error) {
        this.problems.push(`注销 PTC 变体 ${baseId} 失败：${String(error)}`)
      }
    }
    this.ptcVariants.clear()
    this.ptcVariantIds.clear()
    this.ptcPending.clear()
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
    await this.invalidatePtcVariant(spec.id)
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

  /**
   * 为一个基础 preset 派生 PTC 变体：保留原 persona 与工具，追加 PTC 执行器和中文说明。
   * 变体注册在 fish- 前缀下，对客户端选择器隐藏。
   * @param {string} baseId 基础 preset id。
   * @param {readonly string[]} toolNames 该预设实际挂载的工具名。
   * @returns {Promise<{id: string, unregister: () => Promise<void>}>}
   */
  async ptcVariant(baseId, toolNames) {
    const cached = this.ptcVariants.get(baseId)
    if (cached !== undefined) return cached
    const pending = this.ptcPending.get(baseId)
    if (pending !== undefined) return pending
    const promise = this.createPtcVariant(baseId, toolNames)
    this.ptcPending.set(baseId, promise)
    try {
      return await promise
    } finally {
      this.ptcPending.delete(baseId)
    }
  }

  /** 实际创建 PTC 变体；由 ptcVariant 去重调用。 */
  async createPtcVariant(baseId, toolNames) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) throw new FishSchoolError('当前部署没有可用的 AgentPreset 服务，无法创建 PTC 变体')
    let base = presetDefinitionOf(presets, baseId)
    if (base === undefined && this.store.has(baseId)) {
      base = buildPresetDefinition(this.store.get(baseId), { bundledSkillDir: this.config.bundledSkillsDir })
    }
    if (base === undefined) throw new FishSchoolError(`无法读取 preset ${baseId} 的定义，不能派生 PTC 变体`)
    const personaRow = base.plugins?.find(row => row.name === '@deepseek-ai/dsh-persona')
    if (personaRow?.config?.prefix === undefined) {
      throw new FishSchoolError(`preset ${baseId} 没有 persona，不能派生 PTC 变体`)
    }
    const plugins = base.plugins
      .filter(row => row.name !== '@local/dsh-fish-school/ptc'
        && row.name !== '@deepseek-ai/dsh-tool-executor-ptc'
        && row.name !== '@deepseek-ai/dsh-tool-executor-native')
      .map(row => row === personaRow
      ? {
          ...row,
          config: {
            ...row.config,
            prefix: appendPtcGuide(row.config.prefix, toolNames),
            complete: true,
            includeRuntimeContext: false,
          },
        }
      : row)
    plugins.push({ id: 'tool-executor-ptc', name: '@deepseek-ai/dsh-tool-executor-ptc' })
    plugins.push({ id: 'fish-ptc-localizer', name: '@local/dsh-fish-school/ptc' })
    let id = `${baseId}-ptc`
    if (await this.rosterHas(id)) {
      id = `${baseId}-ptc-${createHash('sha256').update(`${baseId}:${Date.now()}`).digest('hex').slice(0, 6)}`
    }
    const definition = {
      ...base,
      id,
      name: `${base.name ?? baseId} · PTC`,
      description: `${base.description ?? ''}${base.description ? ' ' : ''}（PTC 变体：用 run_code 合并工具调用）`,
      plugins,
    }
    const unregister = await presets.register(definition)
    const row = await this.verifyActivation(id)
    if (row?.broken !== undefined) {
      try { await unregister() } catch { /* 卸载失败不掩码原始错误 */ }
      throw new FishSchoolError(`PTC 变体 ${id} 激活失败：${row.broken}`)
    }
    const entry = { id, unregister }
    this.ptcVariants.set(baseId, entry)
    this.ptcVariantIds.add(id)
    return entry
  }

  /** 基础 preset 变化时注销已派生的 PTC 变体，避免继续使用旧 persona/工具。 */
  async invalidatePtcVariant(baseId) {
    const pending = this.ptcPending.get(baseId)
    if (pending !== undefined) {
      try { await pending } catch { /* 创建失败无需注销 */ }
    }
    const entry = this.ptcVariants.get(baseId)
    if (entry === undefined) return
    this.ptcVariants.delete(baseId)
    this.ptcVariantIds.delete(entry.id)
    try {
      await entry.unregister()
    } catch (error) {
      this.problems.push(`注销 PTC 变体 ${entry.id} 失败：${String(error)}`)
    }
  }

  /** 等待 registry 完成审计并返回该 preset 的当前行。 */
  async verifyActivation(id) {
    const presets = this.ctx.get('agentPresets')
    if (presets === undefined) return undefined
    const rows = await this.listAllPresets()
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
    const rows = await this.listAllPresets()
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
    const rows = inventory.find(item => item.id === baseId)?.rows ?? []
    const inferred = inferCapabilities(rows.filter(entry => entry.enabled !== false).map(entry => ({ name: entry.moduleName })))
    const actions = availableActions(await presetTools(this.ctx, baseId))
    const mapped = inferred.filter(id => id !== 'files' && id !== 'fish-tools' && !['workflow', 'delegate'].includes(id))
    if (actions.includes('write')) mapped.push('files-write')
    else if (actions.includes('read')) mapped.push('files-read')
    if (actions.includes('probe')) mapped.push('env-read')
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
    await this.invalidatePtcVariant(id)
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
  async catalog(context = {}, { focus = 'all', includeExternal = false } = {}) {
    const presets = this.ctx.get('agentPresets')
    const roster = presets === undefined ? [] : await this.listAllPresets()
    const compositions = presets === undefined ? [] : await presets.compositionInventory()
    const compositionById = new Map(compositions.map(item => [item.id, item]))
    const availability = capabilityAvailability(this.ctx)
    const skills = focus === 'all' || focus === 'skills' ? await this.listSkills(context) : []
    const presetEntries = []
    for (const row of focus === 'all' || focus === 'presets' ? roster : []) {
      if (this.ptcVariantIds.has(row.id)) continue
      const modules = (compositionById.get(row.id)?.rows ?? []).filter(entry => entry.enabled !== false)
        .map(entry => ({ name: entry.moduleName }))
      const worker = modules.some(entry => entry.name === '@local/dsh-fish-school/worker')
      if (!includeExternal && !worker) continue
      const actions = row.broken ? [] : availableActions(await presetTools(this.ctx, row.id))
      const spec = this.store.get(row.id)
      const caps = spec?.capabilities ?? inferCapabilities(modules).filter(id => id !== 'files')
      const capabilities = spec ? caps : [...(actions.includes('write') ? ['files-write'] : actions.includes('read') ? ['files-read'] : []), ...caps]
      presetEntries.push({
        preset: row.id, name: row.name ?? row.id, description: row.description ?? '',
        origin: spec ? 'fish' : 'builtin', broken: row.broken, managed_worker: worker,
        actions, summary: { capabilities },
      })
    }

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
    if (this.ptcVariantIds.has(id)) throw new FishSchoolError(`preset ${id} 是内部 PTC 变体，请查看基础 preset`)
    const spec = this.store.get(id)
    if (spec !== undefined) {
      const row = await this.verifyActivation(id)
      const definition = buildPresetDefinition(spec, { bundledSkillDir: this.config.bundledSkillsDir })
      return {
        ...describeSpec(spec, { activation: row?.broken === undefined ? 'ok' : `broken: ${row.broken}` }),
        actions: availableActions(await presetTools(this.ctx, id)),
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
      name: yaml?.name ?? row.id,
      actions: row.broken ? [] : availableActions(await presetTools(this.ctx, id)),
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
    const parentDepth = parentTask?.depth ?? parent.options?.subagentDepth ?? 0
    if (root.id !== parent.id && !parentTask) throw new FishSchoolError('当前子会话没有受管派工授权')
    const parentCwd = options.parentCwd ?? (parent.session && this.ctx.get('workingDirectory')?.get?.(parent.session)) ?? parent.session?.header?.cwd ?? process.cwd()
    const reportContract = options.reportContract ?? this.config.reportContract
    const managed = this.config.managed
    const warnings = []
    const results = []
    const usedNames = new Set()
    // 祖先任务的范围不算冲突：子范围本就取自父范围，父级写入由 pre-execute 守卫约束。
    const ancestorIds = new Set()
    let ancestor = parentTask
    while (ancestor !== undefined) {
      ancestorIds.add(ancestor.taskId)
      ancestor = ancestor.parentTaskId === null ? undefined : ledger.task(ancestor.parentTaskId)
    }
    for (const rawFish of fishes) {
      const task = taskFromInput(rawFish ?? {})
      if (task.executor !== undefined && !['auto', 'native', 'ptc'].includes(task.executor)) {
        results.push({ preset: rawFish?.preset, error: 'executor 只能是 auto、native 或 ptc。' })
        continue
      }
      const presetId = String(rawFish?.preset ?? '').trim()
      if (presetId === '') {
        results.push({ preset: undefined, error: '缺少 preset' })
        continue
      }
      const cwd = resolveCwd(parentCwd, rawFish.cwd)
      const resolvedCwd = cwd ?? parentCwd
      const writeScope = task.writeScope ?? []
      const appendScope = task.appendScope ?? []
      const readScope = task.readScope ?? []
      const readScopeMode = task.readScopeMode === 'lock' ? 'lock' : 'snapshot'
      const fingerprint = task.requestKey === undefined ? undefined : createHash('sha256').update(JSON.stringify({
        task, presetId, cwd: resolvedCwd, model: rawFish.model, name: rawFish.name, reportContract,
      })).digest('hex')
      const duplicate = () => {
        if (task.requestKey === undefined) return
        const existing = ledger.findByRequest(parentTask?.taskId, task.requestKey)
        if (!existing) return
        if (existing.preset !== presetId || existing.objective !== task.objective || (existing.fingerprint && existing.fingerprint !== fingerprint)) {
          return { preset: presetId, request_key: task.requestKey, error: 'request_key 已用于另一条任务（任务书已改变），请使用新键。' }
        }
        return { task_id: existing.taskId, name: existing.name, preset: existing.preset, status: 'duplicate', task_status: existing.status }
      }
      const previous = duplicate()
      if (previous) { results.push(previous); continue }
      let writePaths, appendPaths, readPaths, model, availableTools = []
      try {
        const row = await presets.resolve(presetId)
        if (row.broken) throw new Error(`预设不可用：${row.broken}`)
        const tools = await presetTools(this.ctx, presetId)
        availableTools = tools
        if (managed && !tools.some(isWorkerTool)) throw new Error('受管派工需要鱼群工人预设。可用 fish_preset_save 从该预设派生。')
        // 契约版本：带 request_key 的新任务默认契约 3；旧调用（无 request_key）保持契约 2 兼容。
        const explicitContract = Number.isSafeInteger(task.contractVersion)
        if (!explicitContract) task.contractVersion = task.requestKey === undefined ? 1 : 3
        const contractVersion = task.contractVersion
        if (contractVersion === 3 && (!task.requiredActions || task.requiredActions.length === 0)) {
          const inferred = []
          if (writeScope.length > 0 || appendScope.length > 0) inferred.push('write')
          if (tools.some(tool => ['read', 'glob', 'grep'].includes(tool.name))) inferred.push('read')
          if (tools.some(tool => ['bash', 'pwsh'].includes(tool.name))) inferred.push('exec')
          inferred.push('report')
          task.requiredActions = [...new Set(inferred)]
          warnings.push(`任务 ${task.requestKey ?? ''} 未声明 required_actions，已按契约 3 补全为：${task.requiredActions.join('、')}。建议显式填写。`)
        }
        checkActions(task, tools)
        model = this.resolveModel(rawFish.model, presetId)
        const paths = scopes => Promise.all(scopes.map(path => canonicalPath(this.ctx, resolvedCwd, scopePrefix(path), signal)))
        const resolved = await Promise.all([paths(writeScope), paths(appendScope), paths(readScope)])
        writePaths = resolved[0]
        appendPaths = resolved[1]
        readPaths = resolved[2]
      } catch (error) {
        results.push({ preset: presetId, error: error.message })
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
      // 同一请求可能在上面的异步预检期间被其他调用登记。
      const raced = duplicate()
      if (raced) { results.push(raced); continue }

      // 任务依赖：被依赖任务必须存在且已经完成。
      const dependsOn = (task.dependsOn ?? []).map(String)
      let dependencyError
      for (const dependencyId of dependsOn) {
        const dependency = ledger.task(dependencyId)
        if (dependency === undefined) {
          dependencyError = `依赖的任务 ${dependencyId} 不在本台账中。`
          break
        }
        if (holdsLease(dependency) || (dependency.status !== TASK_STATUS.done && (task.contractVersion === 3 || dependency.status !== TASK_STATUS.partial))) {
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
      for (const activeLedger of this.ledgers.values()) {
        for (const item of activeLedger.tasks.values()) {
          if (!holdsLease(item)) continue
          const owner = activeLedger === ledger ? (item.name ?? item.taskId) : '其他会话'
          for (const resource of item.exclusiveResources ?? []) busyResources.set(resource, owner)
        }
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
      // 从这里到 createTask 没有异步调用。所有同根派工从台账读取当前占用并原子登记。
      const conflictReads = readScopeMode === 'lock' ? readPaths : []
      let conflict = accessConflict(ledger, ancestorIds, conflictReads, writePaths, parentCwd, { appendWrites: appendPaths })
      if (!conflict) {
        for (const other of this.ledgers.values()) {
          if (other === ledger) continue
          const hit = accessConflict(other, new Set(), conflictReads, writePaths, parentCwd, { appendWrites: appendPaths })
          if (hit) {
            conflict = { ...hit, reason: `其他会话正占用重叠路径：${hit.reason}`, owner: hit.owner ?? '其他会话' }
            break
          }
        }
      }
      if (conflict) {
        results.push({ preset: presetId, error: conflict.reason, conflict })
        continue
      }
      const overlaps = (a, b) => scopeContains(a, b) || scopeContains(b, a)
      if (readScopeMode === 'lock' && readPaths.some(r => writePaths.some(w => overlaps(r, w)))) {
        results.push({ preset: presetId, error: '同一任务声明了锁读，且稳定输入与写入范围重叠；请把该路径改为快照读（read_scope_mode:snapshot）或缩小范围。' })
        continue
      }
      if (appendPaths.some(a => writePaths.some(w => overlaps(a, w)))) {
        results.push({ preset: presetId, error: '写作用域与追加写入范围重叠；请把产物目录统一放到 append_scope，或拆成两个任务。' })
        continue
      }
      if ([...ancestorIds].some(id => [...(this.inflightWrites.get(ledger.task(id))?.values() ?? [])]
        .some(path => [...readPaths, ...writePaths, ...appendPaths].some(scope => overlaps(scope, path))))) {
        results.push({ preset: presetId, error: '父任务在该范围仍有进行中的写入，请等待写入结束。' })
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

      if (task.delegation) {
        const { max_children, allowed_presets, levels = 1 } = task.delegation
        if (!Number.isSafeInteger(max_children) || max_children < 1 || !allowed_presets?.length
          || !Number.isSafeInteger(levels) || levels < 1 || (maxDepth !== undefined && parentDepth + 1 + levels > maxDepth)) {
          results.push({ preset: presetId, error: '委派授权需要正整数子任务数、允许的预设清单及足够的宿主深度。' })
          continue
        }
        if (parentTask && (levels >= (parentTask.delegation?.levels ?? 1)
          || allowed_presets.some(id => !parentTask.delegation?.allowed_presets?.includes(id)))) {
          results.push({ preset: presetId, error: '转授权只能使用上级明确授予的剩余层数与预设。' })
          continue
        }
      }
      const delegationError = validateChildDeploy(ledger, parentTask, presetId, writePaths, maxDepth, parentCwd)
      if (delegationError !== undefined) {
        results.push({ preset: presetId, objective: truncate(oneLine(task.objective, 120), 120), error: delegationError })
        continue
      }
      task.limits = limits
      const toolNames = availableTools.map(tool => tool.name)
      if (task.executor === 'ptc' && !toolNames.includes('fish_report')) {
        results.push({ preset: presetId, error: '该预设不是受管工人，不能使用 PTC 执行器；请改用受管鱼或 executor:auto/native。' })
        continue
      }
      let executor = chooseExecutor(task, toolNames)
      let executionPreset = presetId
      if (executor === 'ptc') {
        try {
          const variant = await this.ptcVariant(presetId, toolNames)
          executionPreset = variant.id
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (task.executor === 'ptc') {
            results.push({ preset: presetId, error: `PTC 变体不可用：${message}` })
            continue
          }
          executor = 'native'
          warnings.push(`PTC 变体不可用（${message}），已回退原生执行器。`)
        }
      }
      task.executor = executor
      if (options.dryRun === true) {
        results.push({
          preset: presetId, name: name === '' ? undefined : name, objective: truncate(oneLine(task.objective, 120), 120),
          status: 'ready', contract_version: task.contractVersion, executor,
        })
        continue
      }
      const record = ledger.createTask({
        parentTaskId: parentTask?.taskId ?? null,
        parentSessionId: parent.id,
        depth: parentDepth + 1,
        preset: presetId,
        executor,
        executionPreset,
        name: name === '' ? undefined : name,
        requestKey: task.requestKey, fingerprint,
        requirementRefs: requirements.map(item => `${item.id}@${item.version}`),
        objective: task.objective,
        resolvedCwd,
        writeScope, writePaths, appendScope, appendPaths, readScope, readPaths, readScopeMode,
        limits: limits ?? {},
        deadlineAt: deadlineFor(parentTask, limits),
        delegation: task.delegation,
        dependsOn,
        exclusiveResources,
      })

      // 契约 3 使用短任务书与结构化回执；旧契约保留原格式。
      const contractVersion = Number.isSafeInteger(task.contractVersion) ? task.contractVersion : 2
      const prompt = renderTaskBook(task, {
        label: truncate(oneLine(task.objective, 80), 80),
        preset: presetId,
        cwd: resolvedCwd, deadlineAt: record.deadlineAt,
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
          agentPreset: executionPreset,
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
          deadlineAt: deadlineFor(parentTask, limits),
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
          executor,
          execution_preset: executionPreset,
        })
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
      for (const task of ledger.tasks.values()) {
        if (task.childSessionId) this.taskIndex.set(task.childSessionId, { rootId, taskId: task.taskId })
      }
      const repaired = ledger.reconcile(childId => this.ctx.get('agents')?.get?.(childId) !== undefined)
      if (repaired > 0) await ledger.flush()
      this.ledgers.set(rootId, ledger)
      return ledger
    })()
    this.loadingLedgers.set(rootId, promise)
    try { return await promise } finally { this.loadingLedgers.delete(rootId) }
  }

  /** 记录子代理 runId，便于区分同一子会话的不同执行。 */
  async noteRunStarted(info) {
    const entry = this.taskIndex.get(info.id)
    if (entry === undefined) {
      this.pendingRunIds.set(info.id, info.runId)
      return
    }
    const ledger = await this.ledgerForRootId(entry.rootId)
    const task = ledger.task(entry.taskId)
    if (task === undefined || task.runIds.includes(info.runId)) return
    ledger.updateTask(task.taskId, { runIds: [...task.runIds, info.runId], lastActivityAt: new Date().toISOString() })
  }

  /** 记录子代理结束原因；状态由回执或结果收尾逻辑决定。 */
  async noteRunEnded(info) {
    this.pendingRunIds.delete(info.id)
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
  /** 任务恢复活动时清掉看门狗提示，允许下一次真正停滞再次唤醒。 */
  clearStall(task) {
    if (task.stallNotifiedAt === undefined) return false
    task.stallNotifiedAt = undefined
    if (typeof task.needs === 'string' && task.needs.startsWith('看门狗：')) task.needs = undefined
    return true
  }

  noteStepUsage(sessionId, usage) {
    if (!Number.isFinite(usage?.inputTokens)) return
    const input = (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0)
    if (input <= 0) return
    for (const ledger of this.ledgers.values()) {
      const task = ledger.taskForChild(sessionId)
      if (task === undefined) continue
      task.lastActivityAt = new Date().toISOString()
      if (this.clearStall(task)) ledger.dirty = true
      const peak = Math.max(task.usage.inputTokensPeak ?? 0, input)
      const handoff = peak >= this.config.inputHandoffTokens
      const warning = peak >= this.config.inputWarningTokens
      const changed = (warning && !task.inputWarned) || (handoff && !task.usage.inputHandoffSuggested)
      task.usage.inputTokensPeak = peak
      task.usage.inputHandoffSuggested = handoff
      if (changed) ledger.updateTask(task.taskId, { inputWarned: warning })
      return
    }
  }

  /**
   * 工具调用守卫（由 worker 插件在 `tools/pre-execute` 中调用）：
   * - 只读任务拒绝写文件工具；
   * - 墙钟到期时拒绝新的工作调用；工具调用/读图只计量，不设任务额度。
   * @param {object | undefined} agent 调用工具的 agent。
   * @param {string} toolName 工具名。
   * @param {unknown} _args 工具参数（当前只用于读图计数）。
   * @param {string} [callId] 工具调用 ID；多个 preset 的监听器共用一次结论。
   * @returns {Promise<object | undefined>} deny 决策，或 undefined 表示放行。
   */
  async guardToolCall(agent, toolName, args, callId, signal) {
    if (!agent) return
    // run_code 是 PTC 传输层；只计内部实际调用，墙钟检查仍在内层调用上执行。
    if (toolName === 'run_code') return
    const root = this.ctx.get('subagents').rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const task = ledger.taskForChild(agent.id)
    if (task !== undefined && this.clearStall(task)) ledger.dirty = true
    if (!task) {
      if (agent.id !== root.id) return { kind: 'deny', reason: '该子会话尚无受管任务记录，无法确认权限。' }
      return
    }
    let calls = this.guardedCalls.get(task)
    if (!calls) this.guardedCalls.set(task, calls = new Map())
    if (callId === undefined) return this.evaluateToolCall(agent, ledger, task, toolName, args, undefined, signal)
    if (calls.has(callId)) return calls.get(callId)
    const pending = this.evaluateToolCall(agent, ledger, task, toolName, args, callId, signal)
    if (calls.size >= 2048) calls.delete(calls.keys().next().value)
    calls.set(callId, pending)
    return pending
  }

  async evaluateToolCall(agent, ledger, task, toolName, args, callId, signal) {
    const deny = reason => ({ kind: 'deny', reason })
    if (task.endedAt) return deny('该任务已经结束。请由父代理登记新的任务。')
    if (toolName === 'fish_report') return
    if (finalReceiptLocked(task)) return deny('已提交最终回执，请结束本轮。')
    if (COORDINATION_TOOL_NAMES.has(toolName)) return
    let target
    if (WRITE_TOOL_NAMES.has(toolName)) {
      if (!task.writeScope.length) return deny('只读任务不得写文件。需要写入时请提交 blocked 回执。')
      const path = extractWritePath(args)
      if (!path || !['write', 'edit'].includes(toolName)) return deny('无法核对写入路径，请使用具有明确路径的写入或编辑工具。')
      const cwd = task.resolvedCwd ?? agent.session?.header?.cwd ?? process.cwd()
      const workingCwd = (agent.session && this.ctx.get('workingDirectory')?.get?.(agent.session)) ?? cwd
      target = await canonicalPath(this.ctx, workingCwd, path, signal)
      if (!leasePaths(task, 'write', cwd).some(scope => scopeContains(scope, target))) return deny('目标超出任务的写作用域。')
      const descendants = this.visibleTasks(agent, ledger)
      for (const child of descendants) {
        if (child === task || !holdsLease(child)) continue
        if ([...leasePaths(child, 'read', cwd), ...leasePaths(child, 'write', cwd)].some(scope => scopeContains(scope, target))) {
          return deny(`目标已划给细节鱼 ${child.name ?? child.taskId}，请等它交回范围。`)
        }
      }
    }
    if (deadlinePassed(task)) {
      this.markWallExhausted(ledger, task, '墙钟已到期')
      return deny('墙钟已到期，请提交 partial 回执。')
    }
    if (target && callId !== undefined) {
      let inflight = this.inflightWrites.get(task)
      if (!inflight) this.inflightWrites.set(task, inflight = new Map())
      inflight.set(callId, target)
    }
    task.usage.toolCalls++
    if (toolName === 'read_image') task.usage.images++
    task.lastActivityAt = new Date().toISOString()
    ledger.dirty = true
    if (task.usage.toolCalls % 10 === 0) void ledger.flush().catch(error => this.problems.push(String(error)))
  }

  finishToolCall(agent, callId) {
    const entry = this.taskIndex.get(agent?.id)
    const task = entry && this.ledgers.get(entry.rootId)?.task(entry.taskId)
    if (task) this.inflightWrites.get(task)?.delete(callId)
  }

  async canDelegate(agent) {
    const root = this.ctx.get('subagents').rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const task = ledger.taskForChild(agent.id)
    return Boolean(task?.delegation?.max_children && holdsLease(task) && !task.receipts.length)
  }

  async guide(agent, { task_id, mode, message }, signal) {
    const subagents = this.ctx.get('subagents')
    const ledger = await this.ledgerForRootId(subagents.rootOf(agent).id)
    const task = ledger.task(task_id)
    if (!task || task.parentSessionId !== agent.id || !task.childSessionId) {
      throw new FishSchoolError('只能联系自己的直属任务；请确认 task_id 与父子关系')
    }
    if (!['guide', 'handoff'].includes(mode) || !message?.trim()) throw new FishSchoolError('请填写指导方式和具体原因')
    const ended = !holdsLease(task) || isTerminalTask(task) || task.endedAt !== undefined || finalReceiptLocked(task)
    if (mode === 'handoff' && task.handoffAt && !ended) return { task_id, revision: ledger.revision }
    const previous = ended ? { status: task.status, endedAt: task.endedAt, closedAt: task.closedAt, closedReason: task.closedReason } : undefined
    if (ended) {
      // 续跑：同一子会话追加一轮，不新建任务。
      ledger.reopenTask(task_id, {})
    }
    const text = mode === 'handoff'
      ? `请收尾，保存现有证据，用 fish_report 交回已完成部分与剩余事项。原因：${message}`
      : ended ? `主控要求继续这项工作：${message}\n\n请先说明你从哪个版本继续、需要补充什么墙钟或范围；完成后重新提交 fish_report（final）。` : message
    // 重启后 PTC 变体是内存注册的；续跑前按任务记录重新派生一次。
    if (task.executor === 'ptc' || task.executionPreset !== undefined) {
      try {
        const tools = await presetTools(this.ctx, task.preset)
        await this.ptcVariant(task.preset, tools.map(tool => tool.name))
      } catch { /* 子会话可能已挂载；真正的失败由 sendMessage 报出 */ }
    }
    try {
      await subagents.sendMessage(agent, task.childSessionId, [{ type: 'text', text }], { signal })
    } catch (error) {
      if (ended) {
        ledger.updateTask(task_id, { ...previous, reopenedAt: undefined }, { kind: 'reopen-failed' })
        throw new FishSchoolError(`任务已结束，子会话无法续跑（${error instanceof Error ? error.message : String(error)}）。请用 fish_deploy 新建任务，或在任务书中预先设置阶段回执。`)
      }
      throw error
    }
    if (mode === 'handoff') ledger.updateTask(task_id, { handoffAt: new Date().toISOString() })
    return { task_id, revision: ledger.revision, resumed: ended }
  }

  /** 校验调用者是根主控，并取回任务。 */
  async ownedTask(agent, taskId) {
    const subagents = this.ctx.get('subagents')
    const root = subagents === undefined ? agent : subagents.rootOf(agent)
    if (agent.id !== root.id) throw new FishSchoolError('只有主控可以验收、关闭或修改任务')
    const ledger = await this.ledgerForRootId(root.id)
    const task = ledger.task(taskId)
    if (task === undefined) throw new FishSchoolError(`任务 ${taskId} 不在当前台账中`)
    return { ledger, task }
  }

  /**
   * 检查交付候选是否仍与磁盘一致。
   * @param {object} task 任务。
   * @returns {Promise<{stale: boolean, changed: string[], sha256?: string, built_at?: string, entry?: string} | undefined>}
   */
  async candidateState(task, candidate = task.candidate) {
    if (candidate === undefined) return undefined
    const changed = []
    const files = candidate.files ?? {}
    if (files !== null && typeof files === 'object') {
      for (const [relative, expected] of Object.entries(files)) {
        try {
          const absolute = join(task.resolvedCwd ?? process.cwd(), relative)
          const actual = createHash('sha256').update(await readFile(absolute)).digest('hex')
          if (String(expected) !== actual) changed.push(relative)
        } catch {
          changed.push(relative)
        }
      }
    }
    const value = {
      stale: changed.length > 0,
      changed,
      ...(candidate.sha256 === undefined ? {} : { sha256: candidate.sha256 }),
      ...(candidate.built_at === undefined ? {} : { built_at: candidate.built_at }),
      ...(candidate.entry === undefined ? {} : { entry: candidate.entry }),
    }
    return value
  }

  /**
   * 写入验收结论。工作状态与验收状态分离；pass 不会把失败的任务伪装成完成。
   * @param {object} agent 主控。
   * @param {object} input { task_id, verdict, note, evidence_refs, candidate }
   * @returns {Promise<object>}
   */
  async accept(agent, input, signal) {
    signal?.throwIfAborted()
    const { task_id, verdict, note, evidence_refs, candidate } = input
    const { ledger, task } = await this.ownedTask(agent, task_id)
    const allowed = ['pending', 'verifying', 'pass', 'partial', 'fail', 'waived']
    if (!allowed.includes(verdict)) throw new FishSchoolError(`verdict 只能是 ${allowed.join('、')}`)
    if (verdict === 'waived' && !String(note ?? '').trim()) throw new FishSchoolError('豁免（waived）必须写明理由')
    if (verdict === 'pass' && input.allow_stale !== true) {
      const state = await this.candidateState(task, candidate ?? task.candidate)
      if (state?.stale === true) {
        throw new FishSchoolError(`候选在审查后已变化（${state.changed.join('、')}）；请复审或显式 allow_stale 并写明理由`)
      }
    }
    const updated = ledger.updateVerdict(task_id, verdict, { note, evidence: evidence_refs, candidate })
    await ledger.flush()
    return { task_id, verdict: updated.verdict, revision: ledger.revision, candidate: updated.reviewedCandidate }
  }

  /** 主控为任意任务记录审查发现。 */
  async findings(agent, { task_id, findings }, signal) {
    signal?.throwIfAborted()
    const { ledger } = await this.ownedTask(agent, task_id)
    const updated = ledger.addFindings(task_id, findings)
    await ledger.flush()
    return { task_id, findings: updated.findings, revision: ledger.revision }
  }

  /** 审查鱼为自己的直属任务记录发现（不需要主控权限）。 */
  async reportFindings(agent, findings, signal) {
    signal?.throwIfAborted()
    const subagents = this.ctx.get('subagents')
    const root = subagents === undefined ? agent : subagents.rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const task = ledger.taskForChild(agent.id)
    if (task === undefined) throw new FishSchoolError('当前会话不是受管鱼，无法提交审查发现。')
    const updated = ledger.addFindings(task.taskId, findings)
    await ledger.flush()
    return { task_id: task.taskId, findings: updated.findings, revision: ledger.revision }
  }

  /** 关闭被覆盖或不再需要的任务；保留历史，不再计入未完成。 */
  async close(agent, { task_id, reason }, signal) {
    signal?.throwIfAborted()
    const { ledger } = await this.ownedTask(agent, task_id)
    const task = ledger.closeTask(task_id, reason)
    await ledger.flush()
    return { task_id, status: task.status, revision: ledger.revision }
  }

  /**
   * 补充/修正任务书：墙钟、写入范围、验收条件。
   * 已结束任务补墙钟时默认重新打开（reopen:false 可只更新记录）；其余修改等待 fish_guide。
   */
  async amend(agent, input, signal) {
    signal?.throwIfAborted()
    const { ledger, task } = await this.ownedTask(agent, input.task_id)
    const wasEnded = task.endedAt !== undefined || isTerminalTask(task) || finalReceiptLocked(task)
    const reopen = input.reopen === true || (wasEnded && input.limits !== undefined && input.reopen !== false)
    const patch = {}
    if (input.limits !== undefined) {
      const limits = { ...(normalizeLimits(task.limits) ?? {}), ...(normalizeLimits(input.limits) ?? {}) }
      patch.limits = limits
      patch.deadlineAt = deadlineFor(undefined, limits, Date.now())
    }
    const resolveScopes = async scopes => Promise.all(scopes.map(scope => canonicalPath(this.ctx, task.resolvedCwd, scopePrefix(scope), signal)))
    if (input.write_scope !== undefined) {
      patch.writeScope = input.write_scope.map(String)
      patch.writePaths = await resolveScopes(patch.writeScope)
    }
    if (input.append_scope !== undefined) {
      patch.appendScope = input.append_scope.map(String)
      patch.appendPaths = await resolveScopes(patch.appendScope)
    }
    if (input.read_scope !== undefined) {
      patch.readScope = input.read_scope.map(String)
      patch.readPaths = await resolveScopes(patch.readScope)
    }
    if (input.read_scope_mode !== undefined) {
      patch.readScopeMode = input.read_scope_mode === 'lock' ? 'lock' : 'snapshot'
    }
    if (input.acceptance !== undefined) patch.acceptance = input.acceptance.map(String)
    if (input.invariants !== undefined) patch.invariants = input.invariants.map(String)
    if (input.targets !== undefined) patch.targets = input.targets.map(String)
    if (input.baseline !== undefined) patch.baseline = String(input.baseline)
    if (input.verification !== undefined) patch.verification = String(input.verification)
    if (Object.keys(patch).length === 0) throw new FishSchoolError('fish_amend 至少需要补充一个字段')
    let updated
    if (reopen) updated = ledger.reopenTask(input.task_id, patch)
    else updated = ledger.updateTask(input.task_id, patch, { kind: 'amend' })
    await ledger.flush()
    return {
      task_id: input.task_id,
      status: updated.status,
      limits: updated.limits,
      revision: ledger.revision,
      reopened: reopen,
      ...(wasEnded ? { notice: reopen ? '已重新打开；请用 fish_guide 发送继续指令。' : '任务已结束；本次只更新了记录，子会话仍锁定。续跑请用 fish_guide，或对 limits（墙钟）调用 fish_amend。' } : {}),
    }
  }

  /** 墙钟到期时在台账留下阻塞说明（只写一次）。 */
  markWallExhausted(ledger, task, message) {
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
    const previous = this.reporting.get(task) ?? Promise.resolve()
    const pending = previous.catch(() => {}).then(() => this.writeReport(ledger, task, raw))
    this.reporting.set(task, pending)
    try { return await pending } finally {
      if (this.reporting.get(task) === pending) this.reporting.delete(task)
    }
  }

  async writeReport(ledger, task, raw) {
    if (task.endedAt !== undefined || finalReceiptLocked(task)) {
      throw new FishSchoolError('本任务已结束或已提交最终回执；如需继续，请主控先 fish_amend 或 fish_guide 续跑')
    }
    if (raw.candidate !== undefined) ledger.setCandidate(task.taskId, raw.candidate)
    const checkpoint = raw.stage === 'checkpoint'
    if (!checkpoint && raw.outcome === 'done' && [...ledger.tasks.values()].some(child => child.parentTaskId === task.taskId && holdsLease(child))) {
      throw new FishSchoolError('仍有直属任务在运行，请等待后集成验收，或先提交阶段回执')
    }
    const { receipt, truncated } = normalizeReceipt(raw)
    // 完整回执落盘，台账只保留短摘要与引用；父代理可 read 该文件查看完整内容。
    let ref
    try {
      const safeRoot = String(ledger.rootSessionId).replace(/[^A-Za-z0-9._-]/g, '_')
      const receiptsDir = join(this.config.stateDir, 'roots', safeRoot, 'receipts')
      await mkdir(receiptsDir, { recursive: true })
      const file = join(receiptsDir, `${task.taskId}-${randomUUID()}.json`)
      const payload = { task_id: task.taskId, root_session_id: ledger.rootSessionId, received_at: new Date().toISOString(), receipt: raw }
      if (JSON.stringify(payload).length > 16000) Object.assign(payload, { receipt, truncated: true })
      await writeFile(file, JSON.stringify(payload, null, 2), 'utf8')
      ref = file
    } catch (error) {
      this.problems.push(`写入完整回执失败：${String(error)}`)
    }
    const entry = { ...receipt, source: 'reported', truncated, ...(ref === undefined ? {} : { ref }) }
    const updated = checkpoint ? ledger.updateTask(task.taskId, { checkpoint: entry }) : ledger.addReceipt(task.taskId, entry)
    await ledger.flush()
    return {
      task_id: task.taskId,
      revision: ledger.revision,
      outcome: updated.status,
      stage: checkpoint ? 'checkpoint' : 'final',
      truncated,
      ...(ref === undefined ? {} : { receipt_ref: ref }),
    }
  }

  // 工具按调用者记住上次成功读取的位置。显式游标可用于重放，快照可随时重建。
  async readCrew(agent, options, signal) {
    const cursor = options.since_revision ?? this.crewCursors.get(agent)
    // 首次等待从 0 开始，确保能看到等待前已经落地的回执。
    const since = options.snapshot ? undefined : cursor ?? (options.wait === true ? 0 : undefined)
    const query = { ...options, ...(since === undefined ? {} : { since_revision: since }) }
    const result = await this.crew(agent, query, signal)
    if (result.mode !== 'focus') {
      this.crewCursors.set(agent, Math.max(this.crewCursors.get(agent) ?? 0, result.revision))
    }
    return result
  }

  /**
   * 鱼群/任务视图。`wait: true` 时按语义事件等待：默认只在任务进入终态、
   * 出现 needs/findings/verdict 或看门狗停滞时醒来，而不是每一次台账写入。
   * @param {object} agent 调用者。
   * @param {object} [options] { wait, until, wake_on, coalesce_ms, since_revision, focus, timeout_ms }
   * @returns {Promise<object>}
   */
  async crew(agent, options = {}, signal) {
    signal?.throwIfAborted()
    const subagents = this.ctx.get('subagents')
    const root = subagents === undefined ? agent : subagents.rootOf(agent)
    const ledger = await this.ledgerForRootId(root.id)
    const until = options.snapshot === true ? 'snapshot' : normalizeUntil(options)
    const wakeOn = new Set(Array.isArray(options.wake_on) && options.wake_on.length > 0 ? options.wake_on.map(String) : DEFAULT_WAKE_ON)
    const focus = new Set(Array.isArray(options.focus) ? options.focus.map(String) : [])
    const coalesceDefault = until === 'milestone' || until === 'decision' ? 2000 : 0
    const coalesceMs = Math.min(Math.max(Number(options.coalesce_ms ?? coalesceDefault) || 0, 0), 30000)
    const since = Number.isSafeInteger(options.since_revision) ? options.since_revision : ledger.revision
    if (since < 0 || since > ledger.revision) throw new FishSchoolError('修订号不属于当前台账范围，请省略它重新取快照')
    const tasks = () => this.visibleTasks(agent, ledger)
    const scoped = () => {
      const visible = tasks()
      return focus.size === 0 ? visible : visible.filter(task => focus.has(task.taskId))
    }
    const matches = () => {
      const target = scoped()
      if (until === 'snapshot') return false
      if (until === 'settled' || until === 'focus_settled') {
        return target.every(task => isTerminalTask(task))
          || target.some(task => task.revision > since && task.lastEventKind === 'stalled')
      }
      return target.some(task => {
        if (task.revision <= since) return false
        if (until === 'decision') {
          return isTerminalTask(task) || task.needs !== undefined
            || task.lastEventKind === 'findings' || task.lastEventKind === 'verdict' || task.lastEventKind === 'stalled'
        }
        return isWakeEvent(task, since, until, wakeOn)
      })
    }
    let timedOut = false
    let wakeReason = until === 'snapshot' ? 'snapshot' : 'initial'
    let waitedMs = 0
    let timeoutRequested
    let timeoutEffective
    let timeoutClamped = false
    if (options.wait === true && until !== 'snapshot') {
      const startedAt = Date.now()
      timeoutRequested = Number(options.timeout_ms) || this.config.waitTimeoutMs
      timeoutEffective = Math.min(Math.max(timeoutRequested, 1), this.config.maxWaitTimeoutMs)
      timeoutClamped = timeoutRequested !== timeoutEffective
      const deadline = startedAt + timeoutEffective
      let cursor = since
      // 首次等待先返回当前状态，避免主控在看不到任何任务时空等；它是快照，不是事件。
      const initial = since === 0 && scoped().length > 0
      const settleReason = until === 'settled' || until === 'focus_settled' ? 'settled' : until === 'decision' ? 'decision' : 'milestone'
      let matched = initial || matches()
      // 首次快照不需要去抖；真实事件才等静默窗口。
      let lastMatchAt = matched ? Date.now() - (initial ? coalesceMs : 0) : 0
      while (true) {
        if (matched && coalesceMs === 0) { wakeReason = initial ? 'initial' : settleReason; break }
        if (matched) {
          const quietLeft = lastMatchAt + coalesceMs - Date.now()
          if (quietLeft <= 0) { wakeReason = initial ? 'initial' : settleReason; break }
          const remaining = deadline - Date.now()
          if (remaining <= 0) { timedOut = true; wakeReason = 'timeout'; break }
          const entry = await this.waitForChange(root.id, cursor, Math.min(quietLeft, remaining), ledger.revision, signal)
          if (!entry.changed) {
            wakeReason = settleReason
            break
          }
          cursor = entry.revision
          if (matches()) lastMatchAt = Date.now()
          continue
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) { timedOut = true; wakeReason = 'timeout'; break }
        const entry = await this.waitForChange(root.id, cursor, remaining, ledger.revision, signal)
        if (!entry.changed) { timedOut = true; wakeReason = 'timeout'; break }
        cursor = entry.revision
        if (matches()) { matched = true; lastMatchAt = Date.now() }
      }
      waitedMs = Date.now() - startedAt
      // 首次快照保留 initial，真实事件才按等待模式归类。
      if (matched && !timedOut && wakeReason === 'coalesced') {
        wakeReason = settleReason
      } else if (!matched && !timedOut) {
        wakeReason = 'coalesced'
      }
    }
    const visible = tasks()
    const counts = {}
    for (const task of visible) counts[task.status] = (counts[task.status] ?? 0) + 1
    let selected
    if (until === 'snapshot') {
      selected = focus.size === 0 ? visible : visible.filter(task => focus.has(task.taskId))
    } else if (until === 'settled' || until === 'focus_settled') {
      selected = scoped()
    } else if (until === 'any') {
      selected = visible.filter(task => task.revision > since || focus.has(task.taskId))
    } else if (since === 0) {
      selected = scoped()
    } else if (focus.size > 0) {
      selected = visible.filter(task => focus.has(task.taskId) && (task.revision > since || isTerminalTask(task)))
    } else {
      selected = visible.filter(task => isWakeEvent(task, since, until, wakeOn))
    }
    const blocking = selected.filter(task => task.needs).map(task => ({ task_id: task.taskId, needs: task.needs }))
    const candidateStates = new Map(await Promise.all(selected.filter(task => task.candidate !== undefined)
      .map(async task => [task.taskId, await this.candidateState(task)])))
    let delivery
    if (options.delivery_check === true) {
      const blockers = []
      for (const task of visible) {
        if (task.status === 'running' || task.status === 'pending') blockers.push(`${task.taskId} 仍在运行`)
        else if (task.verdict === 'fail') blockers.push(`${task.taskId} 验收不通过`)
        else if (task.verdict === 'pending' && task.status !== 'closed') blockers.push(`${task.taskId} 待验收`)
        if (task.candidate !== undefined) {
          const state = await this.candidateState(task)
          if (state?.stale === true) blockers.push(`${task.taskId} 候选已变化（${state.changed.join('、')}）`)
          if (task.verdict === 'pass' && task.reviewedCandidate === undefined) {
            blockers.push(`${task.taskId} 通过但未绑定审查候选`)
          } else if (task.reviewedCandidate?.sha256 !== undefined && task.candidate.sha256 !== undefined
            && task.reviewedCandidate.sha256 !== task.candidate.sha256) {
            blockers.push(`${task.taskId} 审查候选与交付候选不一致`)
          }
        }
      }
      delivery = { ready: blockers.length === 0, blockers }
    }
    const views = selected.map(task => {
      const view = taskView(task)
      if (candidateStates.has(task.taskId)) view.candidate_state = candidateStates.get(task.taskId)
      if (task.usage.inputHandoffSuggested === true && task.handoffNoticeShown !== true) {
        task.handoffNoticeShown = true
      } else {
        delete view.usage.input_handoff_suggested
      }
      return view
    })
    return {
      revision: ledger.revision,
      root_session_id: root.id,
      mode: until === 'snapshot' ? (focus.size ? 'focus' : 'snapshot') : until,
      until,
      total: visible.length,
      counts,
      ...(timedOut ? { timed_out: true } : {}),
      wake_reason: wakeReason,
      waited_ms: waitedMs,
      quiet: !timedOut && selected.length === 0,
      matched: selected.length,
      next_since_revision: ledger.revision,
      ...(timeoutRequested === undefined ? {} : { timeout_ms_requested: timeoutRequested, timeout_ms_effective: timeoutEffective, timeout_clamped: timeoutClamped }),
      blocking,
      ...(delivery === undefined ? {} : { delivery }),
      tasks: views,
    }
  }

  /** 调用者可见的任务：根看全树，受管子代理看自己与后代。 */
  visibleTasks(agent, ledger) {
    const self = ledger.taskForChild(agent.id)
    if (self === undefined) return agent.id === ledger.rootSessionId ? [...ledger.tasks.values()] : []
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
  waitForChange(rootId, since, timeoutMs, revisionAtWait, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted()
      const current = this.ledgers.get(rootId)?.revision
      if (current !== undefined && current > since) {
        resolve({ changed: true, revision: current })
        return
      }
      let set = this.waiters.get(rootId)
      if (!set) this.waiters.set(rootId, set = new Set())
      const cleanup = () => {
        clearTimeout(waiter.timer)
        set.delete(waiter)
        if (!set.size) this.waiters.delete(rootId)
        signal?.removeEventListener('abort', abort)
      }
      const abort = () => { cleanup(); reject(signal.reason) }
      const waiter = { since, revisionAtWait, resolve: result => { cleanup(); resolve(result) } }
      set.add(waiter)
      waiter.timer = setTimeout(() => waiter.resolve({ changed: false, revision: this.ledgers.get(rootId)?.revision ?? revisionAtWait }), timeoutMs)
      signal?.addEventListener('abort', abort, { once: true })
    })
  }

  /** 台账修订号变化时唤醒对应等待者。 */
  notifyRevision(rootId, revision) {
    const set = this.waiters.get(rootId)
    if (set === undefined) return
    for (const waiter of [...set]) {
      if (revision <= waiter.since) continue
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
 * 受管二级派工的启动前校验：委派授权、允许模板、深度与写作用域包含。
 * @param {object} ledger 任务台账。
 * @param {object | undefined} parentTask 调用者的任务（主控为 undefined）。
 * @param {object} task 新任务的结构化任务。
 * @param {string} presetId 子代理 preset。
 * @param {readonly string[]} writeScope 子任务写作用域。
 * @param {number | undefined} maxDepth 绝对深度上限。
 * @returns {string | undefined} 拒绝原因；undefined 表示通过。
 */
function validateChildDeploy(ledger, parentTask, presetId, writeScope, maxDepth, cwd) {
  if (parentTask === undefined) return undefined
  if (!holdsLease(parentTask) || parentTask.receipts.length || parentTask.handoffAt || deadlinePassed(parentTask)) return '父任务已收尾或到期，无法继续委派。'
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
  const parentScopes = leasePaths(parentTask, 'write', cwd)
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
  return undefined
}

/** 校验并归一化 limits（只保留 wall_minutes）。 */
function normalizeLimits(raw) {
  if (raw === undefined || raw === null) return undefined
  const limits = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'tool_calls' || key === 'images') continue
    if (key !== 'wall_minutes') {
      throw new FishSchoolError(`limits 只支持 wall_minutes；收到 ${JSON.stringify(key)}`)
    }
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new FishSchoolError('limits.wall_minutes 必须是大于或等于 1 的整数')
    }
    limits.wall_minutes = value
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

function checkActions(task, tools) {
  const required = new Set(task.requiredActions ?? [])
  if (task.contractVersion !== undefined && ![1, 2, 3].includes(task.contractVersion)) throw new Error('契约版本应为 1、2 或 3')
  if (task.contractVersion === 3 && (!task.requestKey?.trim() || required.size === 0)) throw new Error('契约 3 需要 request_key 和 required_actions')
  if (task.writeScope?.length || task.appendScope?.length) required.add('write')
  if (required.has('write') && !task.writeScope?.length && !task.appendScope?.length) throw new Error('写文件需要填写 write_scope 或 append_scope')
  const available = availableActions(tools)
  const missing = [...required].filter(action => !Object.hasOwn(ACTION_TOOLS, action) || !available.includes(action))
  if (missing.length) throw new Error(`预设缺少所需操作 ${missing.join('、')}。该预设支持 ${available.join('、')}。请调整任务或改派有相应能力的角色。`)
}

function deadlineFor(parentTask, limits, start = Date.now()) {
  const times = []
  if (limits?.wall_minutes) times.push(start + limits.wall_minutes * 60000)
  const parentDeadline = parentTask?.deadlineAt ?? (parentTask?.limits.wall_minutes
    ? deadlineFor(undefined, parentTask.limits, Date.parse(parentTask.startedAt ?? parentTask.createdAt)) : undefined)
  if (parentDeadline) times.push(Date.parse(parentDeadline))
  return times.length ? new Date(Math.min(...times)).toISOString() : undefined
}

function deadlinePassed(task) {
  const end = task.deadlineAt ?? deadlineFor(undefined, task.limits, Date.parse(task.startedAt ?? task.createdAt))
  return end !== undefined && Date.now() >= Date.parse(end)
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
