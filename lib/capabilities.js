/**
 * 「鱼群战术」能力目录。
 *
 * 每个 capability 是模型（主控）可以为一个子代理选择的一组插件行：
 * 例如「读取文件」= tool-fs（只读）+ tool-fs-search。
 *
 * 设计约束：
 * - capability 只声明**已安装的 DSH 官方插件包**，不引入任意代码执行面
 *   （动态 preset 依然只能组合已安装的包，与 DSH preset 的既有安全边界一致）。
 * - `requires` 列出该 capability 依赖的 Host 服务名；Host 上不存在时，
 *   catalog 会把该 capability 标记为不可用，避免主控制造必然 broken 的 preset。
 */

/** 自动加入每个子代理 preset 的基础能力（低成本、几乎总是有益）。 */
export const BASE_CAPABILITY_IDS = ['time', 'instructions', 'managed', 'compaction', 'identity']

/** 一条 Cordis plugin entry。 */
function row(id, name, config) {
  return config === undefined ? { id, name } : { id, name, config }
}

/** compaction 组：基础压缩 + 工具结果裁剪（isolate 到本 preset 内）。 */
function compactionRows() {
  return [{
    id: 'compaction',
    name: 'cordis:group',
    group: true,
    isolate: { compaction: true, toolResultPruner: true },
    config: [
      row('compaction-basic', '@deepseek-ai/dsh-compaction-basic'),
      row('command-compact', '@deepseek-ai/dsh-command-compact'),
      row('tool-result-pruner', '@deepseek-ai/dsh-compaction-tool-result-pruner', {
        thresholdChars: 8192,
        headChars: 4096,
        tailChars: 1024,
      }),
    ],
  }]
}

/**
 * 全部可选能力。
 * @type {ReadonlyArray<{
 *   id: string, name: string, summary: string, tags: readonly string[],
 *   requires: readonly string[], readOnly: boolean,
 *   moduleNames: readonly string[],
 *   build: (env: { bundledSkillDir?: string }) => object[],
 * }>}
 */
export const CAPABILITIES = [
  {
    id: 'files-read',
    name: '读取文件',
    summary: '读取、按图搜索代码与文本文件（read / glob / grep）。适合侦察、审查、查阅资料，不修改任何文件。',
    tags: ['read'],
    requires: ['fs'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search'],
    build: () => [
      row('tool-fs', '@deepseek-ai/dsh-tool-fs', {
        read: true, readImage: true, write: false, edit: false, applyPatch: false,
      }),
      row('tool-fs-search', '@deepseek-ai/dsh-tool-fs-search', { sampleOverCapGlobResults: false }),
    ],
  },
  {
    id: 'bash-readonly',
    name: '只读（旧能力兼容）',
    summary: '已废弃的旧能力 id：现在只挂只读文件工具（不含执行命令）。旧自建 preset 仍可加载；新 preset 请用 files-read。',
    tags: ['read', 'legacy'],
    requires: ['fs'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search'],
    build: () => [
      row('tool-fs', '@deepseek-ai/dsh-tool-fs', {
        read: true, readImage: true, write: false, edit: false, applyPatch: false,
      }),
      row('tool-fs-search', '@deepseek-ai/dsh-tool-fs-search', { sampleOverCapGlobResults: false }),
    ],
  },
  {
    id: 'files-write',
    name: '读写文件',
    summary: '在写作用域内创建、编辑、打补丁修改文件，并搜索代码（read / write / edit / glob / grep）。',
    tags: ['read', 'write'],
    requires: ['fs'],
    readOnly: false,
    moduleNames: ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search'],
    build: () => [
      row('tool-fs', '@deepseek-ai/dsh-tool-fs', { applyPatch: false }),
      row('tool-fs-search', '@deepseek-ai/dsh-tool-fs-search', { sampleOverCapGlobResults: false }),
    ],
  },
  {
    id: 'bash',
    name: '执行命令',
    summary: '运行 shell 命令（构建、测试、git、脚本），并附带后台任务控制器 job_output / job_list / job_kill。子代理最常需要的能力，按沙箱策略执行。',
    tags: ['exec'],
    requires: ['shell', 'shellEnv', 'jobs'],
    readOnly: false,
    moduleNames: ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh', '@deepseek-ai/dsh-tool-jobs'],
    build: () => [
      ...(process.platform === 'win32'
        ? [row('tool-pwsh', '@deepseek-ai/dsh-tool-pwsh')]
        : [row('tool-bash', '@deepseek-ai/dsh-tool-bash')]),
      row('tool-jobs', '@deepseek-ai/dsh-tool-jobs'),
    ],
  },
  {
    id: 'web',
    name: '网页检索',
    summary: '联网搜索与抓取网页（web_search / web_fetch），用于外部资料调研。',
    tags: ['web'],
    requires: ['web'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-web'],
    build: () => [row('tool-web', '@deepseek-ai/dsh-tool-web', { fetch: true, searchTimeoutMs: 60000 })],
  },
  {
    id: 'todo',
    name: '任务清单',
    summary: '维护 todo 列表，跟踪多步骤工作的进度，让主控能从任务清单看出子代理做到哪一步。',
    tags: ['progress'],
    requires: ['sessionProjections'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-todo'],
    build: () => [row('tool-todo', '@deepseek-ai/dsh-tool-todo', { allowParallelInProgress: true })],
  },
  {
    id: 'skills',
    name: '技能库',
    summary: '按需加载技能（SKILL.md 指令包）。创建子代理时可以点名它该掌握哪些技能。',
    tags: ['skill'],
    requires: ['skills'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill'],
    build: ({ bundledSkillDir } = {}) => [
      row('skill-filesystem', '@deepseek-ai/dsh-skill-filesystem', {
        ...(bundledSkillDir === undefined ? {} : { bundledSkillDir }),
      }),
      row('tool-skill', '@deepseek-ai/dsh-tool-skill'),
    ],
  },
  {
    id: 'office',
    name: 'Office 文档',
    summary: '创建与读写 Word / Excel / PowerPoint / PDF 文档。',
    tags: ['office'],
    requires: ['officeKit'],
    readOnly: false,
    moduleNames: ['@deepseek-ai/dsh-tool-office', '@deepseek-ai/dsh-skill-office'],
    build: () => [
      row('tool-office', '@deepseek-ai/dsh-tool-office'),
      row('skill-office', '@deepseek-ai/dsh-skill-office'),
    ],
  },
  {
    id: 'delegate',
    name: '再派发（受管，旧 id 兼容）',
    summary: '已废弃：受管派工由内置 worker 工具提供（fish_deploy + 任务书 delegation 授权），无需该能力；'
      + '旧的含 delegate 的 preset 仍可加载，但不再挂原生 subagent 工具（原生派工绕过任务台账）。',
    tags: ['delegation', 'legacy'],
    requires: [],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-subagent'],
    build: () => [],
  },
  {
    id: 'workflow',
    name: '脚本编排',
    summary: '用 JavaScript 脚本批量编排子代理（workflow 工具），适合扇出很多同构小任务。'
      + '注意：脚本启动的子代理不进入鱼群任务台账，也无法被 fish_crew 跟踪；受管流程请改用 fish_deploy。',
    tags: ['delegation', 'orchestration'],
    requires: ['ptcRuntime'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc'],
    build: () => [{
      id: 'workflow',
      name: 'cordis:group',
      group: true,
      isolate: { workflowEngine: true },
      config: [
        row('workflow-ptc', '@deepseek-ai/dsh-workflow-ptc', { provider: 'spawn' }),
        row('tool-workflow', '@deepseek-ai/dsh-tool-workflow'),
      ],
    }],
  },
  {
    id: 'history',
    name: '历史会话',
    summary: '检索与读取历史会话（含同工作区的其他会话），适合需要复用先前调查结论的子代理。',
    tags: ['history'],
    requires: ['sessionQuery'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-session-query'],
    build: () => [row('tool-session-query', '@deepseek-ai/dsh-tool-session-query')],
  },
  {
    id: 'present',
    name: '交付文件',
    summary: '把最终产物声明为交付物（present 工具），便于用户直接打开。',
    tags: ['deliverable'],
    requires: ['fs'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-present'],
    build: () => [row('present', '@deepseek-ai/dsh-tool-present')],
  },
  {
    id: 'terminal',
    name: '持久终端',
    summary: '在可见终端里运行长驻交互式进程（开发服务器、REPL、监视器）。',
    tags: ['exec', 'progress'],
    requires: ['terminals'],
    readOnly: false,
    moduleNames: ['@deepseek-ai/dsh-tool-terminal'],
    build: () => [row('tool-terminal', '@deepseek-ai/dsh-tool-terminal')],
  },
  {
    id: 'cordis',
    name: 'DSH 自省',
    summary: '查询 DSH 的插件、服务、工具与配置（用于开发/调试 DSH 插件本身）。',
    tags: ['meta'],
    requires: ['cordisInspect'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-cordis'],
    build: () => [row('tool-cordis', '@deepseek-ai/dsh-tool-cordis')],
  },
]

/** 基础能力定义（不进 CAPABILITIES 的可选列表，但可被引用）。 */
const BASE_CAPABILITY_DEFINITIONS = [
  {
    id: 'time',
    name: '时间上下文',
    summary: '系统提示词中加入当前时间，用于日志、日期计算等。',
    tags: ['base'],
    requires: [],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-time-context'],
    build: () => [row('time-context', '@deepseek-ai/dsh-time-context')],
  },
  {
    id: 'instructions',
    name: '项目指令',
    summary: '读取并注入 AGENTS.md 等项目指令文件，让子代理遵守仓库约定。',
    tags: ['base'],
    requires: [],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-agent-instructions'],
    build: () => [row('agent-instructions', '@deepseek-ai/dsh-agent-instructions', { maxBytes: 65536 })],
  },
  {
    id: 'compaction',
    name: '上下文压缩',
    summary: '上下文接近上限时自动压缩，并裁剪超长的工具结果。',
    tags: ['base'],
    requires: ['sessionProjections'],
    readOnly: true,
    moduleNames: [
      '@deepseek-ai/dsh-compaction-basic',
      '@deepseek-ai/dsh-command-compact',
      '@deepseek-ai/dsh-compaction-tool-result-pruner',
    ],
    build: () => compactionRows(),
  },
  {
    id: 'managed',
    name: '受管回执',
    summary: '注册 fish_report 回执工具与任务视图，让主控收到短回执并跟踪任务状态。',
    tags: ['base'],
    requires: ['subagents'],
    readOnly: true,
    moduleNames: ['@local/dsh-fish-school/worker'],
    build: () => [row('fish-worker', '@local/dsh-fish-school/worker')],
  },
  {
    id: 'identity',
    name: '子代理身份',
    summary: '在系统提示词中声明子代理身份与名字，并提供 list_agents / send_message / wait_agent 等协作工具。',
    tags: ['base'],
    requires: ['subagents', 'agents'],
    readOnly: true,
    moduleNames: ['@deepseek-ai/dsh-tool-subagent-control'],
    build: () => [
      row('tool-subagent-control', '@deepseek-ai/dsh-tool-subagent-control', { interrupt: false }),
    ],
  },
]

/** 全部能力（可选 + 基础）的查找表。 */
export const ALL_CAPABILITY_DEFINITIONS = [...CAPABILITIES, ...BASE_CAPABILITY_DEFINITIONS]

/** 按 id 查找能力定义。 */
export function capabilityById(id) {
  return ALL_CAPABILITY_DEFINITIONS.find(capability => capability.id === id)
}

/**
 * 判断 Host 上是否存在某能力依赖的服务。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 侧 Context。
 * @param {string} name 服务名。
 * @returns {boolean}
 */
function hasService(ctx, name) {
  try {
    return ctx.get(name) !== undefined
  } catch {
    return false
  }
}

/**
 * 计算每个能力在当前 Host 上是否可用。
 * @param {import('@deepseek-ai/cordis').Context} ctx Host 侧 Context。
 * @returns {Map<string, string[]>} capability id → 缺失的服务名列表。
 */
export function capabilityAvailability(ctx) {
  const result = new Map()
  for (const capability of ALL_CAPABILITY_DEFINITIONS) {
    const missing = capability.requires.filter(name => !hasService(ctx, name))
    result.set(capability.id, missing)
  }
  return result
}

/**
 * 由 capability id 列表构建 preset 的 Cordis entry list。
 * @param {object} options
 * @param {readonly string[]} options.capabilities 选中的能力 id（基础能力会自动补齐）。
 * @param {string} [options.bundledSkillDir] 鱼群内置技能目录，供 skills 能力使用。
 * @returns {object[]} Cordis entry list。
 */
export function buildCapabilityRows({ capabilities, bundledSkillDir }) {
  const wanted = []
  for (const id of capabilities) {
    if (!wanted.includes(id)) wanted.push(id)
  }
  // 先基础能力，后可选能力：提示词相关行在前，工具行在后，压缩组固定最后。
  const ordered = [
    ...BASE_CAPABILITY_IDS.filter(id => id !== 'compaction'),
    ...wanted.filter(id => !BASE_CAPABILITY_IDS.includes(id)),
    'compaction',
  ]
  const rows = []
  for (const id of ordered) {
    const capability = capabilityById(id)
    if (capability === undefined) throw new Error(`未知能力：${id}`)
    rows.push(...capability.build({ bundledSkillDir }))
  }
  return rows
}

/**
 * 从一份 entry list 反推它包含的能力 id（用于展示原生 preset 的组成摘要）。
 * 只做名称级匹配，不解析 config，因此 files-read / files-write 无法区分，
 * 统一报告为 `files`。
 * @param {readonly {name: string}[]} rows Cordis entry list 或 composition 行。
 * @returns {string[]} 能力 id 列表（按目录顺序）。
 */
export function inferCapabilities(rows) {
  const moduleNames = new Set()
  const collect = (entries) => {
    for (const entry of entries) {
      if (typeof entry?.name === 'string') moduleNames.add(entry.name)
      if (Array.isArray(entry?.config)) collect(entry.config)
    }
  }
  collect(rows)
  const found = []
  const seen = new Set()
  const definitions = [
    { id: 'files', matches: ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search'] },
    { id: 'bash', matches: ['@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh'] },
    { id: 'web', matches: ['@deepseek-ai/dsh-tool-web'] },
    { id: 'todo', matches: ['@deepseek-ai/dsh-tool-todo'] },
    { id: 'skills', matches: ['@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill'] },
    { id: 'office', matches: ['@deepseek-ai/dsh-tool-office'] },
    { id: 'delegate', matches: ['@deepseek-ai/dsh-tool-subagent'] },
    { id: 'workflow', matches: ['@deepseek-ai/dsh-tool-workflow'] },
    { id: 'history', matches: ['@deepseek-ai/dsh-tool-session-query'] },
    { id: 'present', matches: ['@deepseek-ai/dsh-tool-present'] },
    { id: 'terminal', matches: ['@deepseek-ai/dsh-tool-terminal'] },
    { id: 'cordis', matches: ['@deepseek-ai/dsh-tool-cordis'] },
    { id: 'fish-tools', matches: ['@local/dsh-fish-school/tools'] },
  ]
  for (const definition of definitions) {
    if (seen.has(definition.id)) continue
    if (definition.matches.some(name => moduleNames.has(name))) {
      seen.add(definition.id)
      found.push(definition.id)
    }
  }
  return found
}
