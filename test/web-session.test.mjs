import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const anchor = process.env.DSH_TEST_INSTALL

test('DSH Web 新建普通、PTC 和鱼群会话时工具互不影响', { skip: !anchor && '需指定 DSH_TEST_INSTALL' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'fish-web-'))
  const saved = { DSH_HOME: process.env.DSH_HOME, DSH_TELEMETRY_DISABLED: process.env.DSH_TELEMETRY_DISABLED }
  process.env.DSH_HOME = home
  process.env.DSH_TELEMETRY_DISABLED = '1'
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(home, { recursive: true, force: true })
  })

  const dir = join(home, 'profiles', 'web')
  const project = fileURLToPath(new URL('../', import.meta.url))
  const require = createRequire(resolve(anchor))
  const { loadLayeredEnv } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')))
  const { runProfile } = await import(pathToFileURL(join(dirname(resolve(anchor)), 'lib/profile-boot.js')))
  await mkdir(join(dir, 'node_modules', '@local'), { recursive: true })
  await symlink(project, join(dir, 'node_modules', '@local', 'dsh-fish-school'), 'dir')
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true, dependencies: { '@local/dsh-fish-school': 'link:' + project },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@local/dsh-fish-school'] } },
  }))
  const { ctx } = await runProfile({
    profile: 'web', args: ['--no-open', '--host', '127.0.0.1', '--port', '0'],
    patchFiles: [], environment: loadLayeredEnv('fish-web', home),
  })
  try {
    assert(ctx.get('fishSchool'), '鱼群插件应已激活')
    const sessions = []
    for (const preset of [undefined, 'chat', 'ptc', 'fish-commander', 'standard', 'minimal']) {
      const request = preset ? { cwd: home, agentPreset: preset } : { cwd: home }
      const { sessionId, agentPreset } = await ctx.sessionController.create(request)
      const agent = ctx.agents.get(sessionId)
      assert(agent, '新建会话应绑定可用的 agent')
      assert.equal(agentPreset, preset ?? 'standard')
      sessions.push({ agent, preset })
    }
    // 再读一次此前创建的会话，检查后来挂载的预设有没有改变既有会话。
    for (const { agent, preset } of sessions) {
      const entries = ctx.tools.getAll(agent)
      const names = entries.map(entry => entry.name)
      if (preset === 'fish-commander') {
        assert(names.includes('fish_deploy') && names.includes('read'))
        assert(!names.includes('write') && !names.includes('bash'))
      } else {
        assert(!names.some(name => name.startsWith('fish_')))
        if (preset === 'ptc') {
          assert.deepEqual(names, ['run_code'])
          assert.doesNotMatch(entries[0].description, /在 PTC 模式中执行/)
        }
      }
    }
  } finally { await ctx.fiber.dispose() }
})
