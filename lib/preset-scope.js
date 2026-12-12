/**
 * 鱼群 preset 的可见性与直接使用隔离。
 *
 * 目标：
 * - 主控创建的鱼群子代理 preset 不在 DSH 的 preset 页面出现（客户端会过滤列表）；
 * - 用户不能在会话中直接选择它们（Host 在 select 上拒绝）；
 * - 子代理的 mount / startActivation 仍能解析它们，不受影响。
 *
 * 客户端侧还会包一层 remote.agentPresets.list，并在插件页用原始列表做预览。
 * 这一层是 Host 的兜底：即使有人绕过 UI 直接调用 select，也会被拒绝。
 */

const FISH_COMMANDER_ID = 'fish-commander'

/** 是否为鱼群子代理 preset（主控入口除外）。 */
export function isFishSubagentPreset(id, prefix = 'fish-') {
  return typeof id === 'string' && id !== FISH_COMMANDER_ID && id.startsWith(prefix)
}

/**
 * 在 Host 侧安装 preset 隔离。
 * @param {object} ctx Cordis 上下文。
 * @param {object} service 鱼群服务（用于保存全量 list）。
 * @returns {() => void} 恢复函数。
 */
export function installPresetIsolation(ctx, service, prefix = 'fish-') {
  const presets = ctx.get('agentPresets')
  if (presets === undefined) return () => {}
  // 服务内部需要全量列表；客户端只拿过滤后的列表。
  const listAll = presets.list.bind(presets)
  service.presetsListAll = listAll
  const restore = []
  const originalSelect = presets.select?.bind(presets)
  if (typeof originalSelect === 'function') {
    const hadOwn = Object.hasOwn(presets, 'select')
    const ownDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(presets, 'select') : undefined
    Object.defineProperty(presets, 'select', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: async (agent, id) => {
        if (isFishSubagentPreset(String(id ?? ''), prefix)) {
          throw new Error('鱼群子代理 preset 只由主控调度，不能在会话中直接选择。请选择 fish-commander 开始鱼群会话。')
        }
        return originalSelect(agent, id)
      },
    })
    restore.push(() => {
      if (ownDescriptor !== undefined) Object.defineProperty(presets, 'select', ownDescriptor)
      else Reflect.deleteProperty(presets, 'select')
    })
  }
  return () => {
    for (const undo of restore.reverse()) undo()
    service.presetsListAll = undefined
  }
}
