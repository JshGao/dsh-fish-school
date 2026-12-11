// 工具定义来自驻留的 preset 作用域。DSH 将活跃 agent 绑定为该作用域的子层。
const fishTools = new WeakMap()

export function registerFishTool(ctx, definition, options, scope) {
  fishTools.set(definition, scope)
  return ctx.tools.register(definition, options)
}

function scopedTools(tools, scope) {
  return tools.definitions(scope).filter(tool => tool !== tools.get(tool.name))
}

export async function presetTools(ctx, preset) {
  const lease = await ctx.get('agentPresets').acquireScope(preset)
  try {
    return scopedTools(ctx.get('tools'), lease.key)
  } finally {
    await lease[Symbol.asyncDispose]()
  }
}

export function isWorkerTool(tool) {
  return tool?.name === 'fish_report' && fishTools.has(tool)
}

// DSH 的 allow 针对继承层。设在正在使用 preset 的 agent 上，才能同时保留
// preset 自己贡献的工具、排除部署全局工具。切换空会话的 preset 时需重算。
export function installToolIsolation(ctx) {
  const masks = new Map()
  function clear(agent) {
    masks.get(agent)?.release()
    masks.delete(agent)
  }
  function sync(agent, reselected = false) {
    if (reselected) clear(agent)
    const tools = agent.ctx.tools
    const marker = tools.definitions(agent).find(tool => fishTools.has(tool))
    const previous = masks.get(agent)
    const scope = fishTools.get(marker) ?? previous?.scope
    if (!scope) return
    const contributed = scopedTools(tools, scope)
    const allow = contributed.some(tool => fishTools.has(tool)) ? contributed.map(tool => tool.name).sort() : []
    const signature = JSON.stringify(allow)
    if (previous?.scope === scope && previous.signature === signature) return
    const unmask = tools.restrict({ allow })
    // 即使其他插件稍后注册同名全局工具，调用仍须命中本预设的实际定义。
    const unguard = tools.guard(exec => {
      if (exec.name === 'run_code') return
      const local = tools.get(exec.name, scope)
      if (!local || local === tools.get(exec.name) || local !== tools.get(exec.name, agent)) return '该工具不在当前鱼群预设的执行范围内。'
    })
    previous?.release()
    masks.set(agent, { scope, signature, release() { unguard(); unmask() } })
  }
  ctx.on('agent/created', ({ agent }) => { sync(agent, true) })
  ctx.on('agent-preset/selected', id => {
    const agent = ctx.agents.get(id)
    if (agent) sync(agent, true)
  })
  ctx.on('agent/disposed', ({ agent }) => clear(agent))
  let queued = false
  let active = true
  ctx.on('tools/change', () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      if (active) for (const agent of masks.keys()) sync(agent)
    })
  })
  ctx.effect(() => () => {
    active = false
    for (const agent of masks.keys()) clear(agent)
  })
  for (const agent of ctx.agents.list()) sync(agent)
}

export const ACTION_TOOLS = {
  read: ['read', 'glob', 'grep'],
  write: ['write', 'edit'],
  exec: ['bash', 'pwsh', 'terminal_open'],
  web: ['web_fetch', 'web_search'],
  probe: ['fish_probe'],
  report: ['fish_report'],
}

export function availableActions(tools) {
  const names = new Set(tools.map(tool => tool.name))
  return Object.keys(ACTION_TOOLS).filter(action => ACTION_TOOLS[action].some(name => names.has(name)))
}
