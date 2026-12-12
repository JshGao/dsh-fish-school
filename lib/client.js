/**
 * 鱼群战术 · 浏览器半侧。
 *
 * 两件事：
 * 1. 过滤 DSH preset 列表中的鱼群子代理（保留 fish-commander 入口）；
 * 2. 在插件页的 bundle 配置槽里提供一份只读预览，列出被隐藏的鱼群 preset。
 *
 * 预览使用过滤前的原始列表；Host 侧还会拒绝直接 select，构成双层隔离。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-fish-school',
  factory: (require) => {
    const React = require('react')

    const HIDDEN_PREFIX = 'fish-'
    const COMMANDER = 'fish-commander'
    const isPtcVariant = id => /-ptc(?:-[a-f0-9]{6})?$/.test(String(id))
    const isHidden = id => typeof id === 'string' && id !== COMMANDER && id.startsWith(HIDDEN_PREFIX)

    let allPresets = null
    let clientCtx = null
    let restoreRemoteList = null

    function unwrapResult(value) {
      return value && typeof value === 'object' && value.ok === true && value.value !== undefined ? value.value : value
    }

    function captureRemoteList(ctx) {
      try {
        const namespace = ctx.remote && ctx.remote.agentPresets
        if (!namespace || typeof namespace.list !== 'function') return
        const original = namespace.list.bind(namespace)
        allPresets = original
        const descriptor = Object.getOwnPropertyDescriptor(namespace, 'list')
        if (descriptor !== undefined && descriptor.configurable === false) return
        restoreRemoteList = () => {
          if (descriptor !== undefined) Object.defineProperty(namespace, 'list', descriptor)
          else Reflect.deleteProperty(namespace, 'list')
          restoreRemoteList = null
        }
        Object.defineProperty(namespace, 'list', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: async (...args) => {
            const raw = await original(...args)
            const roster = unwrapResult(raw)
            if (!roster || !Array.isArray(roster.presets)) return raw
            const filtered = { ...roster, presets: roster.presets.filter(row => !isHidden(row.id)) }
            return roster === raw ? filtered : { ...raw, value: filtered }
          },
        })
      } catch {
        // 连接尚未就绪时保持原样；页面首次打开会再尝试捕获。
      }
    }

    function FishPreview() {
      const [state, setState] = React.useState({ loading: true, rows: [], error: '' })
      React.useEffect(() => {
        let alive = true
        let timer
        const load = async () => {
          try {
            if (allPresets === null) captureRemoteList(clientCtx)
            if (allPresets === null) {
              timer = setTimeout(load, 500)
              return
            }
            const roster = unwrapResult(await allPresets())
            const rows = (roster && roster.presets ? roster.presets : [])
              .filter(row => isHidden(row.id) && !isPtcVariant(row.id))
              .sort((a, b) => String(a.id).localeCompare(String(b.id)))
            if (alive) setState({ loading: false, rows, error: '' })
          } catch (error) {
            if (alive) setState({ loading: false, rows: [], error: String(error && error.message ? error.message : error) })
          }
        }
        void load()
        return () => { alive = false; if (timer) clearTimeout(timer) }
      }, [])

      const style = {
        display: 'flex', flexDirection: 'column', gap: '10px',
        fontSize: '13px', lineHeight: '1.55', color: 'var(--dsh-text-secondary, #666)',
      }
      const card = {
        border: '1px solid var(--dsh-border, rgba(127,127,127,.25))',
        borderRadius: '8px', padding: '10px 12px', background: 'var(--dsh-surface, transparent)',
      }
      const title = { fontSize: '14px', fontWeight: 600, color: 'var(--dsh-text-primary, #222)' }
      const muted = { fontSize: '12px', opacity: 0.75 }
      const badge = { fontSize: '11px', padding: '1px 6px', borderRadius: '999px', border: '1px solid currentColor', opacity: 0.75 }

      if (state.loading) return React.createElement('div', { style }, '正在读取鱼群预设…')
      return React.createElement('div', { style },
        React.createElement('div', { style: title }, '鱼群子代理预设'),
        React.createElement('div', { style: muted },
          '这些 preset 由主控创建/使用，不会出现在 DSH 的 preset 选择器中，也不能被用户直接选择。这里只做只读预览；需要调整时请在鱼群会话里让主控用 fish_preset_save 修改。'),
        state.error ? React.createElement('div', { style: { color: '#c0392b' } }, '读取失败：' + state.error) : null,
        !state.error && state.rows.length === 0 ? React.createElement('div', { style: muted }, '还没有鱼群子代理预设。') : null,
        ...state.rows.map(row => React.createElement('div', { key: row.id, style: card },
          React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
            React.createElement('strong', null, row.name || row.id),
            React.createElement('span', { style: muted }, row.id),
            row.broken ? React.createElement('span', { style: badge }, '不可用') : null,
          ),
          row.description ? React.createElement('div', { style: { marginTop: '4px' } }, row.description) : null,
          row.broken ? React.createElement('div', { style: { color: '#c0392b', marginTop: '4px' } }, row.broken) : null,
        )),
      )
    }

    function apply(ctx) {
      clientCtx = ctx
      try {
        document.documentElement.dataset.fishSchoolClient = 'ready'
      } catch { /* 非浏览器环境（测试）忽略 */ }
      captureRemoteList(ctx)
      ctx.effect(() => () => { if (restoreRemoteList) restoreRemoteList() }, 'fish-school.client-list-filter')
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: '@local/dsh-fish-school',
      }, FishPreview))
    }

    return { name: 'fish-school-client', inject: ['slots', 'remote', 'remote.agentPresets'], apply }
  },
})
