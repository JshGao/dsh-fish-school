/**
 * 鱼群专用工具克隆。
 *
 * 鱼群预设仍然挂载官方工具插件来获得实现，但对外只暴露一套 plugin-owned 的
 * 定义：同样的工具名、中文描述与中文参数说明，并 shadow 掉官方定义。
 * 这样标准 DSH 会话继续使用官方定义，鱼群会话使用这套中文定义，且不需要改
 * 任务书、提示词或现有调用。
 */

/** 工具级中文描述。 */
const TOOL_TEXT = {
  bash: '在 bash 中执行命令，返回标准输出、标准错误与退出标记。每次调用使用全新 shell；需要保留状态时请改用持久终端。长输出会截断为尾部，完整输出保存在文件中并返回路径。',
  pwsh: '在 PowerShell 中执行命令，返回输出与退出标记。每次调用使用全新 shell；需要保留状态时请改用持久终端。',
  read: '读取文本文件并返回带行号的内容。支持行窗口、大文件流式读取与单行截断；读取图片请用 read_image。',
  read_image: '读取一张图片并作为图像内容返回。支持 PNG、JPEG、WebP、GIF；大图会自动缩放。',
  write: '创建或完整覆盖一个 UTF-8 文本文件。写入前请确认目标路径在任务写作用域内。',
  edit: '用精确字符串替换修改一个已有文本文件。old_string 必须在文件中唯一出现；需要多处替换时用 replace_all。',
  apply_patch: '按补丁格式修改一个或多个文件。适合结构性改动；小范围替换优先用 edit。',
  glob: '按 glob 模式查找文件路径，返回匹配文件列表；不读取文件内容。',
  grep: '按正则表达式搜索文件内容，返回匹配行及行号；可用 include 限定文件类型。',
  web_search: '联网搜索网页并返回结果摘要与来源链接。用于查证外部资料；需要完整正文时再用 web_fetch。',
  web_fetch: '抓取一个 HTTP(S) 网址并返回解码后的文本内容。用于阅读具体页面。',
  job_output: '读取一个后台任务的输出。默认读取自上次读取以来的新内容；wait:true 可等待任务结束或超时。',
  job_list: '列出当前会话的后台任务及其状态、标签和开始时间。',
  job_kill: '请求停止一个后台任务，并等待它退出。',
  todo_write: '维护当前任务的待办清单；用于多步骤工作的进度跟踪。',
  skill: '按名称加载一个技能说明（SKILL.md 指令包），返回其中的步骤与检查清单。',
  present: '把文件声明为最终交付物，便于用户直接打开；只应声明已经完成并验证的文件。',
  ask_user_question: '向用户提出一个简洁问题，等待选择或补充信息后再继续。',
  session_search: '检索历史会话，定位先前调查、决定或产物。',
  session_event_search: '在历史会话事件中搜索关键内容。',
  session_event_read: '读取历史会话中的一段事件记录。',
  session_event_trace: '查看一次历史工具调用或消息的完整轨迹。',
  session_trace: '查看历史会话的调用轨迹。',
  terminal_open: '打开一个可见的持久终端会话，用于开发服务器、REPL 或长时间运行的交互进程。',
  terminal_send: '向持久终端发送文本，可选择提交 Enter。',
  terminal_read: '读取持久终端最近的输出。',
  terminal_close: '关闭一个持久终端并等待其进程树退出。',
}

/** 参数级中文说明；同名参数在多个工具里含义相同时复用。 */
const PARAM_TEXT = {
  command: '要执行的命令。',
  description: '用主动语态写一句简短说明（5–10 个词），显示在调用卡片上。',
  timeoutMs: '超时时间（毫秒）。',
  workdir: '工作目录；相对路径从当前会话目录解析。',
  run_in_background: '是否在后台运行并立即返回任务编号。',
  sandbox_permissions: '需要的最窄更宽沙箱模式；只在真实沙箱拒绝后使用。',
  justification: '申请更宽沙箱权限的一句话理由。',
  path: '文件或目录路径。',
  file_path: '文件路径。',
  content: '要写入的完整内容。',
  old_string: '要被替换的原文，必须在文件中唯一出现。',
  new_string: '替换后的文本。',
  replace_all: '是否替换全部匹配；默认只替换唯一匹配。',
  pattern: '搜索模式，支持正则表达式。',
  include: '只搜索匹配该 glob 的文件。',
  query: '搜索查询或关键词。',
  url: '要抓取的 HTTP(S) 网址。',
  offset: '从第几行开始（1 起）或分页偏移。',
  limit: '最多返回多少行或条目。',
  max_results: '最多返回多少条结果。',
  start_line: '起始行号。',
  end_line: '结束行号。',
  name: '名称或标识。',
  task_id: '后台任务编号。',
  wait: '是否等待任务结束或直到超时。',
  text: '要发送的文本。',
  submit: '是否在文本后提交 Enter。',
  cwd: '工作目录。',
  question: '要向用户提出的问题。',
  header: '问题的简短标题。',
  options: '可选项列表。',
  multi_select: '是否允许多选。',
  items: '条目列表。',
  files: '文件列表。',
  priority: '优先级。',
  status: '状态。',
  active_form: '进行中的说明。',
  content_type: '内容类型。',
  thought: '思考或说明。',
  signal: '取消信号。',
}

/** 工具描述兜底：确保含中文。 */
function toolDescription(original) {
  const mapped = TOOL_TEXT[original.name]
  if (mapped !== undefined) return mapped
  const base = typeof original.description === 'string' ? original.description : ''
  return /[\u4e00-\u9fff]/.test(base)
    ? `鱼群专用工具（${original.name}）：${base}`
    : `鱼群专用工具（${original.name}）。请按参数说明与任务书要求使用。`
}

/** 参数描述兜底：已知键用中文；未知键保留原文但加中文前缀。 */
function paramDescription(key, original) {
  if (PARAM_TEXT[key] !== undefined) return PARAM_TEXT[key]
  if (typeof original === 'string' && /[\u4e00-\u9fff]/.test(original)) return original
  return `参数（${key}）。`
}

/** 深拷贝 JSON 结构（schema 只包含普通 JSON 值）。 */
function cloneJson(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(cloneJson)
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = cloneJson(item)
  return out
}

/** 递归翻译 JSON Schema 中的 description。 */
function translateSchema(schema, keyHint) {
  if (schema === null || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(item => translateSchema(item, keyHint))
  const out = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description' && typeof value === 'string') {
      out[key] = paramDescription(keyHint, value)
    } else if (key === 'properties' && value !== null && typeof value === 'object') {
      out[key] = Object.fromEntries(Object.entries(value).map(([prop, sub]) => [prop, translateSchema(sub, prop)]))
    } else if ((key === 'items' || key === 'additionalProperties' || key === 'not'
      || key === 'contains' || key === 'propertyNames') && typeof value === 'object' && value !== null) {
      out[key] = translateSchema(value, keyHint)
    } else if ((key === 'oneOf' || key === 'anyOf' || key === 'allOf') && Array.isArray(value)) {
      out[key] = value.map(item => translateSchema(item, keyHint))
    } else if (key === 'definitions' || key === '$defs') {
      out[key] = translateSchema(value, keyHint)
    } else {
      out[key] = cloneJson(value)
    }
  }
  return out
}

/**
 * 克隆一个官方工具定义，保留同名、参数、输出与执行实现，只替换中文说明。
 * @param {object} original 官方工具定义。
 * @returns {object} 可在鱼群 preset 作用域注册的克隆定义。
 */
export function cloneToolDefinition(original) {
  if (original === null || typeof original !== 'object' || typeof original.name !== 'string') {
    throw new TypeError('cloneToolDefinition 需要有效的工具定义')
  }
  if (original.name === 'run_code') throw new Error('不能克隆保留工具 run_code')
  const parameters = original.parameters === undefined ? undefined : translateSchema(cloneJson(original.parameters))
  const output = original.output === undefined ? undefined : {
    ...original.output,
    schema: translateSchema(cloneJson(original.output.schema)),
  }
  return {
    ...original,
    description: toolDescription(original),
    ...(parameters === undefined ? {} : { parameters }),
    ...(output === undefined ? {} : { output }),
    execute: (args, exec) => original.execute(args, exec),
  }
}

/** 是否应由鱼群工具集克隆（跳过鱼群自己的协调工具与保留工具）。 */
export function isCloneableTool(definition) {
  return typeof definition?.name === 'string'
    && definition.name !== 'run_code'
    && !definition.name.startsWith('fish_')
}
