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
  // 快照读（默认）不占排他锁：读者可以在写者工作时读取，写者变更后由上层提示重读。
  // 旧行为可用 read_scope_mode: 'lock' 恢复。
  if (mode === 'read' && (task.readScopeMode ?? 'snapshot') === 'snapshot') return []
  const scopes = mode === 'write' ? task.writeScope : mode === 'append' ? task.appendScope : task.readScope
  const paths = mode === 'write' ? task.writePaths : mode === 'append' ? task.appendPaths : task.readPaths
  return paths ?? (scopes ?? []).map(scope => resolve(task.resolvedCwd ?? fallbackCwd, scopePrefix(scope)))
}

/**
 * 检查一次派工是否会与活动任务冲突。
 * @param {object} ledger 任务台账。
 * @param {Set<string>} ancestors 祖先任务编号集合。
 * @param {string[]} reads 本次的稳定输入路径。
 * @param {string[]} writes 本次的独占写路径。
 * @param {string} cwd 当前工作目录。
 * @param {object} [options] { appendWrites, ownerLabel }
 * @returns {{reason: string, kind: string, path?: string, owner?: string} | undefined}
 */
export function accessConflict(ledger, ancestors, reads, writes, cwd, options = {}) {
  const overlaps = (a, b) => scopeContains(a, b) || scopeContains(b, a)
  const appendWrites = options.appendWrites ?? []
  for (const other of ledger.tasks.values()) {
    if (!holdsLease(other)) continue
    const owner = other.name ?? other.taskId
    const otherReads = leasePaths(other, 'read', cwd)
    const writeHit = writes.find(w => otherReads.some(r => overlaps(w, r)))
    if (writeHit !== undefined) {
      return { reason: `写作用域冲突：${owner} 正在使用稳定输入 ${writeHit}。`, kind: 'read-lock', path: writeHit, owner }
    }
    if (ancestors.has(other.taskId)) continue
    const otherWrites = leasePaths(other, 'write', cwd)
    for (const path of [...writes, ...reads, ...appendWrites]) {
      if (otherWrites.some(w => overlaps(path, w))) {
        return { reason: `写作用域冲突：${owner} 正在写入 ${path} 的重叠范围。请等它交回范围，或改用 append_scope 并写入独立子目录。`, kind: 'write-lock', path, owner }
      }
    }
  }
  return undefined
}
