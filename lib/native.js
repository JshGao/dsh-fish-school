/** 每个鱼群预设独立选择 Native 根，避免受部署默认根的显示方式影响。 */
import { trackRegistry } from './tool-scope.js'

export const name = 'fish-native-registry'
export const inject = ['loader', 'tools']

export async function apply(ctx) {
  const [{ NativeToolRegistry }, { scopeOf }] = await Promise.all([
    ctx.loader.import('@deepseek-ai/dsh-tool-registry-native'),
    ctx.loader.import('@deepseek-ai/dsh-scope'),
  ])
  const scope = scopeOf(ctx)
  if (!scope) throw new Error('鱼群注册表只能挂载在预设作用域内')
  const registry = new NativeToolRegistry()
  ctx.effect(() => trackRegistry(scope, viewer => registry.getAll(viewer)), 'fish-school.native-tools')
  ctx.tools.setRoot(registry)
}
