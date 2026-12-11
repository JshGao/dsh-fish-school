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
import { oneLine, truncate } from '../lib/text.js'

export const name = 'fish-tools'
export const inject = ['tools', 'systemPrompt', 'fishSchool', 'subagents']

/** 主控系统提示词文件。 */
const COMMANDER_PROMPT_URL = new URL('../prompts/commander.md', import.meta.url)

/** DSH 系统提示词的 persona 前缀段名（@deepseek-ai/dsh-system-prompt 的 PERSONA_PREFIX_SECTION）。 */
const PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'

/** 可写入 persona 的能力 id（不含自动补齐的基础能力）。 */
const SELECTABLE_CAPABILITIES = ALL_CAPABILITY_DEFINITIONS
  .filter(capability => !['time', 'instructions', 'compaction', 'identity'].includes(capability.id))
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

/** 递归移除 undefined 字段，确保返回值是合法的 lossless JSON。 */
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

/** 渲染派发结果。 */
function renderDeploy(value) {
  const lines = []
  const started = value.deployed.filter(item => item.status === 'started')
  const duplicates = value.deployed.filter(item => item.status === 'duplicate')
  const failed = value.deployed.filter(item => item.status !== 'started' && item.status !== 'duplicate')
  if (started.length > 0) {
    lines.push(`已派出 ${started.length} 条鱼（台账修订号 ${value.revision}）：`)
    for (const item of started) lines.push(`- \`${item.name}\`（${item.preset}，task_id ${item.task_id}）— ${item.objective}`)
  }
  if (duplicates.length > 0) {
    lines.push('')
    lines.push(`${duplicates.length} 条为重复请求（request_key 命中已有任务，未重复派发）：`)
    for (const item of duplicates) lines.push(`- \`${item.name}\`（task_id ${item.task_id}）`)
  }
  if (failed.length > 0) {
    lines.push('')
    lines.push(`以下 ${failed.length} 条未派出：`)
    for (const item of failed) lines.push(`- ${item.preset ?? '(无 preset)'}：${item.error}`)
  }
  if (value.warnings.length > 0) {
    lines.push('')
    lines.push('警告：')
    for (const warning of value.warnings) lines.push(`- ${warning}`)
  }
  if (value.note !== undefined) {
    lines.push('')
    lines.push(value.note)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 渲染鱼群/任务视图。 */
function renderCrew(value) {
  const lines = []
  lines.push(`台账修订号 ${value.revision}；任务 ${value.tasks.length} 条${value.timed_out === true ? '（等待超时，可用同一 since_revision 续读）' : ''}`)
  if (value.counts !== undefined && Object.keys(value.counts).length > 0) {
    lines.push(`状态：${Object.entries(value.counts).map(([status, count]) => `${status}×${count}`).join(' ')}`)
  }
  if (Array.isArray(value.blocking) && value.blocking.length > 0) {
    lines.push('阻塞：')
    for (const item of value.blocking) lines.push(`- ${item.task_id}：${item.needs}`)
  }
  for (const task of value.tasks) {
    const verdict = task.verdict !== 'pending' ? `/${task.verdict}` : ''
    const tree = [`depth ${task.depth}`, ...(task.parent_task_id === undefined || task.parent_task_id === null ? [] : [`parent ${task.parent_task_id}`])]
    lines.push(`- \`${task.name ?? task.task_id}\` [${task.status}${verdict}] ${task.preset}（${task.task_id}，${tree.join('，')}）`)
    if (task.receipt !== undefined) {
      const source = task.receipt.source === 'derived' ? '·推导' : ''
      lines.push(`  回执（${task.receipt.outcome}${source}）：${task.receipt.summary}`)
      if (task.receipt.ref !== undefined) lines.push(`  完整回执（可 read）：${task.receipt.ref}`)
    } else if (task.needs !== undefined) {
      lines.push(`  需要：${task.needs}`)
    }
    if (task.usage !== undefined && task.usage.input_tokens_peak !== undefined) {
      lines.push(`  单步输入峰值 ${task.usage.input_tokens_peak} tokens${task.usage.input_handoff_suggested === true ? '（建议阶段交接）' : ''}`)
    }
    if (task.cwd !== undefined || (task.write_scope ?? []).length > 0) {
      lines.push(`  ${task.cwd === undefined ? '' : `cwd=${task.cwd} `}${(task.write_scope ?? []).length === 0 ? '' : `write=${task.write_scope.join(',')}`}`.trimEnd())
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/**
 * 注册全部鱼群工具。
 * @param {import('@deepseek-ai/cordis').Context} ctx 主控 preset 的上下文。
 * @param {object} config 插件配置（当前无字段）。
 */
export function apply(ctx, config = {}) {
  void config
  const service = ctx.fishSchool

  // 主控 persona：在 preset scope 内注册，遮蔽部署级 persona。
  const personaText = readFileSync(COMMANDER_PROMPT_URL, 'utf8')
  ctx.effect(() => ctx.systemPrompt.section({
    name: PERSONA_PREFIX_SECTION,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: personaText,
  }), 'fish-tools.commander-persona')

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

  // ───────────────────────── fish_catalog ─────────────────────────
  register({
    name: 'fish_catalog',
    description:
      '查看鱼群的全景目录：现有 agent preset（含鱼群自建与 DSH 原生）、可用于配置子代理的能力（capabilities）、当前可发现的技能，以及不可用能力与运行时问题。'
      + ' 在挑选或创建子代理 preset 之前先调用它。',
    parameters: {
      focus: {
        type: 'string',
        enum: ['all', 'presets', 'capabilities', 'skills'],
        description: '只看某一类；默认 all。',
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderCatalog(value) },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const catalog = await service.catalog(execContext(exec))
      const focus = args.focus ?? 'all'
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
      '读取一个 agent preset 的完整定义：persona 全文、能力与技能、编译后的插件序列、激活状态。'
      + ' DSH 原生 preset 会返回其原始声明（YAML），可作为新建鱼群 preset 的参考。',
    parameters: {
      preset: { type: 'string', required: true, description: 'preset id，例如 fish-scout、standard。' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderPresetDetail(value) },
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
      preset: { type: 'string', description: '要更新的已有鱼群 preset id；省略则创建新 preset。' },
      id: { type: 'string', description: '新 preset 的 id（可选，自动加 fish- 前缀并去重）。' },
      name: { type: 'string', description: '展示名，会出现在 preset 选择器中。' },
      summary: { type: 'string', description: '一句话用途描述（会显示在 preset 选择器与 fish_catalog 中）。' },
      persona: {
        type: 'string',
        description: '这条鱼的系统提示词（必填）。写清：角色、职责、工具与权限边界、方法、交付物、回报格式、纪律。'
          + ' 子代理看不到主控与用户的对话，因此要自包含。',
      },
      capabilities: {
        type: 'array',
        items: { type: 'string', enum: SELECTABLE_CAPABILITIES },
        description: '能力 id 列表（见 fish_catalog）。只给任务真正需要的；读写分离；审查鱼必须只读。',
      },
      skills: {
        type: 'array',
        items: { type: 'string' },
        description: '技能名列表。会在 persona 中提示该鱼先加载这些技能；技能名需 kebab-case。',
      },
      base: { type: 'string', description: '可选：从某个已有 preset 继承能力集，再用 capabilities 覆盖。' },
      model: { type: 'string', description: '可选：默认模型路由，格式 "provider/model"。' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderSave(value) },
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
    description: '删除一个鱼群自建的子代理 preset 及其持久化定义。原生 preset 不能删除。',
    parameters: {
      preset: { type: 'string', required: true, description: '要删除的鱼群自建 preset id。' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: `已删除 preset \`${value.deleted}\`。` }] },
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
            id: { type: 'string', required: true, description: '稳定 ID，如 INT-VIEW；只用字母、数字、点、下划线、连字符。' },
            text: { type: 'string', required: true, description: '用户原话或准确摘录。' },
            kind: {
              type: 'string',
              enum: ['explicit', 'example', 'internal'],
              description: 'explicit=用户明确要求；example=用户举例；internal=内部质量目标。默认 explicit。',
            },
            user_action: { type: 'string', description: '用户能看到该需求的操作入口（如「从街角拖拽旋转」）。' },
            criterion: { type: 'string', description: '判定口径（分级、计数、通过条件）。' },
            evidence: { type: 'string', description: '证据类型（截图、命令输出、文件:行号）。' },
          },
        },
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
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

  // ───────────────────────── fish_deploy ─────────────────────────
  register({
    name: 'fish_deploy',
    description:
      '按结构化任务书派发一条或多条鱼。派工立即返回并登记到任务台账；子代理异步运行，完成时通过短回执汇报。'
      + ' 用 fish_crew({ wait: true, since_revision }) 等待回执。v2 契约支持 request_key 去重、requirement_refs 需求引用与 limits 精确预算；'
      + ' 不传 contract_version 时按 v1 兼容（文本回执）。',
    parameters: {
      fish: {
        type: 'array',
        required: true,
        description: '要派出的鱼（参数键名是 fish，形如 { fish: [{ preset, objective, ... }] }）。单次最多 6 条。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            preset: { type: 'string', required: true, description: '使用哪个 preset（见 fish_catalog）。' },
            objective: {
              type: 'string',
              required: true,
              description: '目标：完成后世界变成什么样。必须可验收，禁止「研究一下」「看看」。',
            },
            contract_version: { type: 'integer', description: '契约版本：2 使用需求引用、精确预算与结构化回执；省略为 v1 兼容。' },
            request_key: { type: 'string', description: '派工去重键：同一父任务下相同 key 只登记一次，重试返回原任务。' },
            requirement_refs: {
              type: 'array',
              items: { type: 'string' },
              description: '需求引用（ID 或 ID@version，见 fish_plan）。被引用条目正文会注入任务书。',
            },
            limits: {
              type: 'object',
              additionalProperties: false,
              description: '精确预算（宿主计量）：tool_calls 工具调用上限、images 读图上限、wall_minutes 墙钟分钟。',
              properties: {
                tool_calls: { type: 'integer', description: '工具调用上限。' },
                images: { type: 'integer', description: '读图上上限。' },
                wall_minutes: { type: 'integer', description: '墙钟预算（分钟）。' },
              },
            },
            delegation: {
              type: 'object',
              additionalProperties: false,
              description: '仅模块负责人使用：受管二级派工授权。',
              properties: {
                max_children: { type: 'integer', description: '最多可再派多少条细节鱼。' },
                allowed_presets: { type: 'array', items: { type: 'string' }, description: '允许使用的细节鱼 preset 列表。' },
              },
            },
            depends_on: {
              type: 'array',
              items: { type: 'string' },
              description: '依赖的已登记任务 ID（这些任务完成后才派）；用于把串行关系写进台账。',
            },
            exclusive_resources: {
              type: 'array',
              items: { type: 'string' },
              description: '独占资源名，如 browser-profile:1、port:3000、out:shots。同一资源不能并行占用。',
            },
            context: { type: 'string', description: '上游上下文：为什么做、已做出的关键决策、上下游依赖。' },
            inputs: { type: 'array', items: { type: 'string' }, description: '输入：文件/目录/资料清单，逐条说明用途。' },
            boundaries: {
              type: 'array',
              items: { type: 'string' },
              description: '范围边界：原文照录到任务书（例如「只改 docs/」「不要引入新依赖」）。',
            },
            write_scope: {
              type: 'array',
              items: { type: 'string' },
              description: '允许写入的路径前缀（只读任务留空）。同批与跨批任务之间必须互斥。',
            },
            acceptance: { type: 'array', items: { type: 'string' }, description: '逐条可判定的验收标准。' },
            deliverable: { type: 'string', description: '产物落盘位置与格式；大段内容写文件，回执只引用路径。' },
            budget: { type: 'string', description: 'v1 自由文本预算（v2 建议改用 limits）。' },
            extra: { type: 'string', description: '其他补充说明。' },
            name: { type: 'string', description: '可选子代理名：小写字母/数字/连字符，≤32 字符。' },
            cwd: { type: 'string', description: '可选工作目录（绝对，或相对你当前目录）；省略时继承你的目录。' },
            model: { type: 'string', description: '可选模型覆盖，格式 "provider/model"。' },
          },
        },
      },
      report_contract: {
        type: 'boolean',
        description: '是否附加回报契约。省略时使用部署配置（默认 true）。',
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderDeploy(value) },
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) throw new Error('fish_deploy 需要一个调用它的 agent')
      const fishes = args.fish ?? args.agents ?? args.tasks ?? []
      if (!Array.isArray(fishes) || fishes.length === 0) {
        throw new Error('fish_deploy 需要 fish 数组（参数键名是 `fish`）：{ fish: [{ preset, objective, ... }] }')
      }
      return service.deploy(parent, fishes, exec.signal, {
        ...(args.report_contract === undefined ? {} : { reportContract: args.report_contract }),
        ...(parent.session?.header?.cwd === undefined ? {} : { parentCwd: parent.session.header.cwd }),
      })
    },
  })

  // ───────────────────────── fish_crew ─────────────────────────
  register({
    name: 'fish_crew',
    description:
      '查看任务台账：任务状态、回执摘要、阻塞与写作用域。'
      + ' wait: true 时等待台账修订号变化（默认 30 秒，可用 timeout_ms 调整）；超时返回 timed_out 与当前修订号，'
      + ' 之后可用同一 since_revision 续读。默认只返回短摘要，完整证据按回执里的引用查看。',
    parameters: {
      wait: { type: 'boolean', description: '等待修订号变化后再返回，而不是立即返回当前视图。' },
      since_revision: { type: 'integer', description: '已有修订号；等它之后的变化。省略时用当前修订号（配合 wait 表示等下一次变化）。' },
      timeout_ms: { type: 'integer', description: '等待超时毫秒数；省略用配置默认值，上限由配置限制。' },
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
