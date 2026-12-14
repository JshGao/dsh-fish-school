/**
 * 鱼群战术（Fish School）Host 插件入口。
 *
 * 以函数式插件挂载，并保持**零第三方运行时依赖**：只使用 Node 内置模块。
 * 这样无论插件以 npm 包安装在 profile 里，还是以 link 目录开发，都能加载；
 * `@deepseek-ai` 生态包一律通过 `ctx` 服务访问，而不是 import。
 */

import { installToolIsolation } from './lib/tool-scope.js'
import { installPresetIsolation } from './lib/preset-scope.js'
import { FishSchoolService, validateConfig } from './lib/service.js'

export const name = 'fish-school'

/**
 * 挂载鱼群战术服务。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 侧上下文。
 * @param {object} config 插件行配置。
 */
export function apply(ctx, config = {}) {
  const settings = validateConfig(config)
  const service = new FishSchoolService(ctx, settings)
  ctx.provide('fishSchool', service)
  ctx.inject(['agents', 'agentPresets', 'tools', 'loader'], async scope => {
    const { scopeParentOf } = await scope.loader.import('@deepseek-ai/dsh-scope')
    installToolIsolation(scope, scopeParentOf)
  })
  // Host 侧兜底：鱼群子代理 preset 不能被会话直接选择；客户端列表另行过滤。
  ctx.inject(['agentPresets'], (scope) => {
    const restore = installPresetIsolation(scope, service, settings.presetPrefix)
    scope.effect(() => restore, 'fish-school.preset-isolation')
  })
  // 插件卸载时注销本服务注册的全部子代理 preset，避免 HMR 后重复 id。
  ctx.effect(() => () => service.stop(), 'fish-school.stop')
  // 持久化预设的加载失败不应阻断插件挂载：问题会进入 fish_catalog 的 problems。
  void service.start().catch((error) => {
    console.warn(`fish-school: 加载持久化子代理 preset 失败：${String(error)}`)
    service.problems.push(`加载持久化子代理 preset 失败：${String(error)}`)
  })
}
