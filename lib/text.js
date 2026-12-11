/** 鱼群战术：通用文本与标识工具。 */

/** 把任意文本截断到指定字符数，并标注截断。 */
export function truncate(text, max) {
  if (typeof text !== 'string') return ''
  if (text.length <= max) return text
  return `${text.slice(0, max)}…（已截断，原文 ${text.length} 字符）`
}

/** 把任意文本压缩为单行（用于列表展示）。 */
export function oneLine(text, max = 160) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return truncate(flat, max)
}

/** 从任意标题生成 kebab-case slug（只保留 ASCII 小写字母数字与连字符）。 */
export function slugify(text, fallback = 'fish') {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return slug.length > 0 ? slug : fallback
}

/** 当前时间 ISO 字符串。 */
export function nowIso() {
  return new Date().toISOString()
}

/** 取文本第一行非空内容。 */
export function firstLine(text) {
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length > 0) return trimmed
  }
  return ''
}

/** 把一个可能为 undefined 的字符串安全转为 trim 后的字符串或 undefined。 */
export function trimmedOrUndefined(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

/** 深拷贝（仅 JSON 数据）。 */
export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}
