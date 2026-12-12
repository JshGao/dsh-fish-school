/**
 * 浏览器半侧的离线测试：验证 preset 列表过滤与插件页预览注册，不需要真实浏览器。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import vm from 'node:vm'

const clientPath = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const packagePath = fileURLToPath(new URL('../package.json', import.meta.url))

test('package.json 声明了浏览器半侧', () => {
  const pkg = JSON.parse(readFileSync(packagePath, 'utf8'))
  assert.equal(pkg.exports['./client'], './lib/client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-api-remotes'))
})

test('客户端半侧过滤鱼群子代理并注册预览页', async () => {
  const React = { createElement() {}, useState() {}, useEffect() {} }
  const registered = []
  let moduleExports
  const window = {
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, '@local/dsh-fish-school')
        moduleExports = factory(spec => {
          if (spec === 'react') return React
          throw new Error('unexpected module ' + spec)
        })
      },
    },
  }
  const previous = globalThis.window
  globalThis.window = window
  try {
    vm.runInThisContext(readFileSync(clientPath, 'utf8'), { filename: clientPath })
    const rows = [
      { id: 'standard', name: '标准' },
      { id: 'fish-commander', name: '鱼群主控' },
      { id: 'fish-scene-builder', name: '场景鱼' },
    ]
    const namespace = { list: async () => ({ ok: true, value: { presets: rows } }) }
    const ctx = {
      effect(fn) { return fn() },
      remote: { agentPresets: namespace },
      slots: {
        inject(name, fn) { assert.equal(name, 'plugins.bundle.config'); fn() },
        register(definition) { registered.push(definition) },
      },
    }
    moduleExports.apply(ctx)
    const roster = await namespace.list()
    assert.deepEqual(roster.value.presets.map(row => row.id), ['standard', 'fish-commander'])
    assert.equal(registered.length, 1)
    assert.equal(registered[0].name, 'plugins.bundle.config')
    assert.equal(registered[0].key, '@local/dsh-fish-school')
  } finally {
    globalThis.window = previous
  }
})
