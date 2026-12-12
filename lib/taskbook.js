/**
 * 鱼群战术：把结构化任务书编译为子代理的 user 消息。
 *
 * 结构化任务书是「鱼群战术」的核心制度：主控不写自由文本，而是填写字段，
 * 由本模块渲染成统一格式，避免含糊指令导致的跑偏、重复劳动与验证不足。
 *
 * v2 契约（报告第 3 节）新增：
 * - requirement_refs：引用版本化需求表，服务把被引用条目正文注入任务书；
 * - limits：只保留墙钟上限；工具调用与读图只做观测，不再作为任务额度；
 * - delegation：模块负责人的受管二级派工授权（可选）；
 * - 结构化回执：任务书要求子代理调用 `fish_report` 提交短回执。
 * v1 字段与旧的文本回报模板保持兼容。
 */

/** 需求种类的中文说明。 */
const REQUIREMENT_KIND_LABEL = {
  explicit: '用户明确要求',
  example: '用户举例',
  internal: '内部质量目标',
}

/**
 * @typedef {object} FishTask
 * @property {string} objective  目标（可验收）。
 * @property {string} [context]  上游上下文/为什么做。
 * @property {string[]} [inputs] 输入：文件、目录、资料。
 * @property {string[]} [boundaries] 边界：原文照录的范围约束。
 * @property {string[]} [writeScope] 允许写入的范围（只读任务应为空）。
 * @property {string[]} [acceptance] 验收标准。
 * @property {string} [deliverable] 交付物与落盘位置。
 * @property {string} [budget] 预算与停止条件（自由文本，v1）。
 * @property {object} [limits] 墙钟上限：{ wall_minutes }。
 * @property {string[]} [requirementRefs] 需求引用（v2）：["INT-VIEW@1"]。
 * @property {ReadonlyArray<object>} [requirements] 已解析的需求条目（由服务注入）。
 * @property {object} [delegation] 受管二级派工授权（v2）：{ max_children, allowed_presets }。
 * @property {string[]} [dependsOn] 依赖的已登记任务 ID（v2）：这些任务完成后才应开始。
 * @property {string[]} [exclusiveResources] 独占资源名（v2）：同一资源不能并行占用（浏览器 profile、端口、输出目录等）。
 * @property {number} [contractVersion] 契约版本（2 为 v2，缺省 1）。
 * @property {string} [requestKey] 派工去重键（v2）。
 * @property {string} [extra] 其他补充说明。
 */

// 新契约只展开本任务实际使用的字段，保留 v1/v2 的既有文本格式。
function renderBrief(task, { preset, cwd, deadlineAt, requirements, reportContract, structuredReport }) {
  const lines = [`# ${preset ?? '工人'}的任务`, task.objective.trim()]
  const add = (title, items) => {
    if (items?.length) lines.push('', `## ${title}`, ...items.map(item => `- ${item}`))
  }
  if (cwd) lines.push(`工作目录为 \`${cwd}\`。`)
  if (task.requiredActions?.length) lines.push('所需操作　' + task.requiredActions.join('、'))
  if (task.executor !== undefined) lines.push('执行器　' + (task.executor === 'ptc' ? 'PTC（用 run_code 合并工具调用）' : task.executor === 'native' ? '原生（逐轮调用工具）' : '自动选择'))
  if (task.context) lines.push(task.context)
  for (const r of requirements ?? task.requirements ?? []) {
    const details = [r.user_action, r.criterion, r.evidence].filter(Boolean)
    lines.push(`[${r.id}@${r.version} · ${REQUIREMENT_KIND_LABEL[r.kind] ?? r.kind}] ${r.text}`, ...details.map(item => '  ' + item))
  }
  add('输入与用途', task.inputs)
  add('范围约定', task.boundaries)
  if (task.readScope?.length) lines.push(`稳定输入　${task.readScope.join('、')}${(task.readScopeMode ?? 'snapshot') === 'snapshot' ? '（快照读，不阻塞写者）' : '（锁读，写者需等待）'}`)
  lines.push(task.writeScope?.length ? `允许写入　${task.writeScope.join('、')}` : '本任务只读，通过回执交付结论。')
  if (task.appendScope?.length) lines.push(`追加写入　${task.appendScope.join('、')}（只允许新建，不覆盖他人产物）`)
  if (task.dependsOn?.length) lines.push(`上游任务　${task.dependsOn.join('、')}`)
  if (task.exclusiveResources?.length) lines.push(`独占资源　${task.exclusiveResources.join('、')}`)
  add('不可退化约束（优先级最高）', task.invariants)
  add('优化目标（可在不破坏约束的前提下追求）', task.targets)
  add('验收条件', task.acceptance)
  if (task.baseline) lines.push(`基线　${task.baseline}`)
  if (task.verification) lines.push(`验证命令　${task.verification}`)
  if (task.deliverable) lines.push(`交付　${task.deliverable}`)
  const limits = task.limits ?? {}
  const wall = [
    limits.wall_minutes !== undefined && `墙钟 ${limits.wall_minutes} 分钟`,
    deadlineAt && `预计最迟 ${deadlineAt}`, task.budget,
  ].filter(Boolean)
  if (wall.length) lines.push(`墙钟　${wall.join('，')}`)
  if (task.delegation) {
    const { max_children, allowed_presets, levels = 1 } = task.delegation
    lines.push(`可选委派　最多 ${max_children} 项，向下 ${levels} 层，可用 ${allowed_presets.join('、')}。独立部分可继续拆分，给自己留足集成与验收额度。`)
  }
  if (task.extra) lines.push(task.extra)
  if (reportContract) lines.push(structuredReport
    ? '用 fish_report 提交结论、证据引用和缺口。阶段证据用 checkpoint，最终回执用 final。'
    : '最终文本写明 status（done、partial 或 blocked）、交付物、证据和缺口。')
  return lines.join('\n')
}

/**
 * 渲染任务书。
 * @param {FishTask} task 结构化任务。
 * @param {object} [options]
 * @param {string} [options.label] 任务标题（默认取 objective 第一行）。
 * @param {string} [options.preset] 子代理 preset id（用于提示）。
 * @param {string} [options.cwd] 解析后的工作目录。
 * @param {boolean} [options.reportContract] 是否附加回报契约（默认 true）。
 * @param {boolean} [options.structuredReport] 用结构化回执（fish_report）替代文本模板。
 * @param {readonly object[]} [options.requirements] 已解析的需求条目。
 * @returns {string}
 */
export function renderTaskBook(task, {
  label,
  preset,
  cwd,
  deadlineAt,
  reportContract = true,
  structuredReport = true,
  requirements,
} = {}) {
  if (task.contractVersion === 3) return renderBrief(task, { preset, cwd, deadlineAt, requirements, reportContract, structuredReport })
  const sections = []
  const title = normalizeInline(label ?? firstSentence(task.objective))
  sections.push(`# 任务书：${title}`)
  sections.push('')
  sections.push('> 你是「鱼群战术」中的一条鱼，由主控派发。你看不到主控与用户的对话，')
  sections.push('> 本任务书是你完成任务所需的全部信息；缺少信息时请在回执中说明，不要猜测。')
  sections.push('')
  sections.push('## 1. 目标')
  sections.push(task.objective.trim())

  const resolvedRequirements = requirements ?? task.requirements
  if (resolvedRequirements !== undefined && resolvedRequirements.length > 0) {
    sections.push('')
    sections.push('## 2. 需求依据（与审查者使用同一版本）')
    for (const requirement of resolvedRequirements) {
      const kind = REQUIREMENT_KIND_LABEL[requirement.kind] ?? String(requirement.kind ?? '')
      sections.push(`- [${requirement.id}@${requirement.version}]（${kind}）${requirement.text}`)
      if (requirement.user_action !== undefined) sections.push(`  - 用户动作：${requirement.user_action}`)
      if (requirement.criterion !== undefined) sections.push(`  - 判定口径：${requirement.criterion}`)
      if (requirement.evidence !== undefined) sections.push(`  - 证据类型：${requirement.evidence}`)
    }
  }

  if (task.context !== undefined && task.context.trim() !== '') {
    sections.push('')
    sections.push('## 3. 上游上下文（为什么做这一步）')
    sections.push(task.context.trim())
  }
  if (task.inputs !== undefined && task.inputs.length > 0) {
    sections.push('')
    sections.push('## 4. 输入')
    for (const input of task.inputs) sections.push(`- ${input.trim()}`)
  }
  if (task.readScope?.length) sections.push('稳定输入（读取期间受保护）：' + task.readScope.join('、'))
  if (task.requiredActions?.length) sections.push('本任务声明的操作：' + task.requiredActions.join('、'))
  if (task.executor !== undefined) sections.push('执行器：' + (task.executor === 'ptc' ? 'PTC（用 run_code 合并工具调用）' : task.executor === 'native' ? '原生（逐轮调用工具）' : '自动选择'))
  if (cwd !== undefined) {
    sections.push('')
    sections.push('## 工作目录')
    sections.push(`所有相对路径都相对于 \`${cwd}\` 解析。`)
  }
  sections.push('')
  sections.push('## 5. 范围边界（原文照录，逐条遵守）')
  if (task.boundaries !== undefined && task.boundaries.length > 0) {
    for (const boundary of task.boundaries) sections.push(`- ${boundary.trim()}`)
  }
  if (task.writeScope !== undefined && task.writeScope.length > 0) {
    sections.push(`- 允许写入：${task.writeScope.map(scope => `\`${scope.trim()}\``).join('、')}`)
    sections.push('- 其余路径只读；需要越界写入时**立即停止并报 blocked**，不要自行决定。')
  } else {
    sections.push('- 只读任务：不得创建、修改或删除任何文件；需要改动时在回执中说明，由主控另派施工鱼。')
  }
  if (task.invariants !== undefined && task.invariants.length > 0) {
    sections.push('')
    sections.push('## 不可退化约束（优先级最高，任何修改都不得破坏）')
    for (const item of task.invariants) sections.push(`- [ ] ${item.trim()}`)
  }
  if (task.targets !== undefined && task.targets.length > 0) {
    sections.push('')
    sections.push('## 优化目标（可在不破坏约束的前提下追求）')
    for (const item of task.targets) sections.push(`- [ ] ${item.trim()}`)
  }
  if (task.acceptance !== undefined && task.acceptance.length > 0) {
    sections.push('')
    sections.push('## 6. 验收标准（完成前逐条自检）')
    for (const criterion of task.acceptance) sections.push(`- [ ] ${criterion.trim()}`)
  }
  if (task.baseline !== undefined && task.baseline !== '') sections.push(`\n基线：${task.baseline}`)
  if (task.verification !== undefined && task.verification !== '') sections.push(`\n验证命令：${task.verification}`)
  if (task.deliverable !== undefined && task.deliverable.trim() !== '') {
    sections.push('')
    sections.push('## 7. 交付物')
    sections.push(task.deliverable.trim())
    sections.push('')
    sections.push(task.writeScope?.length ? '回执列出产物路径和验证结果。' : '在回执中直接给出结论，并引用已有证据。')
  }

  const limits = task.limits
  if (limits?.wall_minutes !== undefined || (task.budget !== undefined && task.budget.trim() !== '')) {
    sections.push('')
    sections.push('## 8. 墙钟与停止条件')
    if (limits?.wall_minutes !== undefined) {
      sections.push(`- 墙钟上限：${limits.wall_minutes} 分钟。以台账时间为准，到期后提交 \`partial\` 回执说明剩余工作。`)
    }
    if (task.budget !== undefined && task.budget.trim() !== '') {
      sections.push(`- 附加约束：${task.budget.trim()}`)
    }
  }

  const delegation = task.delegation
  if (delegation !== undefined && (delegation.max_children > 0 || (delegation.allowed_presets ?? []).length > 0)) {
    sections.push('')
    sections.push('## 9. 委派授权（模块负责人）')
    sections.push(`- 你可以在本任务授权范围内再派最多 ${delegation.max_children ?? 0} 条细节鱼。`)
    if ((delegation.allowed_presets ?? []).length > 0) {
      sections.push(`- 只能使用这些模板：${delegation.allowed_presets.map(presetId => `\`${presetId}\``).join('、')}。`)
    }
    sections.push(`- 剩余可委派层数：${delegation.levels ?? 1}。转授权时减少一层并沿用或缩小模板清单。`)
    sections.push('- 你是模块集成者：细节鱼的产物必须由你集成、按同一版本实测后才能报告模块完成。')
    sections.push('- 派发前确认：可验证的质量或并行收益、细节鱼的最小输入、独立产物与集成责任、整体收益判定。')
  }

  if (task.exclusiveResources !== undefined && task.exclusiveResources.length > 0) {
    sections.push('')
    sections.push('## 独占资源')
    sections.push(`本任务独占：${task.exclusiveResources.map(resource => `\`${resource}\``).join('、')}。任务结束前不要与他人共享这些资源。`)
  }
  if (task.extra !== undefined && task.extra.trim() !== '') {
    sections.push('')
    sections.push('## 10. 补充说明')
    sections.push(task.extra.trim())
  }

  if (reportContract) {
    sections.push('')
    if (structuredReport) {
      sections.push('## 回执（必须调用 `fish_report` 提交）')
      sections.push('任务结束时调用 `fish_report({ outcome, summary, evidence_refs, needs? })`：')
      sections.push('- `outcome`：`done` | `partial` | `blocked`。')
      sections.push('- `summary`：不超过 200 字，只写决定下一步所需的信息。')
      sections.push('- `evidence_refs`：最多 3 个引用（文件路径、截图、命令输出文件）。')
      sections.push('- `needs`：blocked 或需要其他模块行动时写清；否则省略。')
      sections.push('')
      sections.push('需要保留阶段进展时加 stage: "checkpoint"，之后继续工作。最终回执提交后结束。')
    } else {
      sections.push('## 回报格式（必须严格遵守）')
      sections.push('1. `status`: `done` | `partial` | `blocked`')
      sections.push('2. 交付物路径（没有则写“无”）')
      sections.push('3. 不超过 200 字的摘要')
      sections.push('4. 证据清单：实际运行过的命令及结果要点、引用的 `文件:行号`、来源 URL')
      sections.push('5. 未决问题、不确定项与建议（没有也要明确写“无”）')
      sections.push('')
      sections.push('不要在回复中粘贴大段代码、日志或文档；把它们写进交付物文件。')
    }
  }
  if (preset !== undefined) {
    sections.push('')
    sections.push('---')
    sections.push(`（派发使用 preset：\`${preset}\`）`)
  }
  return sections.join('\n')
}

/** 取第一句用于标题。 */
function firstSentence(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const match = flat.match(/^.{1,80}?[。！？.!?](\s|$)/)
  return match === null ? flat.slice(0, 80) : match[0].trim()
}

/** 单行化。 */
function normalizeInline(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 从部署参数构造结构化任务。
 * @param {object} raw 模型提供的鱼参数。
 * @returns {FishTask}
 */
export function taskFromInput(raw) {
  const list = (value) => {
    if (value === undefined) return undefined
    if (Array.isArray(value)) return value.map(item => String(item)).filter(item => item.trim() !== '')
    const single = String(value).trim()
    return single === '' ? undefined : [single]
  }
  const limits = raw.limits === undefined || raw.limits === null ? undefined : {
    ...(raw.limits.wall_minutes === undefined ? {} : { wall_minutes: Number(raw.limits.wall_minutes) }),
  }
  const delegation = raw.delegation === undefined || raw.delegation === null ? undefined : {
    ...(raw.delegation.levels === undefined ? {} : { levels: Number(raw.delegation.levels) }),
    ...(raw.delegation.max_children === undefined ? {} : { max_children: Number(raw.delegation.max_children) }),
    ...(list(raw.delegation.allowed_presets) === undefined ? {} : { allowed_presets: list(raw.delegation.allowed_presets) }),
  }
  return {
    objective: String(raw.objective ?? raw.task ?? '').trim(),
    ...(raw.contract_version === undefined ? {} : { contractVersion: Number(raw.contract_version) }),
    ...(raw.request_key === undefined ? {} : { requestKey: String(raw.request_key) }),
    ...(list(raw.required_actions) === undefined ? {} : { requiredActions: list(raw.required_actions) }),
    ...(list(raw.read_scope) === undefined ? {} : { readScope: list(raw.read_scope) }),
    ...(list(raw.append_scope) === undefined ? {} : { appendScope: list(raw.append_scope) }),
    ...(raw.read_scope_mode === undefined ? {} : { readScopeMode: String(raw.read_scope_mode) }),
    ...(raw.executor === undefined ? {} : { executor: String(raw.executor) }),
    ...(list(raw.requirement_refs) === undefined ? {} : { requirementRefs: list(raw.requirement_refs) }),
    ...(list(raw.invariants) === undefined ? {} : { invariants: list(raw.invariants) }),
    ...(list(raw.targets) === undefined ? {} : { targets: list(raw.targets) }),
    ...(raw.baseline === undefined ? {} : { baseline: String(raw.baseline) }),
    ...(raw.verification === undefined ? {} : { verification: String(raw.verification) }),
    ...(limits === undefined ? {} : { limits }),
    ...(delegation === undefined ? {} : { delegation }),
    ...(list(raw.depends_on) === undefined ? {} : { dependsOn: list(raw.depends_on) }),
    ...(list(raw.exclusive_resources) === undefined ? {} : { exclusiveResources: list(raw.exclusive_resources) }),
    ...(raw.context === undefined ? {} : { context: String(raw.context) }),
    ...(list(raw.inputs) === undefined ? {} : { inputs: list(raw.inputs) }),
    ...(list(raw.boundaries) === undefined ? {} : { boundaries: list(raw.boundaries) }),
    ...(list(raw.write_scope ?? raw.writeScope) === undefined ? {} : { writeScope: list(raw.write_scope ?? raw.writeScope) }),
    ...(list(raw.acceptance) === undefined ? {} : { acceptance: list(raw.acceptance) }),
    ...(raw.deliverable === undefined ? {} : { deliverable: String(raw.deliverable) }),
    ...(raw.budget === undefined ? {} : { budget: String(raw.budget) }),
    ...(raw.extra === undefined ? {} : { extra: String(raw.extra) }),
  }
}
