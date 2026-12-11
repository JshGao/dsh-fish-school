/**
 * 鱼群战术：子代理 preset 规格的磁盘持久化。
 *
 * 规格保存在 `<stateDir>/presets/<id>.json`，进程启动时由 Host 插件读取并
 * 重新注册到 AgentPresetRegistry，因此动态创建的鱼在 DSH 重启后依然存在。
 */

import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 一条规格文件的读写仓库。 */
export class SpecStore {
  /**
   * @param {string} stateDir 鱼群状态目录（默认 `$DSH_HOME/fish-school`）。
   */
  constructor(stateDir) {
    this.stateDir = stateDir
    this.presetsDir = join(stateDir, 'presets')
    /** @type {Map<string, object>} */
    this.cache = new Map()
    /** @type {string[]} 加载时跳过的损坏文件说明。 */
    this.problems = []
  }

  /** 确保目录存在。 */
  async ensure() {
    await mkdir(this.presetsDir, { recursive: true })
  }

  /**
   * 从磁盘加载全部规格到内存缓存。
   * @returns {Promise<object[]>} 规格列表（按 id 排序）。
   */
  async load() {
    await this.ensure()
    this.cache.clear()
    this.problems = []
    let entries
    try {
      entries = await readdir(this.presetsDir, { withFileTypes: true })
    } catch (error) {
      this.problems.push(`无法读取 preset 目录 ${this.presetsDir}: ${String(error)}`)
      return []
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const file = join(this.presetsDir, entry.name)
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8'))
        if (typeof parsed?.id !== 'string' || typeof parsed?.persona !== 'string') {
          throw new Error('缺少 id 或 persona 字段')
        }
        this.cache.set(parsed.id, parsed)
      } catch (error) {
        this.problems.push(`跳过损坏的 preset 文件 ${entry.name}: ${String(error)}`)
      }
    }
    return this.list()
  }

  /** @returns {object[]} 当前缓存的规格，按 id 排序。 */
  list() {
    return [...this.cache.values()].sort((left, right) => left.id.localeCompare(right.id))
  }

  /**
   * @param {string} id preset id。
   * @returns {object | undefined} 规格。
   */
  get(id) {
    return this.cache.get(id)
  }

  /** @returns {boolean} 是否为鱼群自建规格。 */
  has(id) {
    return this.cache.has(id)
  }

  /**
   * 原子写入一条规格。
   * @param {object} spec 归一化规格。
   */
  async write(spec) {
    await this.ensure()
    const file = join(this.presetsDir, `${spec.id}.json`)
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, `${JSON.stringify(spec, null, 2)}\n`, 'utf8')
    await rename(temp, file)
    this.cache.set(spec.id, spec)
  }

  /**
   * 删除一条规格。
   * @param {string} id preset id。
   * @returns {Promise<boolean>} 是否确实删除了文件。
   */
  async remove(id) {
    const file = join(this.presetsDir, `${id}.json`)
    this.cache.delete(id)
    try {
      await rm(file, { force: true })
      return true
    } catch (error) {
      this.problems.push(`删除 ${file} 失败: ${String(error)}`)
      return false
    }
  }
}
