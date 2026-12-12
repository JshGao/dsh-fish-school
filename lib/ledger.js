/**
 * 鱼群战术：按根会话分区的任务台账。
 *
 * 报告的核心要求之一是「任务与回执的运行时契约」：
 * - 每次派工都有稳定任务 ID、父子关系、请求去重键与实际工作目录；
 * - 需求表版本化，任务引用某个版本；
 * - 回执与验收状态分开记录；
 * - 整本台账按根会话持久化，进程重启后仍可读，运行中任务标记为 interrupted。
 *
 * 本模块只做纯数据与原子持久化，不依赖 Cordis；服务层负责事件订阅与通知。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 台账 schema 版本。 */
export const LEDGER_SCHEMA = 1

/** 任务状态。 */
export const TASK_STATUS = Object.freeze({
  /** 已登记、尚未激活成功。 */
  pending: 'pending',
  /** 子代理运行中。 */
  running: 'running',
  /** 子代理正常结束且已提交/推导出回执。 */
  done: 'done',
  /** 子代理自报部分完成。 */
  partial: 'partial',
  /** 子代理自报阻塞。 */
  blocked: 'blocked',
  /** 子代理结束但没有回执，宿主按最终输出推导摘要。 */
  unreported: 'unreported',
  /** 进程重启后发现任务没有活着的会话。 */
  interrupted: 'interrupted',
  /** 启动失败。 */
  failed: 'failed',
  /** 主控显式关闭（被后续任务覆盖或不再需要）。 */
  closed: 'closed',
})

/** 验收状态（与工作状态分开）。 */
export const VERDICT_STATUS = Object.freeze({
  pending: 'pending',
  verifying: 'verifying',
  pass: 'pass',
  partial: 'partial',
  fail: 'fail',
  /** 主控明确接受缺口并豁免（需要写明理由）。 */
  waived: 'waived',
})

/** 默认回执限制（报告第 3 节建议值）。 */
export const RECEIPT_LIMITS = Object.freeze({
  summaryChars: 200,
  evidenceRefs: 3,
  serializedChars: 1000,
})

/** 生成根会话目录名（session id 只含安全字符，仍做一次防御性替换）。 */
function rootDirName(rootSessionId) {
  return String(rootSessionId).replace(/[^A-Za-z0-9._-]/g, '_')
}

/** 当前时间。 */
function now() {
  return new Date().toISOString()
}

/** 深拷贝 JSON 数据。 */
function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * 规范化一条回执：截断摘要、证据引用与序列化总长，保留任务 ID、状态与阻塞原因。
 * @param {object} receipt 原始回执。
 * @returns {{receipt: object, truncated: boolean}}
 */
export function normalizeReceipt(receipt) {
  const outcome = ['done', 'partial', 'blocked'].includes(receipt?.outcome) ? receipt.outcome : 'partial'
  const summary = String(receipt?.summary ?? '').replace(/\s+/g, ' ').trim()
  const evidenceRefs = Array.isArray(receipt?.evidence_refs)
    ? receipt.evidence_refs.map(item => String(item).trim()).filter(item => item !== '').slice(0, RECEIPT_LIMITS.evidenceRefs)
    : []
  const needs = String(receipt?.needs ?? '').replace(/\s+/g, ' ').trim()
  const normalized = {
    outcome,
    summary: summary.slice(0, RECEIPT_LIMITS.summaryChars),
    evidence_refs: evidenceRefs,
    ...(needs === '' ? {} : { needs: needs.slice(0, RECEIPT_LIMITS.summaryChars) }),
  }
  let truncated = summary.length > RECEIPT_LIMITS.summaryChars || needs.length > RECEIPT_LIMITS.summaryChars
    || (receipt?.evidence_refs?.length ?? 0) > RECEIPT_LIMITS.evidenceRefs
  while (JSON.stringify(normalized).length > RECEIPT_LIMITS.serializedChars && normalized.evidence_refs.length) {
    normalized.evidence_refs.pop()
    truncated = true
  }
  while (JSON.stringify(normalized).length > RECEIPT_LIMITS.serializedChars) {
    normalized.summary = normalized.summary.slice(0, -16)
    if (normalized.needs) normalized.needs = normalized.needs.slice(0, -16)
    truncated = true
  }
  return { receipt: normalized, truncated }
}

/** 一条任务的展示视图（给模型看，保持短小）。 */
export function taskView(task, { includeReceipt = true } = {}) {
  const started = Date.parse(task.startedAt ?? task.createdAt)
  const elapsed = Math.max(0, Math.floor(((task.endedAt ? Date.parse(task.endedAt) : Date.now()) - started) / 1000))
  return {
    task_id: task.taskId,
    parent_task_id: task.parentTaskId,
    name: task.name,
    preset: task.preset,
    depth: task.depth,
    status: task.status,
    verdict: task.verdict,
    ...(task.verdictNote === undefined ? {} : { verdict_note: task.verdictNote }),
    ...(task.verdictEvidence?.length ? { verdict_evidence: task.verdictEvidence } : {}),
    ...(task.findings?.length ? { findings: task.findings } : {}),
    ...(task.candidate === undefined ? {} : { candidate: task.candidate }),
    ...(task.reviewedCandidate === undefined ? {} : { reviewed_candidate: task.reviewedCandidate }),
    ...(task.closedAt === undefined ? {} : { closed_at: task.closedAt, closed_reason: task.closedReason }),
    ...(task.reopenedAt === undefined ? {} : { reopened_at: task.reopenedAt }),
    ...(task.appendScope?.length ? { append_scope: task.appendScope } : {}),
    ...(task.readScopeMode === undefined ? {} : { read_scope_mode: task.readScopeMode }),
    ...(task.executor === undefined ? {} : { executor: task.executor }),
    ...(task.executionPreset === undefined ? {} : { execution_preset: task.executionPreset }),
    revision: task.revision,
    ...(task.requestKey === undefined ? {} : { request_key: task.requestKey }),
    ...(task.requirementRefs.length === 0 ? {} : { requirement_refs: task.requirementRefs }),
    ...(task.resolvedCwd === undefined ? {} : { cwd: task.resolvedCwd }),
    ...(task.writeScope.length === 0 ? {} : { write_scope: task.writeScope }),
    ...(task.dependsOn.length === 0 ? {} : { depends_on: task.dependsOn }),
    ...(task.exclusiveResources.length === 0 ? {} : { exclusive_resources: task.exclusiveResources }),
    ...(task.readScope?.length ? { read_scope: task.readScope } : {}),
    ...(task.handoffAt ? { handoff_requested: task.handoffAt } : {}),
    ...(task.checkpoint ? { checkpoint: clone(task.checkpoint) } : {}),
    active: !task.endedAt,
    last_activity_at: task.lastActivityAt ?? task.updatedAt,
    ...(task.stallNotifiedAt === undefined ? {} : { stalled_at: task.stallNotifiedAt }),
    usage: {
      elapsed_seconds: elapsed,
      ...(task.limits.wall_minutes === undefined ? {} : { wall_minutes_limit: task.limits.wall_minutes }),
      ...(task.deadlineAt ? { deadline_at: task.deadlineAt } : {}),
      tool_calls: task.usage.toolCalls,
      images: task.usage.images,
      ...(task.usage.inputTokensPeak === 0 ? {} : { input_tokens_peak: task.usage.inputTokensPeak }),
      ...(task.usage.inputHandoffSuggested === true ? { input_handoff_suggested: true } : {}),
    },
    ...(includeReceipt && task.receipts.length > 0 ? { receipt: clone(task.receipts.at(-1)) } : {}),
    ...(task.needs === undefined ? {} : { needs: task.needs }),
    ...(task.diagnostic === undefined ? {} : { diagnostic: task.diagnostic.slice(0, 300) }),
  }
}

/** 按根会话分区的一本任务台账。 */
export class TaskLedger {
  /**
   * @param {object} options
   * @param {string} options.stateDir 鱼群状态目录。
   * @param {string} options.rootSessionId 根会话（主控）ID。
   * @param {(rootSessionId: string, revision: number) => void} [options.onRevision] 修订号变化回调。
   */
  constructor({ stateDir, rootSessionId, onRevision }) {
    this.stateDir = stateDir
    this.rootSessionId = rootSessionId
    this.dir = join(stateDir, 'roots', rootDirName(rootSessionId))
    this.file = join(this.dir, 'ledger.json')
    this.revision = 0
    this.nextSeq = 1
    /** @type {Map<string, object>} taskId → task */
    this.tasks = new Map()
    /** @type {Map<string, string>} childSessionId → taskId */
    this.byChild = new Map()
    /** @type {Map<string, object[]>} requirementId → versions */
    this.requirements = new Map()
    /** @type {Promise<void>} 串行化写盘 */
    this.saveChain = Promise.resolve()
    this.flushSeq = 0
    this.dirty = false
    this.onRevision = onRevision
  }

  /** 从磁盘加载台账；文件缺失或损坏时从空台账开始。 */
  async load() {
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8'))
      if (raw?.schema !== LEDGER_SCHEMA || raw.rootSessionId !== this.rootSessionId) return this
      this.revision = Number.isSafeInteger(raw.revision) ? raw.revision : 0
      this.nextSeq = Number.isSafeInteger(raw.nextSeq) ? raw.nextSeq : 1
      for (const task of raw.tasks ?? []) {
        this.tasks.set(task.taskId, task)
        if (task.childSessionId !== undefined) this.byChild.set(task.childSessionId, task.taskId)
      }
      for (const [id, versions] of Object.entries(raw.requirements ?? {})) {
        this.requirements.set(id, versions)
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return this
  }

  /** 序列化为可写盘结构。 */
  toJSON() {
    return {
      schema: LEDGER_SCHEMA,
      rootSessionId: this.rootSessionId,
      revision: this.revision,
      nextSeq: this.nextSeq,
      requirements: Object.fromEntries(this.requirements),
      tasks: [...this.tasks.values()],
    }
  }

  /** 标记台账变化并安排一次原子写盘。 */
  touch(kind = 'update') {
    this.revision += 1
    this.lastEventKind = kind
    this.lastEventAt = now()
    this.dirty = true
    this.saveChain = this.saveChain.then(() => this.doFlush()).catch(() => {})
    try {
      this.onRevision?.(this.rootSessionId, this.revision)
    } catch { /* 修订通知失败不影响台账 */ }
    return this.revision
  }

  /** 立即写盘（同一本台账串行）。 */
  async save() {
    this.touch()
    await this.flush()
  }

  /** 等待队列中的写盘全部完成，并确保当前脏数据落盘。 */
  async flush() {
    this.saveChain = this.saveChain.then(() => this.doFlush())
    return this.saveChain
  }

  /** 实际落盘；调用方必须保证串行。 */
  async doFlush() {
    if (!this.dirty) return
    this.dirty = false
    await mkdir(this.dir, { recursive: true })
    const temp = `${this.file}.${process.pid}-${this.flushSeq++}.tmp`
    await writeFile(temp, `${JSON.stringify(this.toJSON(), null, 2)}\n`, 'utf8')
    await rename(temp, this.file)
  }

  /** 分配下一个任务 ID。 */
  nextTaskId() {
    const id = `task-${this.nextSeq}`
    this.nextSeq += 1
    return id
  }

  /** 读取任务。 */
  task(taskId) {
    return this.tasks.get(taskId)
  }

  /** 按子会话 ID 找任务。 */
  taskForChild(childSessionId) {
    const taskId = this.byChild.get(childSessionId)
    return taskId === undefined ? undefined : this.tasks.get(taskId)
  }

  /**
   * 按（父任务, request_key）查找已有任务，用于派工去重。
   * @param {string | undefined} parentTaskId 父任务 ID。
   * @param {string} requestKey 请求键。
   * @returns {object | undefined}
   */
  findByRequest(parentTaskId, requestKey) {
    for (const task of this.tasks.values()) {
      if (task.requestKey === requestKey && (task.parentTaskId ?? undefined) === (parentTaskId ?? undefined)) return task
    }
    return undefined
  }

  /**
   * 登记一条任务。
   * @param {object} input 任务初始字段。
   * @returns {object} 登记后的任务记录。
   */
  createTask(input) {
    const task = {
      taskId: input.taskId ?? this.nextTaskId(),
      parentTaskId: input.parentTaskId ?? null,
      parentSessionId: input.parentSessionId,
      childSessionId: undefined,
      runIds: [],
      depth: input.depth,
      preset: input.preset,
      name: input.name,
      requestKey: input.requestKey,
      fingerprint: input.fingerprint,
      requirementRefs: input.requirementRefs ?? [],
      objective: input.objective,
      resolvedCwd: input.resolvedCwd,
      writeScope: input.writeScope ?? [],
      writePaths: input.writePaths,
      appendScope: input.appendScope ?? [],
      readScope: input.readScope ?? [],
      readPaths: input.readPaths,
      readScopeMode: input.readScopeMode ?? 'snapshot',
      executor: input.executor ?? 'native',
      executionPreset: input.executionPreset,
      deadlineAt: input.deadlineAt,
      limits: input.limits ?? {},
      delegation: input.delegation ?? undefined,
      dependsOn: input.dependsOn ?? [],
      exclusiveResources: input.exclusiveResources ?? [],
      usage: { toolCalls: 0, images: 0, inputTokensPeak: 0 },
      status: TASK_STATUS.pending,
      verdict: VERDICT_STATUS.pending,
      verdictNote: undefined,
      verdictEvidence: [],
      findings: [],
      candidate: undefined,
      reviewedCandidate: undefined,
      lastEventKind: 'created',
      lastEventAt: now(),
      handoffNoticeShown: false,
      closedAt: undefined,
      closedReason: undefined,
      reopenedAt: undefined,
      revision: 0,
      receipts: [],
      needs: undefined,
      diagnostic: undefined,
      stopReason: undefined,
      createdAt: now(),
      startedAt: undefined,
      endedAt: undefined,
      updatedAt: now(),
    }
    this.tasks.set(task.taskId, task)
    this.touch()
    task.revision = this.revision
    return task
  }

  /**
   * 合并更新一条任务。
   * @param {string} taskId 任务 ID。
   * @param {object} patch 要合并的字段。
   * @returns {object | undefined} 更新后的任务。
   */
  updateTask(taskId, patch, options = {}) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    const statusChanged = patch.status !== undefined && patch.status !== task.status
    Object.assign(task, patch, { updatedAt: now() })
    if (patch.childSessionId !== undefined) this.byChild.set(patch.childSessionId, taskId)
    const kind = options.kind ?? (statusChanged ? 'status' : 'update')
    if (patch.revision === undefined) this.touch(kind)
    else this.revision = Math.max(this.revision + 1, patch.revision)
    task.revision = this.revision
    task.lastEventKind = kind
    task.lastEventAt = now()
    return task
  }

  /**
   * 追加一条回执并更新工作状态。
   * @param {string} taskId 任务 ID。
   * @param {object} receipt 已规范化的回执。
   * @returns {object | undefined} 更新后的任务。
   */
  addReceipt(taskId, receipt) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    const status = receipt.outcome === 'done' ? TASK_STATUS.done
      : receipt.outcome === 'blocked' ? TASK_STATUS.blocked
        : TASK_STATUS.partial
    task.receipts.push({ ...receipt, at: now() })
    if (task.receipts.length > 8) task.receipts = task.receipts.slice(-8)
    task.status = status
    task.needs = receipt.needs
    task.updatedAt = now()
    this.touch('receipt')
    task.revision = this.revision
    task.lastEventKind = 'receipt'
    task.lastEventAt = now()
    return task
  }

  /**
   * 写入验收结论（不改工作状态）。
   * @param {string} taskId 任务编号。
   * @param {string} verdict 结论（pending/verifying/pass/partial/fail/waived）。
   * @param {object} [options] { note, evidence, candidate }
   * @returns {object | undefined}
   */
  updateVerdict(taskId, verdict, options = {}) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    if (!Object.values(VERDICT_STATUS).includes(verdict)) throw new Error(`非法验收结论：${JSON.stringify(verdict)}`)
    task.verdict = verdict
    task.verdictNote = options.note === undefined ? undefined : String(options.note).slice(0, 400)
    task.verdictEvidence = Array.isArray(options.evidence) ? options.evidence.map(String).slice(0, 8) : []
    task.verifiedAt = now()
    if (options.candidate !== undefined) task.reviewedCandidate = options.candidate
    this.touch('verdict')
    task.revision = this.revision
    task.lastEventKind = 'verdict'
    task.lastEventAt = now()
    return task
  }

  /**
   * 记录结构化审查发现。
   * @param {string} taskId 任务编号。
   * @param {readonly object[]} findings 发现列表。
   * @returns {object | undefined}
   */
  addFindings(taskId, findings) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    const normalized = (Array.isArray(findings) ? findings : []).map(item => ({
      requirement_id: String(item?.requirement_id ?? item?.requirementId ?? ''),
      verdict: String(item?.verdict ?? 'partial'),
      evidence: String(item?.evidence ?? ''),
      fix: String(item?.fix ?? ''),
      severity: String(item?.severity ?? 'minor'),
    })).slice(0, 40)
    task.findings = normalized
    this.touch('findings')
    task.revision = this.revision
    task.lastEventKind = 'findings'
    task.lastEventAt = now()
    return task
  }

  /**
   * 记录交付候选与构建哈希。
   * @param {string} taskId 任务编号。
   * @param {object} candidate { sha256, files, built_at, entry }
   * @returns {object | undefined}
   */
  setCandidate(taskId, candidate) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    task.candidate = candidate === undefined ? undefined : JSON.parse(JSON.stringify(candidate))
    this.touch('candidate')
    task.revision = this.revision
    task.lastEventKind = 'candidate'
    task.lastEventAt = now()
    return task
  }

  /**
   * 主控显式关闭任务（被覆盖或不再需要）。
   * @param {string} taskId 任务编号。
   * @param {string} reason 理由。
   * @returns {object | undefined}
   */
  closeTask(taskId, reason) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    const endedAt = task.endedAt ?? now()
    task.closedAt = now()
    task.closedReason = String(reason ?? '').slice(0, 300)
    task.endedAt = endedAt
    task.status = TASK_STATUS.closed
    this.touch('closed')
    task.revision = this.revision
    task.lastEventKind = 'closed'
    task.lastEventAt = now()
    return task
  }

  /**
   * 重新打开一个已结束任务，允许续跑并提交新的最终回执。
   * @param {string} taskId 任务编号。
   * @param {object} [patch] 可同时补充 limits/writeScope 等。
   * @returns {object | undefined}
   */
  reopenTask(taskId, patch = {}) {
    const task = this.tasks.get(taskId)
    if (task === undefined) return undefined
    Object.assign(task, patch)
    task.status = TASK_STATUS.running
    task.endedAt = undefined
    task.closedAt = undefined
    task.closedReason = undefined
    task.reopenedAt = now()
    task.lastActivityAt = task.reopenedAt
    task.stallNotifiedAt = undefined
    this.touch('reopened')
    task.revision = this.revision
    task.lastEventKind = 'reopened'
    task.lastEventAt = now()
    return task
  }

  /**
   * 登记或更新需求表。同一 ID 的新内容产生新版本；内容相同则返回当前版本。
   * @param {object[]} requirements 需求条目。
   * @returns {{id: string, version: number}[]} 每条需求的当前版本。
   */
  upsertRequirements(requirements) {
    const result = []
    for (const raw of requirements) {
      const id = String(raw.id ?? '').trim()
      if (id === '') throw new Error('需求 id 不能为空')
      const versions = this.requirements.get(id) ?? []
      const current = versions.at(-1)
      const next = {
        id,
        version: current === undefined ? 1 : current.version + 1,
        text: String(raw.text ?? '').trim(),
        kind: raw.kind ?? 'explicit',
        user_action: raw.user_action === undefined ? undefined : String(raw.user_action).trim(),
        criterion: raw.criterion === undefined ? undefined : String(raw.criterion).trim(),
        evidence: raw.evidence === undefined ? undefined : String(raw.evidence).trim(),
        updatedAt: now(),
      }
      if (current !== undefined
        && current.text === next.text && current.kind === next.kind
        && current.user_action === next.user_action && current.criterion === next.criterion
        && current.evidence === next.evidence) {
        result.push({ id, version: current.version })
        continue
      }
      versions.push(next)
      this.requirements.set(id, versions)
      result.push({ id, version: next.version })
    }
    this.touch()
    return result
  }

  /**
   * 解析需求引用（`ID` 取最新版本，`ID@N` 取指定版本）。
   * @param {readonly string[]} refs 引用列表。
   * @returns {object[]} 解析后的需求正文；未知引用抛错。
   */
  resolveRequirements(refs) {
    const resolved = []
    for (const ref of refs ?? []) {
      const match = /^([A-Za-z0-9._-]+)(?:@(\d+))?$/.exec(String(ref).trim())
      if (match === null) throw new Error(`需求引用格式非法：${JSON.stringify(ref)}；应为 ID 或 ID@version`)
      const versions = this.requirements.get(match[1])
      if (versions === undefined || versions.length === 0) throw new Error(`未知需求 ID：${match[1]}`)
      const version = match[2] === undefined ? versions.at(-1).version : Number(match[2])
      const entry = versions.find(item => item.version === version)
      if (entry === undefined) throw new Error(`需求 ${match[1]} 没有版本 ${version}`)
      resolved.push(entry)
    }
    return resolved
  }

  /**
   * 重启恢复：把没有存活子会话的 running 任务标记为 interrupted。
   * @param {(childSessionId: string | undefined) => boolean} isAlive 判断子会话是否仍存活。
   * @returns {number} 被标记的任务数。
   */
  reconcile(isAlive) {
    let changed = 0
    for (const task of this.tasks.values()) {
      if (task.endedAt) continue
      if (task.childSessionId !== undefined && isAlive(task.childSessionId)) continue
      if (task.status === TASK_STATUS.running || task.status === TASK_STATUS.pending) {
        task.status = TASK_STATUS.interrupted
        task.diagnostic = '宿主重启后未找到存活的子会话'
      }
      task.endedAt = task.endedAt ?? now()
      task.updatedAt = now()
      task.revision = this.revision + 1
      changed += 1
    }
    if (changed > 0) this.touch()
    return changed
  }

  /** 当前台账的轻量摘要（用于变化检测与 fish_crew 默认视图）。 */
  summary() {
    const tasks = [...this.tasks.values()]
    const counts = {}
    for (const task of tasks) counts[task.status] = (counts[task.status] ?? 0) + 1
    return {
      root_session_id: this.rootSessionId,
      revision: this.revision,
      tasks: tasks.length,
      counts,
      ...(tasks.some(task => task.needs !== undefined) ? { blocking: tasks.filter(task => task.needs !== undefined).map(task => ({ task_id: task.taskId, needs: task.needs })) } : {}),
    }
  }
}
