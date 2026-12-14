/**
 * 鱼群战术：主控的模型工具。
 *
 * 这些工具只注册在主控 preset（`fish-commander`）内，负责：
 * 浏览能力与 preset、创建/更新子代理 preset、派发任务、回顾鱼群。
 *
 * 工具刻意保持「薄」：所有状态与注册逻辑在 Host 服务 `ctx.fishSchool` 中，
 * 工具只做参数归一化、调用与面向模型的渲染。
 */

import { readFileSync } from 'node:fs'
import { ALL_CAPABILITY_DEFINITIONS } from '../lib/capabilities.js'
import { FishSpecError } from '../lib/presets.js'
import { registerCoordination, fishToolRegistrar, fishOutputs } from '../lib/tool-contracts.js'
import { oneLine } from '../lib/text.js'

export const name = 'fish-tools'
export const inject = ['loader', 'tools', 'systemPrompt', 'fishSchool', 'subagents']

/** 主控系统提示词文件。 */
const COMMANDER_PROMPT_URL = new URL('../prompts/commander.md', import.meta.url)

/** DSH 系统提示词的 persona 前缀段名（@deepseek-ai/dsh-system-prompt 的 PERSONA_PREFIX_SECTION）。 */
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'

/** 可写入 persona 的能力 id（不含自动补齐的基础能力）。 */
const SELECTABLE_CAPABILITIES = ALL_CAPABILITY_DEFINITIONS
  .filter(capability => !['time', 'instructions', 'compaction', 'identity', 'managed', 'workflow', 'delegate', 'bash-readonly'].includes(capability.id))
  .map(capability => capability.id)

/** 从执行上下文提取技能查询需要的 agent / cwd / signal。 */
function execContext(exec) {
  const agent = exec.agent
  return {
    ...(agent === undefined ? {} : { agent }),
    ...(agent?.session?.header?.cwd === undefined ? {} : { cwd: agent.session.header.cwd }),
    ...(exec.signal === undefined ? {} : { signal: exec.signal }),
  }
}

/** 渲染 catalog。 */
function renderCatalog(value) {
  const lines = []
  lines.push('## 可用预设')
  if (value.presets.length === 0) lines.push('- （无）')
  for (const preset of value.presets) {
    const flags = []
    if (preset.origin === 'fish') flags.push('鱼群自建')
    if (preset.broken !== undefined) flags.push(`不可用：${preset.broken}`)
    const capabilities = (preset.summary?.capabilities ?? []).slice(0, 12)
    lines.push(`- \`${preset.preset}\` — ${preset.name}${flags.length === 0 ? '' : ` [${flags.join('; ')}]`}`)
    if (preset.description !== '') lines.push(`  ${preset.description}`)
    if (preset.actions?.length) lines.push(`  可执行操作：${preset.actions.join(', ')}`)
    if (capabilities.length > 0) lines.push(`  能力：${capabilities.join(', ')}`)
  }
  lines.push('')
  lines.push('## 可用能力（capabilities）')
  for (const capability of value.capabilities) {
    const bits = [`\`${capability.id}\``, capability.name]
    if (capability.base) bits.push('(基础·自动)')
    if (capability.readOnly) bits.push('(只读)')
    if (capability.unavailable !== undefined) bits.push(`(不可用：${capability.unavailable})`)
    lines.push(`- ${bits.join(' ')}：${capability.summary}`)
  }
  lines.push('')
  lines.push('## 可用技能（skills）')
  if (value.skills.length === 0) lines.push('- （当前没有可发现的技能）')
  for (const skill of value.skills.slice(0, 50)) lines.push(`- \`${skill.name}\`：${skill.description}`)
  if (value.skills.length > 50) lines.push(`- ……共 ${value.skills.length} 个技能，仅显示前 50 个`)
  if (value.problems.length > 0) {
    lines.push('')
    lines.push('## 运行时问题')
    for (const problem of value.problems) lines.push(`- ${problem}`)
  }
  lines.push('')
  lines.push(`单次最多派发 ${value.maxFishPerDeploy} 条鱼；受管模式：${value.managed === false ? '关闭' : '开启'}`)
  if (value.hostMaxDepth !== undefined) {
    lines.push(`宿主委派深度上限：${value.hostMaxDepth}（模块负责人再派一级需要 ≥ 2）`)
  }
  lines.push(`鱼群状态目录：${value.stateDir}`)
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 渲染 preset 详情。 */
function renderPresetDetail(value) {
  const lines = []
  lines.push(`# ${value.name}（\`${value.preset}\`）`)
  lines.push(`- 来源：${value.origin === 'fish' ? '鱼群自建' : 'DSH 原生'}；激活：${value.activation}`)
  if (value.actions) lines.push(`- 可执行操作：${value.actions.join(', ')}`)
  if (value.description) lines.push(`- 描述：${value.description}`)
  if (value.capabilities) lines.push(`- 能力：${value.capabilities.join(', ') || '（仅基础能力）'}`)
  if (value.skills) lines.push(`- 技能：${value.skills.join(', ') || '（无）'}`)
  if (value.model) lines.push(`- 模型：${JSON.stringify(value.model)}`)
  if (value.persona) {
    lines.push('')
    lines.push('## 系统提示词（persona）')
    lines.push('```markdown')
    lines.push(value.persona)
    lines.push('```')
  }
  if (value.plugins) {
    lines.push('')
    lines.push('## 组成插件')
    for (const plugin of value.plugins) {
      lines.push(`- ${plugin.module}${plugin.config === undefined ? '' : ` ${oneLine(JSON.stringify(plugin.config), 200)}`}`)
    }
  }
  if (value.compiledPlugins) {
    lines.push('')
    lines.push('## 编译后的插件序列')
    for (const plugin of value.compiledPlugins) lines.push(`- ${plugin.module}`)
  }
  if (value.definedAs) {
    lines.push('')
    lines.push('## 原始声明（YAML）')
    lines.push('```yaml')
    lines.push(value.definedAs)
    lines.push('```')
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 渲染保存结果。 */
function renderSave(value) {
  const lines = [
    `preset \`${value.preset}\` 已就绪。`,
    `- 名称：${value.name}`,
    `- 能力：${value.capabilities.join(', ') || '（仅基础能力）'}`,
    `- 技能：${value.skills.join(', ') || '（无）'}`,
    ...(value.model === undefined ? [] : [`- 模型：${value.model.provider}/${value.model.model}`]),
    `- persona：${value.personaChars} 字符`,
  ]
  if (value.warnings?.length > 0) {
    lines.push('')
    lines.push('注意事项：')
    for (const warning of value.warnings) lines.push(`- ${warning}`)
  }
  lines.push('')
  lines.push('下一步：用 `fish_deploy` 按结构化任务书派发它。')
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 注册全部鱼群工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx 主控 preset 的上下文。
 * @param {object} config 插件配置（当前无字段）。
 */
export async function apply(ctx, config = {}) {
  void config
  const service = ctx.fishSchool

  // 主控 persona：在 preset scope 内注册，遮蔽部署级 persona；complete 拒绝其他系统提示词注入。
  const personaText = readFileSync(COMMANDER_PROMPT_URL, 'utf8')
  ctx.systemPrompt.suppressRuntimeContext?.()
  ctx.effect(() => ctx.systemPrompt.section({
    name: PERSONA_PREFIX_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: personaText,
    complete: true,
  }), 'fish-tools.commander-persona')

  const scopedRegister = await fishToolRegistrar(ctx)
  const register = definition => scopedRegister(definition, {
    when: ({ agent }) => agent.session.header.origin !== 'subagent' && ctx.subagents.rootOf(agent).id === agent.id,
  })

  // ───────────────────────── fish_catalog ─────────────────────────
  register({
    name: 'fish_catalog',
    description: '选角前查看可派角色及其实际操作。定制预设时可另查能力、技能和不可用原因。',
    parameters: {
      include_external: { type: 'boolean', description: '是否同时列出可派生能力的原生预设，默认只列受管鱼。' },
      focus: {
        type: 'string',
        enum: ['all', 'presets', 'capabilities', 'skills'],
        description: '查询范围：默认只看可派预设；全部（all）看全目录，能力（capabilities）看能力，技能（skills）看技能。',
      },
    },
    output: { schema: fishOutputs.fish_catalog, render: (_args, value) => renderCatalog(value) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const focus = args.focus ?? 'presets'
      const catalog = await service.catalog(execContext(exec), { focus, includeExternal: args.include_external === true })
      if (focus === 'all') return catalog
      if (focus === 'presets') return { ...catalog, capabilities: [], skills: [] }
      if (focus === 'capabilities') return { ...catalog, presets: [], skills: [] }
      return { ...catalog, presets: [], capabilities: [] }
    },
  })

  // ─────────────────────── fish_preset_get ───────────────────────
  register({
    name: 'fish_preset_get',
    description:
      '读取一个 agent preset 的详细定义，包含角色提示、实际操作、编译后的插件和激活状态。'
      + ' DSH 原生 preset 会返回其原始声明（YAML），可作为新建鱼群 preset 的参考。',
    parameters: {
      preset: { type: 'string', required: true, description: '预设标识，例如 fish-scout；这是稳定的机器标识。' },
    },
    output: { schema: fishOutputs.fish_preset_get, render: (_args, value) => renderPresetDetail(value) },
    isConcurrencySafe: () => true,
    async execute(args) {
      const id = String(args.preset ?? '').trim()
      if (id === '') throw new Error('preset 不能为空')
      return service.presetDetail(id)
    },
  })

  // ─────────────────────── fish_preset_save ───────────────────────
  register({
    name: 'fish_preset_save',
    description:
      '创建或更新一条鱼的 agent preset：自定义它的系统提示词（persona）、最小能力集与技能。'
      + ' 创建后立刻可以用 fish_deploy 派发；定义会持久化，重启后依然存在。'
      + ' 只能用这个工具修改鱼群自建的 preset；DSH 原生 preset 只读（可用 base 参数继承其能力集）。',
    parameters: {
      preset: { type: 'string', description: '要更新的已有鱼群预设标识；省略则创建新预设。' },
      id: { type: 'string', description: '新预设的标识（可选，自动加 fish- 前缀并去重）。' },
      name: { type: 'string', description: '展示名；鱼群子代理不会出现在 DSH 预设选择器中，只用于预览与日志。' },
      summary: { type: 'string', description: '一句话用途描述（会显示在鱼群预览与 fish_catalog 中）。' },
      persona: {
        type: 'string',
        description: '新建时必填。用简短中文说明职责、产物、验收方法和权限边界。'
          + ' 子代理看不到主控与用户的对话，因此角色提示词要自包含。',
      },
      capabilities: {
        type: 'array',
        items: { type: 'string', enum: SELECTABLE_CAPABILITIES },
        description: '能力标识列表（见 fish_catalog）。审查角色可按需授予执行验证命令的能力。',
      },
      skills: {
        type: 'array',
        items: { type: 'string' },
        description: '技能名列表。会在角色提示词中提示该鱼先加载这些技能；技能名使用小写字母、数字与连字符。',
      },
      base: { type: 'string', description: '可选：从某个已有预设继承能力集，再用能力列表覆盖。' },
      model: { type: 'string', description: '可选：默认模型路由，格式为“提供方/模型”。' },
    },
    output: { schema: fishOutputs.fish_preset_save, render: (_args, value) => renderSave(value) },
    async execute(args, exec) {
      try {
        const { summary, ...rest } = args
        return await service.savePreset({ ...rest, description: summary }, execContext(exec))
      } catch (error) {
        if (error instanceof FishSpecError) throw new Error(error.message)
        throw error
      }
    },
  })

  // ────────────────────── fish_preset_delete ──────────────────────
  register({
    name: 'fish_preset_delete',
    description: '删除一个鱼群自建的子代理预设及其持久化定义。DSH 原生预设不能删除。',
    parameters: {
      preset: { type: 'string', required: true, description: '要删除的鱼群自建预设标识。' },
    },
    output: { schema: fishOutputs.fish_preset_delete, render: (_args, value) => [{ type: 'text', text: `已删除 preset \`${value.deleted}\`。` }] },
    async execute(args) {
      return service.deletePreset(String(args.preset ?? '').trim())
    },
  })

  // ───────────────────────── fish_plan ─────────────────────────
  register({
    name: 'fish_plan',
    description:
      '登记或更新版本化需求表：把用户原话/示例/内部质量目标拆成稳定 ID 的条目，供任务书引用、施工与审查使用同一版本。'
      + ' 同一 ID 内容变化时自动产生新版本，旧版本与旧证据保留。',
    parameters: {
      requirements: {
        type: 'array',
        required: true,
        description: '需求条目列表。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: '稳定编号，如 INT-VIEW；只用字母、数字、点、下划线、连字符。' },
            text: { type: 'string', required: true, description: '用户原话或准确摘录。' },
            kind: {
              type: 'string',
              enum: ['explicit', 'example', 'internal'],
              description: '性质：用户明确要求（explicit）、用户举例（example）、内部质量目标（internal）。默认用户明确要求。',
            },
            user_action: { type: 'string', description: '用户能看到该需求的操作入口（如「从默认入口打开导出文件」）。' },
            criterion: { type: 'string', description: '判定口径：分级、计数、通过条件。' },
            evidence: { type: 'string', description: '证据类型（截图、命令输出、文件:行号）。' },
          },
        },
      },
    },
    output: { schema: fishOutputs.fish_plan, render: (_args, value) => {
      const lines = [`需求表已登记（台账修订号 ${value.revision}）：`]
      for (const item of value.requirements) {
        lines.push(`- \`${item.id}@${item.version}\`（${item.kind}）${item.text}`)
      }
      return [{ type: 'text', text: lines.join('\n') }]
    } },
    async execute(args, exec) {
      if (exec.agent === undefined) throw new Error('fish_plan 需要一个调用它的 agent')
      return service.planRequirements(exec.agent, args.requirements ?? [])
    },
  })

  registerCoordination(ctx, register, { commander: true })
}
