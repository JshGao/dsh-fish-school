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
  fish_crew: resultObject('可见任务的快照或变化。', {
    revision, total: number('可见任务总数。'),
    timed_out: { type: 'boolean', description: '本次等待已超时。' },
    tasks: records('本次返回的任务。', {
      task_id: taskId, status: string('任务状态。'),
      active: { type: 'boolean', description: '仍持有资源。' },
      usage: resultObject('实际计量。', {
        elapsed_seconds: number('已用秒数。'), wall_minutes_limit: number('墙钟上限，单位分钟。'),
        tool_calls_remaining: number('可用工作调用次数。'), images_remaining: number('可用读图次数。'),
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
      description: '所需操作。read 读文件，write 写文件，exec 执行命令，web 查网页，probe 只读环境探测，report 仅回报。契约 3 必填。',
    },
    requirement_refs: strings('需求编号。可用 ID@版本 固定依据。'),
    limits: object('本任务及其后代共用的额度。', {
      tool_calls: number('工作工具最多调用次数。'), images: number('最多读图次数。'), wall_minutes: number('从开工起可用的分钟数。'),
    }),
    delegation: object('允许模块负责人继续拆分时填写。', {
      max_children: { ...number('最多登记的子任务数。'), required: true },
      allowed_presets: { ...strings('子任务可用的预设标识。'), required: true },
      levels: number('可向下委派的层数，默认一层。每次转授权须递减。'),
    }),
    depends_on: strings('必须先结束的上游任务编号。契约 3 要求上游已交完成回执。'),
    read_scope: strings('需要在本任务结束前保持稳定的输入路径。多个读者可以共享。'),
    write_scope: strings('允许写的文件或目录前缀，相对本任务工作目录。空数组表示只读。'),
    exclusive_resources: strings('任务期间独占的非文件资源名，例如服务端口。'),
    context: string('影响本任务的上游决定。'),
    inputs: strings('输入材料及其用途。'),
    boundaries: strings('必须遵守的边界。'),
    acceptance: strings('可以逐项判断的验收条件。'),
    deliverable: string('交付格式或回执所需结论。要求写文件时同时填写写入范围。'),
    budget: string('旧版文本预算，或数字额度之外的停止条件。'),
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

function renderDeployment(_args, result) {
  const lines = [`修订号 ${result.revision}`]
  for (const item of result.deployed) {
    if (item.error) lines.push(`未派出 ${item.preset ?? ''}　${item.error}`)
    else {
      const status = item.status === 'duplicate' ? `已登记（${item.task_status}）` : '已派出'
      lines.push(`${status} ${item.task_id}　${item.name ?? ''}（${item.preset}）`)
    }
  }
  return [{ type: 'text', text: [...lines, ...result.warnings].join('\n') }]
}

function renderCrew(_args, result) {
  const timedOut = result.timed_out ? '（等待超时）' : ''
  const lines = [`修订号 ${result.revision}，可见 ${result.total} 项，本次返回 ${result.tasks.length} 项${timedOut}`]
  for (const task of result.tasks) {
    const usage = task.usage
    lines.push(`${task.task_id} ${task.name ?? task.preset} [${task.status}]`,
      `  耗时 ${usage.elapsed_seconds} 秒 / ${usage.wall_minutes_limit ?? '不限'} 分钟，`
      + `工作调用 ${usage.tool_calls}/${usage.tool_calls_limit ?? '不限'}，读图 ${usage.images}/${usage.images_limit ?? '不限'}`)
    if (task.active) lines.push(`  最近活动 ${task.last_activity_at}${usage.deadline_at ? '，截止 ' + usage.deadline_at : ''}`)
    if (usage.tool_calls_remaining !== undefined || usage.images_remaining !== undefined) {
      lines.push(`  扣除已用及已划拨额度后，还可调用 ${usage.tool_calls_remaining ?? '不限'} 次、读图 ${usage.images_remaining ?? '不限'} 次。`)
    }
    if (task.checkpoint) lines.push(`  阶段证据　${task.checkpoint.summary}　${task.checkpoint.ref ?? ''}`)
    if (usage.input_handoff_suggested) lines.push('  单步输入达到交接阈值。')
    if (task.receipt) {
      const origin = task.receipt.source === 'derived' ? '推断' : '回执'
      lines.push(`  ${origin}　${task.receipt.summary}　${task.receipt.ref ?? ''}`)
    }
    if (task.needs) lines.push(`  所需支持　${task.needs}`)
    if (task.handoff_requested) lines.push('  已请求交接。')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

export function registerCoordination(ctx, register, { commander = false, when } = {}) {
  const options = when ? { when } : undefined
  const add = definition => register(definition, options)
  const parameters = taskParameters()
  if (commander) parameters.report_contract = { type: 'boolean', description: '是否在任务书中附加回报约定，默认开启。' }
  add({
    name: 'fish_deploy',
    description: commander
      ? '派发任务。启动前核对实际工具、依赖、路径与额度。相同重试键返回已登记任务。'
      : '在当前任务的授权内派发细节任务，预留集成和验证额度。',
    parameters,
    output: { schema: fishOutputs.fish_deploy, render: renderDeployment },
    execute: (args, exec) => ctx.fishSchool.deploy(exec.agent, args.fish, exec.signal, { reportContract: args.report_contract }),
  })
  add({
    name: 'fish_crew',
    description: '查看可见任务的进度、实际耗时、额度与短回执。首次取快照，后续自动续读变化行，指定关注项可取其当前状态。',
    parameters: {
      snapshot: { type: 'boolean', description: '立即重读完整可见台账，忽略游标与等待。' },
      since_revision: number('上次返回的修订号，默认沿用本会话上次读取的位置。'),
      focus: strings('额外查看的任务编号。仅在可见范围内生效。'),
      wait: { type: 'boolean', description: '等待下一次变化，超时仅表示这次等待结束。' },
      timeout_ms: number('本次等待的毫秒上限。'),
    },
    output: { schema: fishOutputs.fish_crew, render: renderCrew },
    isConcurrencySafe: () => true,
    execute: (args, exec) => ctx.fishSchool.readCrew(exec.agent, args, exec.signal),
  })
  add({
    name: 'fish_guide',
    description: '给运行中的直属任务发送具体纠偏意见，或请求它保存证据并提交阶段回执。',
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
}
