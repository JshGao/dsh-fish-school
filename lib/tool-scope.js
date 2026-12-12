// 工具定义来自驻留的 preset 作用域。DSH 将活跃 agent 绑定为该作用域的子层。
import { cloneToolDefinition, isCloneableTool } from './tool-clone.js'

const fishTools = new WeakMap()
/** agent → 本会话克隆的工具定义与 disposer。 */
const clonedTools = new WeakMap()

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
  /** 尚未建立隔离的 agent：preset 工具可能还没重新就绪，等下一次工具变化再试。 */
  const pending = new Set()
  function clear(agent) {
    pending.delete(agent)
    masks.get(agent)?.release()
    masks.delete(agent)
    const state = clonedTools.get(agent)
    if (state !== undefined) {
      for (const dispose of state.disposers.values()) {
        try { dispose() } catch { /* 卸载失败不阻断清理 */ }
      }
      clonedTools.delete(agent)
    }
  }

  /** 为一条鱼把 preset 里的官方工具克隆到 agent 作用域（同名 shadow），并换成中文定义。 */
  function ensureClones(agent, tools, contributed) {
    let state = clonedTools.get(agent)
    if (state === undefined) {
      state = { definitions: new Map(), disposers: new Map(), busy: false }
      clonedTools.set(agent, state)
    }
    if (state.busy) return
    state.busy = true
    try {
      for (const original of contributed) {
        if (!isCloneableTool(original) || state.definitions.has(original.name)) continue
        try {
          const clone = cloneToolDefinition(original)
          const dispose = tools.register(clone)
          state.definitions.set(original.name, clone)
          state.disposers.set(original.name, dispose)
        } catch {
          // 单个工具克隆失败不应让整个鱼群不可用；官方定义仍留在 preset 作用域。
        }
      }
    } finally {
      state.busy = false
    }
  }
  function sync(agent, reselected = false) {
    if (reselected) clear(agent)
    const tools = agent.ctx.tools
    const marker = tools.definitions(agent).find(tool => fishTools.has(tool))
    const previous = masks.get(agent)
    const scope = fishTools.get(marker) ?? previous?.scope
    if (!scope) {
      // 插件重载时旧定义先卸载、新定义可能还没注册：先记下这个 agent，
      // 等 tools/change 再次触发时补建；只 return 会让它在本次进程里永久失去隔离。
      pending.add(agent)
      return
    }
    // 重建期间先保留在 pending：restrict/guard 若中途失败，下一次 tools/change 还会重试。
    pending.add(agent)
    const contributed = scopedTools(tools, scope)
    ensureClones(agent, tools, contributed)
    const allow = contributed.some(tool => fishTools.has(tool)) ? contributed.map(tool => tool.name).sort() : []
    const signature = JSON.stringify(allow)
    if (previous?.scope === scope && previous.signature === signature) {
      pending.delete(agent)
      return
    }
    const unmask = tools.restrict({ allow })
    // 即使其他插件稍后注册同名全局工具，调用仍须命中本预设的实际定义。
    const unguard = tools.guard(exec => {
      if (exec.name === 'run_code') return
      // 鱼群克隆定义注册在 agent 作用域，直接放行；调用名与官方一致，但执行的是中文克隆。
      if (clonedTools.get(agent)?.definitions.has(exec.name)) return
      const local = tools.get(exec.name, scope)
      if (!local || local === tools.get(exec.name) || local !== tools.get(exec.name, agent)) return '该工具不在当前鱼群预设的执行范围内。'
    })
    previous?.release()
    masks.set(agent, { scope, signature, release() { unguard(); unmask() } })
    pending.delete(agent)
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
      if (!active) return
      // masks 里的 agent 更新已有隔离；pending 里的等 preset 工具重新就绪后补建。
      for (const agent of new Set([...masks.keys(), ...pending])) sync(agent)
    })
  })
  ctx.effect(() => () => {
    active = false
    for (const agent of new Set([...masks.keys(), ...pending])) clear(agent)
    pending.clear()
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
