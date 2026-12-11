import { isAbsolute, relative, resolve, sep } from 'node:path'

export function scopeContains(parent, child) {
  const part = relative(parent, child)
  return !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`)
}

export function holdsLease(task) {
  return !task.endedAt && !['interrupted', 'failed', 'unreported'].includes(task.status)
}

export async function canonicalPath(ctx, cwd, path, signal) {
  const absolute = resolve(cwd, path)
  const target = await ctx.get('fs').resolve(absolute, { cwd, signal })
  return isAbsolute(target.targetKey) ? target.targetKey : resolve(cwd, target.displayPath)
}

export function scopePrefix(value) {
  const path = String(value).trim().replaceAll('\\', '/')
  const prefix = path === '*' || path === '**' ? '.' : path.replace(/\/\*\*$/, '') || '/'
  if (!path || /[*?\[\]]/.test(prefix)) throw new Error('路径范围须为文件、目录或末尾带 /** 的目录')
  return prefix
}

export function leasePaths(task, mode, fallbackCwd) {
  const scopes = mode === 'write' ? task.writeScope : task.readScope
  const paths = mode === 'write' ? task.writePaths : task.readPaths
  return paths ?? (scopes ?? []).map(scope => resolve(task.resolvedCwd ?? fallbackCwd, scopePrefix(scope)))
}

export function accessConflict(ledger, ancestors, reads, writes, cwd) {
  const overlaps = (a, b) => scopeContains(a, b) || scopeContains(b, a)
  for (const other of ledger.tasks.values()) {
    if (!holdsLease(other)) continue
    const owner = other.name ?? other.taskId
    const otherReads = leasePaths(other, 'read', cwd)
    if (writes.some(w => otherReads.some(r => overlaps(w, r)))) return `写作用域冲突：${owner} 正在使用该稳定输入。`
    if (ancestors.has(other.taskId)) continue
    const otherWrites = leasePaths(other, 'write', cwd)
    for (const path of [...writes, ...reads]) {
      if (otherWrites.some(w => overlaps(path, w))) return `写作用域冲突：${owner} 正在写入 ${path} 的重叠范围。请等它交回范围再派。`
    }
  }
}

export function budgetUse(ledger, task, field) {
  const usageKey = field === 'images' ? 'images' : 'toolCalls'
  let total = task.usage[usageKey] ?? 0
  for (const child of ledger.tasks.values()) {
    if (child.parentTaskId !== task.taskId) continue
    total += holdsLease(child) && child.limits[field] !== undefined
      ? child.limits[field] : budgetUse(ledger, child, field)
  }
  return total
}
