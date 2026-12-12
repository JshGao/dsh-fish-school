import { ACTION_TOOLS, registerFishTool } from './tool-scope.js'

const string = description => ({ type: 'string', description })
const number = description => ({ type: 'integer', description })
const strings = description => ({ type: 'array', items: { type: 'string' }, description })
const object = (description, properties) => ({ type: 'object', additionalProperties: false, description, properties })

const resultObject = (description, properties) => ({ type: 'object', additionalProperties: true, description, properties })
const records = (description, properties) => ({ type: 'array', description, items: resultObject(description, properties) })
const revision = { ...number('台账修订号。'), required: true }
const taskId = { ...string('任务编号。'), required: true }
const receipt = resultObject('回执中的结论和证据。', {
  outcome: string('完成、部分完成或阻塞。'), summary: string('已取得的结果。'),
  evidence_refs: strings('证据引用。'), ref: string('完整回执路径。'),
})
const preset = { ...string('预设标识。'), required: true }
export const fishOutputs = {
  fish_catalog: resultObject('可选角色和能力。', {
    presets: records('预设列表。', { preset, name: string('角色名称。'), actions: strings('实际可执行操作。') }),
    capabilities: records('可组合能力。', { id: string('能力标识。'), summary: string('用途。') }),
    skills: records('可用技能。', { name: string('技能名。'), description: string('用途。') }),
    hostMaxDepth: number('宿主委派深度上限。'),
  }),
  fish_preset_get: resultObject('预设详情。', { preset, actions: strings('实际操作。'), persona: string('角色提示。'), activation: string('激活状态。') }),
  fish_preset_save: resultObject('创建或更新后的预设。', { preset, capabilities: strings('已配置能力。'), warnings: strings('需要关注的事项。') }),
  fish_preset_delete: resultObject('删除结果。', { deleted: string('已删除的预设标识。') }),
  fish_plan: resultObject('保存的需求版本。', {
    revision,
    requirements: records('需求条目。', { id: string('需求编号。'), version: number('版本号。'), text: string('需求正文。') }),
  }),
  fish_report: resultObject('回执确认。', {
    task_id: taskId, revision, outcome: string('任务当前状态。'),
    stage: string('阶段或最终回执。'), receipt_ref: string('完整回执路径。'),
  }),
  fish_deploy: resultObject('逐项派工结果。', {
    revision, warnings: strings('派工提醒。'),
    deployed: records('每项的启动结果。', {
      task_id: string('已登记的任务编号。'),
      status: string('started 已派出，duplicate 已登记。'),
      task_status: string('已有任务的当前状态。'),
      error: string('未派出的原因。'),
    }),
  }),
  fish_accept: resultObject('验收结论写入结果。', {
    task_id: taskId, verdict: string('验收结论。'), revision,
    candidate: resultObject('审查绑定的候选版本。', { sha256: string('构建哈希。') }),
  }),
  fish_amend: resultObject('任务书补充结果。', { task_id: taskId, status: string('任务状态。'), revision, reopened: { type: 'boolean', description: '是否重新打开了任务。' }, notice: string('未重新打开时的说明。') }),
  fish_close: resultObject('任务关闭结果。', { task_id: taskId, status: string('任务状态。'), revision }),
  fish_findings: resultObject('审查发现写入结果。', { task_id: taskId, revision }),
  fish_crew: resultObject('可见任务的快照或变化。', {
    revision, total: number('可见任务总数。'),
    timed_out: { type: 'boolean', description: '本次等待已超时。' },
    wake_reason: string('本次醒来的原因：initial（首次快照，未发生事件）、milestone、settled、decision、timeout、coalesced 或 snapshot。'),
    waited_ms: number('本次实际等待的毫秒数。'),
    quiet: { type: 'boolean', description: '本次等待未发现需要主控处理的事件。' },
    matched: number('本次命中的事件任务数。'),
    next_since_revision: number('下一次读取可用的修订号。'),
    delivery: resultObject('交付门禁检查结果。', { ready: { type: 'boolean', description: '是否可以交付。' }, blockers: strings('阻塞项。') }),
    timeout_clamped: { type: 'boolean', description: '请求的等待时长被上限截断。' },
    tasks: records('本次返回的任务。', {
      task_id: taskId, status: string('任务状态。'),
      active: { type: 'boolean', description: '仍持有资源。' },
      usage: resultObject('实际计量。', {
        elapsed_seconds: number('已用秒数。'), wall_minutes_limit: number('墙钟上限，单位分钟。'),
      }),
      receipt, checkpoint: receipt, needs: string('所需支持。'),
    }),
  }),
}

function taskParameters() {
  const fields = {
    preset: { ...string('执行任务的预设标识。'), required: true },
    objective: { ...string('可以独立验收的结果。'), required: true },
    contract_version: number('新任务填 3。旧契约 1、2 仍可使用。'),
    request_key: string('同一父任务下的重试键。契约 3 必填。'),
    required_actions: {
      type: 'array', items: { type: 'string', enum: Object.keys(ACTION_TOOLS) },
      description: '所需操作：读取（read）、写入（write）、执行命令（exec）、联网（web）、环境探测（probe）、回报（report）。契约 3 必填。',
    },
    requirement_refs: strings('需求编号。可用 ID@版本 固定依据。'),
    limits: object('本任务的墙钟上限。', { wall_minutes: number('从开工起可用的分钟数；工具调用与读图不再设任务额度。') }),
    delegation: object('允许模块负责人继续拆分时填写。', {
      max_children: { ...number('最多登记的子任务数。'), required: true },
      allowed_presets: { ...strings('子任务可用的预设标识。'), required: true },
      levels: number('可向下委派的层数，默认一层。每次转授权须递减。'),
    }),
    depends_on: strings('必须先结束的上游任务编号。契约 3 要求上游已交完成回执。'),
    read_scope: strings('需要在本任务结束前保持稳定的输入路径。默认按快照读，不阻塞写者；需要排他时把 read_scope_mode 设为 lock。'),
    read_scope_mode: { type: 'string', enum: ['snapshot', 'lock'], description: '稳定输入的读取方式：快照（snapshot）允许写者并行，写后提示重读；排他（lock）会阻止写者。默认快照。' },
    executor: { type: 'string', enum: ['auto', 'native', 'ptc'], description: '执行器：auto 按任务复杂度自动选择；native 逐轮调用工具；ptc 用 run_code 程序合并工具调用。复杂且需要执行命令的任务会自动偏向 PTC。' },
    write_scope: strings('允许写的文件或目录前缀，相对本任务工作目录。空数组表示只读。'),
    append_scope: strings('追加写入的文件或目录前缀：只允许新建，不覆盖他人产物；适合截图、日志、构建输出等共享目录。'),
    exclusive_resources: strings('任务期间独占的非文件资源名，例如服务端口。'),
    invariants: strings('不可退化约束：已验收、本次修改绝不能破坏的项；优先级高于 targets。'),
    targets: strings('优化目标：可在不破坏 invariants 的前提下追求的可测指标。'),
    baseline: string('基线：候选版本、截图路径或构建哈希，供修改前后对比。'),
    verification: string('验证命令或脚本，说明如何复跑验收。'),
    context: string('影响本任务的上游决定。'),
    inputs: strings('输入材料及其用途。'),
    boundaries: strings('必须遵守的边界。'),
    acceptance: strings('可以逐项判断的验收条件。'),
    deliverable: string('交付格式或回执所需结论。要求写文件时同时填写写入范围。'),
    budget: string('额外的停止条件（自由文本；不再作为工具调用/读图额度）。'),
    extra: string('额外的必要说明。'), name: string('可选的子代理名，小写字母开头。'),
    cwd: string('工作目录，省略时继承。'), model: string('可选模型路由，格式为 provider/model。'),
  }
  return {
    fish: {
      type: 'array', required: true, description: '本批要派的任务书。逐项返回已启动、重复请求或拒绝原因。',
      items: object('一项可验收的委派任务。', fields),
    },
  }
}

function cleanUndefined(value) {
  if (Array.isArray(value)) return value.map(cleanUndefined)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, cleanUndefined(item)]))
  }
  return value
}

const toolTitles = {
  fish_catalog: '查询鱼群目录', fish_preset_get: '查看角色定义', fish_preset_save: '保存角色预设',
  fish_preset_delete: '删除角色预设', fish_plan: '登记需求版本', fish_deploy: '派发任务',
  fish_crew: '查看任务进度', fish_guide: '指导直属任务', fish_report: '提交工作回执', fish_probe: '探测工作环境',
}

export async function fishToolRegistrar(ctx) {
  // 通过宿主的模块解析器取得同一份 DSH SDK，支持 profile 中链接安装的本地插件。
  const [{ defineTool }, { scopeOf }] = await Promise.all([
    ctx.loader.import('@deepseek-ai/dsh-tools'), ctx.loader.import('@deepseek-ai/dsh-scope'),
  ])
  const scope = scopeOf(ctx)
  if (!scope) throw new Error('鱼群工具只能挂载在预设作用域内')
  return (definition, options) => {
    const { execute } = definition
    const tool = defineTool({
      ...definition,
      presentCall: () => ({ card: 'generic', title: toolTitles[definition.name] }),
      async execute(args, exec) { return cleanUndefined(await execute(args, exec)) },
    })
    return registerFishTool(ctx, tool, options, scope)
  }
}

const STATUS_LABELS = {
  pending: '待启动', running: '运行中', done: '完成', partial: '部分完成', blocked: '阻塞',
  unreported: '未回执', interrupted: '中断', failed: '失败', closed: '已关闭',
}
const VERDICT_LABELS = {
  pending: '待验收', verifying: '审查中', pass: '通过', partial: '部分通过', fail: '不通过', waived: '豁免',
}
const WAKE_LABELS = {
  initial: '首次快照', milestone: '里程碑事件', settled: '全部落定', decision: '需要决策',
  timeout: '等待超时', coalesced: '去抖合并', snapshot: '快照', any: '任意变化',
}

function renderDeployment(_args, result) {
  const lines = [`修订号 ${result.revision}`]
  for (const item of result.deployed) {
    const mode = item.executor === 'ptc' ? ' · PTC' : item.executor === 'native' ? ' · Native' : ''
    if (item.error) {
      lines.push(`未派出 ${item.preset ?? ''}　${item.error}`)
      if (item.conflict?.owner) lines.push(`  占用者：${item.conflict.owner}；冲突路径：${item.conflict.path ?? '未知'}`)
    } else if (item.status === 'ready') {
      lines.push(`预检通过 ${item.name ?? ''}（${item.preset}${mode}），未启动。`)
    } else {
      const status = item.status === 'duplicate' ? `已登记（${item.task_status}）` : '已派出'
      lines.push(`${status} ${item.task_id}　${item.name ?? ''}（${item.preset}${mode}）`)
    }
  }
  return [{ type: 'text', text: [...lines, ...result.warnings].join('\n') }]
}

function renderCrew(_args, result) {
  const timedOut = result.timed_out ? '（等待超时）' : ''
  const reason = result.wake_reason === undefined ? '' : `，唤醒：${WAKE_LABELS[result.wake_reason] ?? result.wake_reason}`
  const waited = result.waited_ms === undefined ? '' : `，等待 ${Math.round(result.waited_ms / 1000)} 秒`
  const lines = [`修订号 ${result.revision}，可见 ${result.total} 项，本次返回 ${result.tasks.length} 项${timedOut}${reason}${waited}`]
  if (result.timeout_clamped === true) lines.push(`等待时长已按插件上限截断（请求 ${result.timeout_ms_requested}ms，实际 ${result.timeout_ms_effective}ms）。`)
  if (result.quiet === true) lines.push('本次没有需要主控处理的新事件。')
  if (result.delivery !== undefined) {
    lines.push(result.delivery.ready ? '交付门禁：通过，可以交付。' : `交付门禁：阻塞（${result.delivery.blockers.join('；')}）。`)
  }
  for (const task of result.tasks) {
    const usage = task.usage
    lines.push(`${task.task_id} ${task.name ?? task.preset} [${STATUS_LABELS[task.status] ?? task.status}]`,
      `  耗时 ${usage.elapsed_seconds} 秒 / ${usage.wall_minutes_limit ?? '不限'} 分钟，`
      + `工作调用 ${usage.tool_calls}，读图 ${usage.images}`)
    if (task.executor !== undefined) lines.push(`  执行器 ${task.executor === 'ptc' ? 'PTC（run_code）' : '原生'}`)
    if (task.active) lines.push(`  最近活动 ${task.last_activity_at}${usage.deadline_at ? '，截止 ' + usage.deadline_at : ''}`)
    if (task.checkpoint) lines.push(`  阶段证据　${task.checkpoint.summary}　${task.checkpoint.ref ?? ''}`)
    if (usage.input_handoff_suggested) lines.push('  单步输入达到交接阈值。')
    if (task.receipt) {
      const origin = task.receipt.source === 'derived' ? '推断' : '回执'
      lines.push(`  ${origin}　${task.receipt.summary}　${task.receipt.ref ?? ''}`)
    }
    if (task.candidate_state?.stale === true) lines.push(`  候选已变化（${task.candidate_state.changed.join('、')}），审查结论需复审。`)
    else if (task.candidate_state?.sha256 !== undefined) lines.push(`  候选 ${task.candidate_state.sha256.slice(0, 12)}（${task.candidate_state.built_at ?? '时间未知'}）。`)
    if (task.verdict && task.verdict !== 'pending') lines.push(`  验收 ${VERDICT_LABELS[task.verdict] ?? task.verdict}${task.verdict_note ? '：' + task.verdict_note : ''}`)
    if (task.needs) lines.push(`  所需支持　${task.needs}`)
    if (task.handoff_requested) lines.push('  已请求交接。')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

export function registerCoordination(ctx, register, { commander = false, when } = {}) {
  const options = when ? { when } : undefined
  const add = definition => register(definition, options)
  const parameters = taskParameters()
  parameters.dry_run = { type: 'boolean', description: '只做校验，不登记、不启动子代理；用于派工前预检冲突、能力与作用域。' }
  if (commander) parameters.report_contract = { type: 'boolean', description: '是否在任务书中附加回报约定，默认开启。' }
  add({
    name: 'fish_deploy',
    description: commander
      ? '派发任务。启动前核对实际工具、依赖、路径与额度。相同重试键返回已登记任务。'
      : '在当前任务的授权内派发细节任务，预留集成和验证额度。',
    parameters,
    output: { schema: fishOutputs.fish_deploy, render: renderDeployment },
    execute: (args, exec) => ctx.fishSchool.deploy(exec.agent, args.fish, exec.signal, { reportContract: args.report_contract, dryRun: args.dry_run === true }),
  })
  add({
    name: 'fish_crew',
    description: '查看可见任务的进度、实际耗时、额度与短回执。首次取快照，后续按 until 等待语义事件；focus 只关注指定任务；delivery_check 检查交付门禁。',
    parameters: {
      snapshot: { type: 'boolean', description: '立即重读完整可见台账，忽略游标与等待。' },
      since_revision: number('上次返回的修订号，默认沿用本会话上次读取的位置。'),
      focus: strings('只关注这些任务：等待只被它们的事件唤醒，返回也只含它们的当前状态。'),
      wait: { type: 'boolean', description: '等待语义事件；默认只在终态、needs、findings、verdict 或看门狗停滞提示时醒来。' },
      until: { type: 'string', enum: ['milestone', 'settled', 'decision', 'focus_settled', 'any'], description: '等待模式：里程碑（milestone）只等终态/决策事件；全部落定（settled）等所有任务终态（stalled 会提前唤醒）；决策（decision）只等需要主控行动的事件；关注落定（focus_settled）只等关注任务终态（stalled 会提前唤醒）；任意（any）是旧行为。默认里程碑。' },
      wake_on: strings('额外唤醒事件：完成（done）、部分完成（partial）、阻塞（blocked）、未回执（unreported）、失败（failed）、关闭（closed）、所需支持（needs）、停滞（stalled）、审查发现（findings）、验收结论（verdict）。'),
      coalesce_ms: number('去抖窗口：命中事件后再静默这么多毫秒才返回，把同时完成的任务合并。默认 2000，最大 30000。'),
      delivery_check: { type: 'boolean', description: '同时检查交付门禁：是否还有待验收任务、候选是否已变化、是否有验收不通过。' },
      timeout_ms: number('本次等待的毫秒上限；超过插件上限时会截断并在结果中回显。'),
    },
    output: { schema: fishOutputs.fish_crew, render: renderCrew },
    isConcurrencySafe: () => true,
    execute: (args, exec) => ctx.fishSchool.readCrew(exec.agent, args, exec.signal),
  })
  add({
    name: 'fish_guide',
    description: '给直属任务发送具体纠偏意见；任务已结束时自动续跑同一子会话（不新建任务）。交接（handoff）请求保存证据并提交阶段回执。',
    parameters: {
      task_id: { ...string('直属任务编号。'), required: true },
      mode: { ...string('guide 发送意见，handoff 请求收尾。'), enum: ['guide', 'handoff'], required: true },
      message: { ...string('具体差距、理由或需要交接的内容。'), required: true },
    },
    output: {
      schema: resultObject('通知确认。', { task_id: taskId, revision }),
      render: (_args, value) => [{ type: 'text', text: `已通知 ${value.task_id}，修订号 ${value.revision}。` }],
    },
    execute: (args, exec) => ctx.fishSchool.guide(exec.agent, args, exec.signal),
  })
  if (commander) {
    add({
      name: 'fish_accept',
      description: '写入任务验收结论：通过（pass）、部分通过（partial）、不通过（fail）、豁免（waived）；可绑定审查候选与证据。通过会拒绝已过期的候选。',
      parameters: {
        task_id: { ...string('任务编号。'), required: true },
        verdict: { ...string('验收结论：待验收（pending）、审查中（verifying）、通过（pass）、部分通过（partial）、不通过（fail）、豁免（waived）。'), enum: ['pending', 'verifying', 'pass', 'partial', 'fail', 'waived'], required: true },
        note: string('判定理由或豁免理由；豁免（waived）必填。'),
        evidence_refs: strings('证据引用（截图/命令输出/文件:行号），最多 8 条。'),
        candidate: resultObject('本次审查绑定的候选版本。', { sha256: string('构建哈希。'), entry: string('入口文件。'), built_at: string('构建时间。') }),
        allow_stale: { type: 'boolean', description: '候选已变化时仍允许通过；必须同时写明理由。' },
      },
      output: { schema: fishOutputs.fish_accept, render: (_args, value) => [{ type: 'text', text: `已记录 ${value.task_id} 的验收结论：${value.verdict}。` }] },
      execute: (args, exec) => ctx.fishSchool.accept(exec.agent, args, exec.signal),
    })
    add({
      name: 'fish_findings',
      description: '记录审查发现（需求编号、判定、证据、修法、严重度），供主控直接转成返工任务。',
      parameters: {
        task_id: { ...string('审查任务编号。'), required: true },
        findings: {
          type: 'array', required: true, description: '审查发现列表。',
          items: resultObject('一条发现。', {
            requirement_id: string('对应需求编号。'),
            verdict: { type: 'string', enum: ['pass', 'partial', 'fail', 'unverified'], description: '该需求判定：通过（pass）、部分通过（partial）、不通过（fail）、未验证（unverified）。' },
            evidence: string('证据（图/命令/文件:行号）。'),
            fix: string('可执行的修法。'),
            severity: { type: 'string', enum: ['blocking', 'major', 'minor'], description: '严重度：阻断（blocking）、重要（major）、次要（minor）。' },
          }),
        },
      },
      output: { schema: fishOutputs.fish_findings, render: (_args, value) => [{ type: 'text', text: `已记录 ${value.task_id} 的审查发现，修订号 ${value.revision}。` }] },
      execute: (args, exec) => ctx.fishSchool.findings(exec.agent, args, exec.signal),
    })
    add({
      name: 'fish_amend',
      description: '补充任务书：墙钟、写入/追加范围、验收条件。已结束任务补墙钟会默认重新打开，随后用 fish_guide 续跑；reopen:false 可只更新记录。',
      parameters: {
        task_id: { ...string('任务编号。'), required: true },
        limits: object('补充或覆盖墙钟。', { wall_minutes: number('墙钟分钟数。') }),
        write_scope: strings('新的独占写范围。'),
        append_scope: strings('新的追加写范围。'),
        read_scope: strings('新的稳定输入。'),
        read_scope_mode: { type: 'string', enum: ['snapshot', 'lock'], description: '稳定输入读取方式：快照（snapshot）或排他（lock）。' },
        acceptance: strings('补充验收条件。'),
        invariants: strings('补充不可退化约束。'),
        targets: strings('补充优化目标。'),
        baseline: string('更新基线。'),
        verification: string('更新验证命令。'),
        reopen: { type: 'boolean', description: '重新打开已结束任务（状态回到 running），之后可用 fish_guide 续跑。' },
      },
      output: { schema: fishOutputs.fish_amend, render: (_args, value) => [{ type: 'text', text: `已更新 ${value.task_id}（${value.status}），修订号 ${value.revision}。${value.notice ? ' ' + value.notice : ''}` }] },
      execute: (args, exec) => ctx.fishSchool.amend(exec.agent, args, exec.signal),
    })
    add({
      name: 'fish_close',
      description: '关闭被覆盖或不再需要的任务；保留历史，不再计入未完成，不改变其他任务。',
      parameters: {
        task_id: { ...string('任务编号。'), required: true },
        reason: { ...string('关闭理由。'), required: true },
      },
      output: { schema: fishOutputs.fish_close, render: (_args, value) => [{ type: 'text', text: `已关闭 ${value.task_id}。` }] },
      execute: (args, exec) => ctx.fishSchool.close(exec.agent, args, exec.signal),
    })
  }
}
