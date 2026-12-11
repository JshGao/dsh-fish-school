/**
 * 鱼群战术：受管子代理（鱼）的工具入口。
 *
 * 只注册在子代理 preset 内，提供：
 * - `fish_report`：向直属父代理提交短回执（结构化、有长度上限）；
 * - `fish_crew`：查看自己与后代的任务状态（模块负责人用）。
 *
 * 主控的工具入口在 `@local/dsh-fish-school/tools`；两者不要整包互挂，
 * 否则工人会拿到 preset 管理与全树调度能力。
 */

export const name = 'fish-worker-tools'
export const inject = ['tools', 'fishSchool']

/** 渲染回执确认。 */
function renderReport(value) {
  return [{
    type: 'text',
    text: `回执已提交（task ${value.task_id}，outcome=${value.outcome}，台账修订号 ${value.revision}${value.truncated ? '；内容超出长度限制，已截断' : ''}）。`,
  }]
}

/** 渲染任务视图。 */
function renderCrew(value) {
  const lines = [`台账修订号 ${value.revision}；你的子树任务 ${value.tasks.length} 条`]
  if (value.counts !== undefined && Object.keys(value.counts).length > 0) {
    lines.push(`状态：${Object.entries(value.counts).map(([status, count]) => `${status}×${count}`).join(' ')}`)
  }
  for (const task of value.tasks) {
    lines.push(`- \`${task.name ?? task.task_id}\` [${task.status}] ${task.preset}（${task.task_id}）`)
    if (task.receipt !== undefined) {
      lines.push(`  回执（${task.receipt.outcome}）：${task.receipt.summary}`)
      if (task.receipt.ref !== undefined) lines.push(`  完整回执（可 read）：${task.receipt.ref}`)
    } else if (task.needs !== undefined) lines.push(`  需要：${task.needs}`)
  }
  if (value.timed_out === true) lines.push('（等待超时，可用同一 since_revision 续读）')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 注册受管子代理工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx 子代理 preset 的上下文。
 * @param {object} config 插件配置（当前无字段）。
 */
export function apply(ctx, config = {}) {
  void config
  const service = ctx.fishSchool

  // 预算与只读守卫：在任何工具 dispatch 之前拦截（同一调用 ID 只判定一次）。
  ctx.on('tools/pre-execute', async (exec, next) => {
    let verdict
    try {
      verdict = await service.guardToolCall(exec.agent, exec.name, exec.arguments, exec.callId)
    } catch {
      verdict = undefined
    }
    if (verdict !== undefined) return verdict
    return next()
  })

  const register = (definition) => {
    const execute = definition.execute
    ctx.effect(() => {
      const unregister = ctx.tools.register({
        ...definition,
        async execute(args, exec) {
          return cleanUndefined(await execute(args, exec))
        },
      })
      return () => { unregister() }
    })
  }

  // ───────────────────────── fish_report ─────────────────────────
  register({
    name: 'fish_report',
    format: 'json',
    description:
      '向直属父代理提交本次任务的短回执。任务结束时必须调用一次；回执是父代理决定下一步的唯一依据。'
      + ' 完整证据留在文件里，只引用路径；摘要不超过 200 字。',
    parameters: {
      outcome: {
        type: 'string',
        required: true,
        enum: ['done', 'partial', 'blocked'],
        description: 'done=按验收标准完成；partial=部分完成或到达预算上限；blocked=被阻塞或缺少必要信息。',
      },
      summary: {
        type: 'string',
        required: true,
        description: '不超过 200 字，只写决定下一步所需的信息；不要粘贴代码或日志。',
      },
      evidence_refs: {
        type: 'array',
        items: { type: 'string' },
        description: '最多 3 个证据引用（文件路径、截图路径、命令输出文件路径）。',
      },
      needs: {
        type: 'string',
        description: 'blocked 或需要其他模块/负责人行动时写清需要什么；否则省略。',
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderReport(value) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fish_report 需要一个调用它的 agent')
      return service.report(exec.agent, {
        outcome: args.outcome,
        summary: args.summary,
        evidence_refs: args.evidence_refs ?? [],
        ...(args.needs === undefined ? {} : { needs: args.needs }),
      })
    },
  })

  // ───────────────────────── fish_deploy ─────────────────────────
  register({
    name: 'fish_deploy',
    description:
      '受管二级派工：在任务书给出的 delegation 授权内派发细节鱼（最多 max_children 条，只能使用 allowed_presets）。'
      + ' 只有模块负责人的任务书带有该授权时才可用；细节鱼调用会被拒绝。派发后先做集成准备，再用 fish_crew 等待回执。',
    parameters: {
      fish: {
        type: 'array',
        required: true,
        description: '要派出的细节鱼（参数键名是 fish）。单次最多 3 条。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            preset: { type: 'string', required: true, description: '细节鱼模板（必须在 allowed_presets 内）。' },
            objective: { type: 'string', required: true, description: '目标：可验收，写清交付物与验收标准。' },
            contract_version: { type: 'integer', description: '契约版本：2 使用结构化回执；省略为 v1 兼容。' },
            request_key: { type: 'string', description: '去重键：同一父任务下相同 key 只派一次。' },
            requirement_refs: { type: 'array', items: { type: 'string' }, description: '需求引用（ID 或 ID@version）。' },
            limits: {
              type: 'object',
              additionalProperties: false,
              description: '精确预算，必须从父任务额度划出。',
              properties: {
                tool_calls: { type: 'integer' },
                images: { type: 'integer' },
                wall_minutes: { type: 'integer' },
              },
            },
            depends_on: { type: 'array', items: { type: 'string' }, description: '依赖的已登记任务 ID。' },
            exclusive_resources: { type: 'array', items: { type: 'string' }, description: '独占资源名（浏览器 profile、端口、输出目录等）。' },
            context: { type: 'string' },
            inputs: { type: 'array', items: { type: 'string' } },
            boundaries: { type: 'array', items: { type: 'string' } },
            write_scope: { type: 'array', items: { type: 'string' }, description: '必须落在父任务写作用域内。' },
            acceptance: { type: 'array', items: { type: 'string' } },
            deliverable: { type: 'string' },
            budget: { type: 'string' },
            extra: { type: 'string' },
            name: { type: 'string' },
            cwd: { type: 'string' },
            model: { type: 'string' },
          },
        },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
      const lines = []
      const started = value.deployed.filter(item => item.status === 'started')
      const failed = value.deployed.filter(item => item.status !== 'started')
      if (started.length > 0) {
        lines.push(`已派出 ${started.length} 条细节鱼（台账修订号 ${value.revision}）：`)
        for (const item of started) lines.push(`- \`${item.name}\`（${item.preset}，task_id ${item.task_id}）`)
      }
      for (const item of failed) lines.push(`- 未派出：${item.preset ?? '(无 preset)'}：${item.error}`)
      if (value.warnings.length > 0) for (const warning of value.warnings) lines.push(`- 警告：${warning}`)
      if (value.note !== undefined) lines.push(value.note)
      return [{ type: 'text', text: lines.join('\n') }]
    } },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fish_deploy 需要一个调用它的 agent')
      const fishes = args.fish ?? args.agents ?? args.tasks ?? []
      if (!Array.isArray(fishes) || fishes.length === 0) {
        throw new Error('fish_deploy 需要 fish 数组（参数键名是 `fish`）：{ fish: [{ preset, objective, ... }] }')
      }
      return service.deploy(exec.agent, fishes, exec.signal, {
        ...(exec.agent.session?.header?.cwd === undefined ? {} : { parentCwd: exec.agent.session.header.cwd }),
      })
    },
  })

  // ───────────────────────── fish_crew ─────────────────────────
  register({
    name: 'fish_crew',
    description:
      '查看你自己与后代任务的状态、回执与阻塞（模块负责人用于监督细节鱼）。'
      + ' wait: true 时等待台账修订号变化，超时返回当前修订号；可用同一 since_revision 续读。',
    parameters: {
      wait: { type: 'boolean', description: '等待修订号变化后再返回。' },
      since_revision: { type: 'integer', description: '已有修订号；等它之后的变化。' },
      timeout_ms: { type: 'integer', description: '等待超时毫秒数。' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderCrew(value) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fish_crew 需要一个调用它的 agent')
      return service.crew(exec.agent, {
        wait: args.wait === true,
        ...(args.since_revision === undefined ? {} : { since_revision: args.since_revision }),
        ...(args.timeout_ms === undefined ? {} : { timeout_ms: args.timeout_ms }),
      })
    },
  })
}

/** 递归移除 undefined 字段，确保返回值是合法 JSON。 */
function cleanUndefined(value) {
  if (Array.isArray(value)) return value.map(item => cleanUndefined(item))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) out[key] = cleanUndefined(item)
    }
    return out
  }
  return value
}
