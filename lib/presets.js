/**
 * 鱼群战术：子代理 preset 的规格校验、编译与摘要。
 *
 * 「规格（spec）」是鱼群自己的持久化格式，描述一条鱼：
 *   { id, name, description, persona, capabilities, skills, model, order, createdAt, updatedAt }
 * 「定义（definition）」是 DSH AgentPresetRegistry 接受的 Cordis 声明：
 *   { id, name, description, order, plugins }
 */

import { BASE_CAPABILITY_IDS, buildCapabilityRows, capabilityById, inferCapabilities } from './capabilities.js'
import { firstLine, oneLine, trimmedOrUndefined, truncate } from './text.js'

/** 自建 preset id 的校验规则。 */
export const PRESET_ID_PATTERN = /^[a-z][a-z0-9-]{1,40}$/
/** 技能名规则（kebab-case）。 */
export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/

/** 允许的模型路由字段。 */
const MODEL_FIELDS = new Set(['provider', 'model', 'reasoningEffort'])

/** 规格合法性错误。 */
export class FishSpecError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FishSpecError'
  }
}

/**
 * 归一化 preset id：补上鱼群前缀。
 * @param {string} raw 用户/模型提供的 id。
 * @param {string} prefix 鱼群前缀（如 `fish-`）。
 * @returns {string} 合法的 preset id。
 */
export function normalizePresetId(raw, prefix = 'fish-') {
  const trimmed = String(raw ?? '').trim().toLowerCase()
  if (trimmed.length === 0) throw new FishSpecError('preset id 不能为空')
  const withPrefix = trimmed.startsWith(prefix) ? trimmed : `${prefix}${trimmed}`
  const sanitized = withPrefix.replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  if (!PRESET_ID_PATTERN.test(sanitized)) {
    throw new FishSpecError(`非法的 preset id：${JSON.stringify(raw)}；要求小写字母开头，只含小写字母、数字、连字符`)
  }
  return sanitized
}

/**
 * 校验并归一化一份规格。
 * @param {object} input 模型提供的原始规格。
 * @param {object} options
 * @param {string} options.prefix 鱼群 id 前缀。
 * @param {number} options.orderBase 新建 preset 的排序基数。
 * @param {string} [options.existingId] 更新场景下的已有 id。
 * @param {object} [options.existing] 已有规格，用于补全省略字段。
 * @returns {object} 归一化后的规格。
 */
export function normalizeSpec(input, { prefix, orderBase, existingId, existing }) {
  const base = existing ?? {}
  const id = existingId ?? normalizePresetId(input.id ?? input.preset ?? '', prefix)

  const persona = trimmedOrUndefined(input.persona) ?? base.persona
  if (persona === undefined) throw new FishSpecError('persona（子代理的系统提示词）是必填项：它决定这条鱼的角色、职责与交付物')

  const name = trimmedOrUndefined(input.name) ?? base.name ?? id
  if (name.length > 80) throw new FishSpecError('name 最长 80 个字符')
  const description = trimmedOrUndefined(input.description) ?? base.description ?? ''

  const capabilitiesInput = input.capabilities ?? input.capability_tags ?? base.capabilities
  const capabilities = []
  for (const raw of Array.isArray(capabilitiesInput) ? capabilitiesInput : []) {
    if (typeof raw !== 'string') throw new FishSpecError('capabilities 必须是字符串数组')
    const capability = capabilityById(raw.trim())
    if (capability === undefined) {
      throw new FishSpecError(`未知能力：${JSON.stringify(raw)}；可用能力见 fish_catalog`)
    }
    if (!capabilities.includes(capability.id)) capabilities.push(capability.id)
  }
  const withoutBase = capabilities.filter(id => !BASE_CAPABILITY_IDS.includes(id))
  // 能力覆盖：files-write 已包含读写，files-read 冗余；
  // 旧能力 bash-readonly 现在等价于只读文件工具，与 files-read/files-write 同时出现时去重。
  const deduped = withoutBase.filter((id) => {
    if (id === 'files-read') return !withoutBase.includes('files-write')
    if (id === 'bash-readonly') {
      return !withoutBase.includes('files-read') && !withoutBase.includes('files-write')
    }
    return true
  })

  const skillsInput = input.skills ?? base.skills ?? []
  if (!Array.isArray(skillsInput)) throw new FishSpecError('skills 必须是字符串数组')
  const skills = []
  for (const raw of skillsInput) {
    if (typeof raw !== 'string' || !SKILL_NAME_PATTERN.test(raw.trim())) {
      throw new FishSpecError(`非法技能名：${JSON.stringify(raw)}；要求 kebab-case（小写字母、数字、连字符）`)
    }
    const skill = raw.trim()
    if (!skills.includes(skill)) skills.push(skill)
  }

  const model = normalizeModel(input.model ?? base.model)

  return {
    id,
    name,
    description,
    persona,
    capabilities: deduped,
    skills,
    ...(model === undefined ? {} : { model }),
    order: Number.isFinite(input.order) ? Number(input.order) : (base.order ?? orderBase),
    createdAt: base.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/** 归一化模型路由：接受对象或 `provider/model` 字符串。 */
function normalizeModel(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const slash = trimmed.indexOf('/')
    if (slash <= 0 || slash === trimmed.length - 1) {
      throw new FishSpecError('model 字符串格式应为 "provider/model"')
    }
    return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) }
  }
  if (typeof value !== 'object' || Array.isArray(value)) throw new FishSpecError('model 必须是对象或 "provider/model" 字符串')
  const out = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!MODEL_FIELDS.has(key)) throw new FishSpecError(`model 不支持字段 ${JSON.stringify(key)}；可用：provider、model、reasoningEffort`)
    const trimmed = trimmedOrUndefined(raw)
    if (trimmed !== undefined) out[key] = trimmed
  }
  if (out.provider === undefined !== (out.model === undefined)) {
    throw new FishSpecError('model 的 provider 与 model 必须同时给出')
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * 组合 persona：原始 persona + 技能使用提示。
 * @param {object} spec 归一化规格。
 * @returns {string}
 */
export function composePersona(spec) {
  const parts = []
  // 所有鱼群子代理都只用中文思考，避免英文推理再翻译带来的额外 token 与语气漂移。
  if (!/只用中文思考/.test(spec.persona)) parts.push('始终只用中文思考和回复；不要先用英文推理再翻译。')
  parts.push(spec.persona.trim())
  if (spec.skills.length > 0) {
    parts.push([
      '',
      '## 可用技能',
      `以下技能与你的任务相关：${spec.skills.map(skill => `\`${skill}\``).join('、')}。`,
      '开始工作前先调用 `skill` 工具加载相关技能，按其中的流程与检查清单执行。',
    ].join('\n'))
  }
  return parts.join('\n')
}

/**
 * 编译一份规格为 DSH preset 定义。
 * @param {object} spec 归一化规格。
 * @param {object} options
 * @param {string} [options.bundledSkillDir] 鱼群内置技能目录。
 * @returns {{id: string, name: string, description: string, order: number, plugins: object[]}}
 */
export function buildPresetDefinition(spec, { bundledSkillDir } = {}) {
  const capabilityIds = [...BASE_CAPABILITY_IDS, ...spec.capabilities]
  const toolRows = buildCapabilityRows({ capabilities: capabilityIds, bundledSkillDir })
  const plugins = [
    {
      id: 'persona',
      name: '@deepseek-ai/dsh-persona',
      config: { prefix: composePersona(spec), complete: true, includeRuntimeContext: false },
    },
    ...toolRows,
    { id: 'fish-native-registry', name: '@local/dsh-fish-school/native' },
  ]
  return {
    id: spec.id,
    name: spec.name,
    description: spec.description,
    order: spec.order,
    plugins,
  }
}

/**
 * 生成给模型看的规格摘要（不含完整 persona）。
 * @param {object} spec 归一化规格。
 * @param {object} [extra] 额外信息（如 activation 状态）。
 * @returns {object}
 */
export function summarizeSpec(spec, extra = {}) {
  return {
    preset: spec.id,
    name: spec.name,
    description: spec.description,
    capabilities: spec.capabilities,
    skills: spec.skills,
    ...(spec.model === undefined ? {} : { model: spec.model }),
    personaPreview: oneLine(firstLine(spec.persona), 200),
    personaChars: spec.persona.length,
    updatedAt: spec.updatedAt,
    ...extra,
  }
}

/**
 * 摘要一份 DSH preset 定义（用于原生 preset）。
 * @param {object} definition DSH preset 定义。
 * @returns {object}
 */
export function summarizeDefinition(definition) {
  const personaRow = definition.plugins?.find(row => row.name === '@deepseek-ai/dsh-persona')
  const persona = typeof personaRow?.config?.prefix === 'string' ? personaRow.config.prefix : undefined
  return {
    preset: definition.id,
    name: definition.name ?? definition.id,
    description: definition.description ?? '',
    capabilities: inferCapabilities(definition.plugins ?? []),
    pluginCount: (definition.plugins ?? []).length,
    ...(persona === undefined ? {} : { personaPreview: oneLine(firstLine(persona), 200) }),
    updatedAt: undefined,
  }
}

/** 供工具展示的详细规格：包含 persona 全文与压缩后的插件清单。 */
export function describeSpec(spec, { activation } = {}) {
  return {
    ...summarizeSpec(spec, activation === undefined ? {} : { activation }),
    persona: truncate(spec.persona, 20000),
    plugins: undefined,
  }
}
