/**
 * 鱼群 PTC 工具本地化：PTC 执行器的 run_code schema 是英文。
 * 这个插件只挂在鱼群 preset 里，在 agent 创建后包装其 PTC 执行器 describe()，
 * 让 run_code 的工具描述与参数说明在组装前就变成中文。
 */

/** 保留工具 run_code 的中文 schema 文案。 */
const RUN_CODE_TEXT = {
  description: '在 PTC 模式中执行一段 TypeScript 程序，并在程序内通过 tools.<工具名>({...}) 调用其他工具。程序可以包含 await、Promise.all、try/catch，用 return 或 console.log 输出结果；任务结束时用 tools.fish_report 提交回执（若该工具可用）。',
  code: 'async TypeScript 函数体。可用 tools.<工具名>({...}) 调用本任务已挂载的工具；只读调用可并行，写操作请按顺序 await。',
  description_param: '用主动语态写一句简短说明（5–10 个词），显示在调用卡片上。',
  timeoutMs: '程序执行超时（毫秒）。',
  sandbox_permissions: '需要的最窄更宽沙箱模式；只在真实沙箱拒绝后使用。',
  justification: '申请更宽沙箱权限的一句话理由。',
}

/** 把一份 run_code schema 改成中文。 */
function localizeSchema(schema) {
  if (schema === null || typeof schema !== 'object') return schema
  schema.description = RUN_CODE_TEXT.description
  const properties = schema.parameters?.properties
  if (properties !== undefined) {
    if (properties.code !== undefined) properties.code.description = RUN_CODE_TEXT.code
    if (properties.description !== undefined) properties.description.description = RUN_CODE_TEXT.description_param
    if (properties.timeoutMs !== undefined) properties.timeoutMs.description = RUN_CODE_TEXT.timeoutMs
    if (properties.sandbox_permissions !== undefined) properties.sandbox_permissions.description = RUN_CODE_TEXT.sandbox_permissions
    if (properties.justification !== undefined) properties.justification.description = RUN_CODE_TEXT.justification
  }
  return schema
}

/** 判断是否是 PTC 执行器（不依赖包的私有类导出）。 */
function isPtcExecutor(executor) {
  return executor?.constructor?.name === 'PtcExecutor'
    || (Array.isArray(executor?.sections) && executor.sections.some(section => section?.name === 'tools:ptc-only'))
}

/** 包装 describe()，让每次 tool schema 投影都带中文。 */
function localizeExecutor(executor) {
  if (executor === undefined || executor.__fishPtcLocalized === true) return
  const original = executor.describe.bind(executor)
  executor.describe = (tools) => {
    const out = original(tools)
    for (const schema of out?.schemas ?? []) {
      if (schema.name === 'run_code') localizeSchema(schema)
    }
    return out
  }
  executor.__fishPtcLocalized = true
}

export const name = 'fish-ptc-localizer'
export const inject = ['tools']

/**
 * 在鱼群 agent 创建后本地化其 PTC 执行器。Native 执行器会被跳过，
 * 因此 Native 标准会话不受影响。
 * @param {object} ctx Cordis 上下文。
 */
export function apply(ctx) {
  ctx.on('agent/created', ({ agent }) => {
    let executor
    try { executor = ctx.tools.selectExecutor?.(agent) } catch { return }
    if (!isPtcExecutor(executor)) return
    localizeExecutor(executor)
  })
}
