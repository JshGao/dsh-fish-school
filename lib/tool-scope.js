// 工具定义来自驻留的 preset 作用域。DSH 将活跃 agent 绑定为该作用域的子层。
import { cloneToolDefinition, isCloneableTool } from './tool-clone.js'

const fishTools = new WeakSet()
/** agent → 本会话克隆的工具定义与 disposer。 */
const clonedTools = new WeakMap()

// 用同一个注册表分别查询预设和全局工具。全局根即使选了 PTC，也能正确排除其隐含工具。
const registries = new WeakMap()
const fishScopes = new WeakSet()

export function trackRegistry(scope, list) {
  fishScopes.add(scope)
  registries.set(scope, list)
  return () => { if (registries.get(scope) === list) registries.delete(scope) }
}

export function registerFishTool(ctx, definition, { when } = {}, scope) {
  if (scope) fishScopes.add(scope)
  fishTools.add(definition)
  if (!when) return ctx.tools.register(definition)

  // DSH 0.3 同步查询作用域。预设和无作用域查询用于组合工具名，执行时再按具体 agent 判断。
  const visible = viewer => viewer === undefined || viewer === scope || when({ agent: viewer }) === true
  return ctx.tools.include({
    get: (name, viewer) => name === definition.name && visible(viewer) ? definition : undefined,
    getAll: viewer => visible(viewer) ? [definition] : [],
  })
}

function scopedTools(tools, scope) {
  const list = registries.get(scope) ?? (viewer => tools.getAll(viewer))
  const global = new Set(list())
  return list(scope).filter(tool => !global.has(tool) && tool.name !== 'run_code')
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
export function installToolIsolation(ctx, scopeParentOf) {
  const masks = new Map()
  function clear(agent) {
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
      state = { definitions: new Map(), disposers: new Map(), originals: new Map(), busy: false }
      clonedTools.set(agent, state)
    }
    if (state.busy) return
    state.busy = true
    try {
      const current = new Set(contributed)
      for (const [name, original] of state.originals) {
        if (current.has(original)) continue
        state.disposers.get(name)()
        state.originals.delete(name)
        state.disposers.delete(name)
        state.definitions.delete(name)
      }
      for (const original of contributed) {
        if (!isCloneableTool(original) || state.definitions.has(original.name)) continue
        try {
          const clone = cloneToolDefinition(original)
          const dispose = tools.register(clone)
          state.originals.set(original.name, original)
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
    const scope = scopeParentOf(agent)
    // 普通会话直接返回，既不枚举也不修改其他插件的工具。
    if (!scope || !fishScopes.has(scope)) {
      if (masks.has(agent)) clear(agent)
      return
    }
    const previous = masks.get(agent)
    const tools = agent.ctx.tools
    const registered = scopedTools(tools, scope)
    // 热重载期间标记缺失时，撤销旧克隆并暂时拒绝所有继承工具。
    const contributed = registered.some(tool => fishTools.has(tool)) ? registered : []
    ensureClones(agent, tools, contributed)
    const allow = contributed.map(tool => tool.name).sort()
    const signature = JSON.stringify(allow)
    if (previous?.scope === scope && previous.signature === signature) return
    const unmask = tools.restrict({ allow })
    // 即使其他插件稍后注册同名全局工具，调用仍须命中本预设的实际定义。
    const unguard = tools.guard(exec => {
      if (exec.name === 'run_code') return
      // 校验本次调用解析出的定义。PTC 内层工具和 Native 工具走同一条检查路径。
      const expected = clonedTools.get(agent)?.definitions.get(exec.name)
        ?? scopedTools(tools, scope).find(tool => tool.name === exec.name)
      // 执行主机可以派生工具，沿 DSH 的 origin 链核对定义身份。
      for (let tool = exec.definition; tool; tool = tool.origin) {
        if (tool === expected) return
      }
      return '该工具不在当前鱼群预设的执行范围内。'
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
      if (!active) return
      for (const agent of ctx.agents.list()) sync(agent)
    })
  })
  ctx.effect(() => () => {
    active = false
    for (const agent of [...masks.keys()]) clear(agent)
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
