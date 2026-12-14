/** 仅为鱼群的 PTC 派生预设挂载独立注册表。 */
import { trackRegistry } from '../lib/tool-scope.js'

const RUN_CODE_TEXT = {
  description: '在 PTC 模式中执行一段 TypeScript 程序，并在程序内通过 tools.<工具名>({...}) 调用其他工具。可用 await、Promise.all、try/catch。用 inspect(...) 输出结果。任务结束时用 tools.fish_report 提交回执（若该工具可用）。',
  code: 'TypeScript 程序。用 await 调用 tools.<工具名>({...})，用 inspect(...) 输出结果。只读调用可并行，写操作请按顺序 await。',
  description_param: '用主动语态写一句简短说明（5–10 个词），显示在调用卡片上。',
  timeoutMs: '程序执行超时（毫秒）。',
  sandbox_permissions: '需要的最窄更宽沙箱模式；只在真实沙箱拒绝后使用。',
  justification: '申请更宽沙箱权限的一句话理由。',
}

export const name = 'fish-ptc-registry'
export const inject = ['loader', 'tools', 'systemPrompt', 'ptcRuntime']

export async function apply(ctx) {
  const [{ PtcToolRegistry }, { scopeOf }] = await Promise.all([
    ctx.loader.import('@deepseek-ai/dsh-tool-registry-ptc'),
    ctx.loader.import('@deepseek-ai/dsh-scope'),
  ])
  const scope = scopeOf(ctx)
  if (!scope) throw new Error('鱼群注册表只能挂载在预设作用域内')
  const registry = new PtcToolRegistry(ctx, {
    name: 'run_code',
    host: 'bound',
    description: RUN_CODE_TEXT.description,
  })
  // 保留宿主对当前运行时参数、资源限制及沙箱策略的动态投影，只本地化本预设的字段说明。
  const entry = registry.get('run_code')
  const parameters = Object.getOwnPropertyDescriptor(entry, 'parameters')
  if (parameters?.configurable && parameters.get) {
    Object.defineProperty(entry, 'parameters', {
      ...parameters,
      get() {
        const schema = parameters.get.call(this)
        const properties = { ...schema.properties }
        for (const [key, property] of Object.entries(properties)) {
          const label = key === 'description' ? RUN_CODE_TEXT.description_param : RUN_CODE_TEXT[key]
          if (typeof label === 'string') properties[key] = { ...property, description: label }
        }
        return { ...schema, properties }
      },
    })
  }
  ctx.effect(() => trackRegistry(scope, viewer => registry.bindings(viewer)), 'fish-school.ptc-bindings')
  registry.mountRoot()
}
