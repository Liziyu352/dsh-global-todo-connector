/**
 * Client module of the global todo connector — the configuration page.
 *
 * Contract notes that are easy to get wrong (each one fails silently in the
 * host, so they are spelled out here rather than discovered again):
 *
 *  - `__ModuleLoader__.load({ id })` must equal the package name byte for byte;
 *    any other id is dropped with "bundle loaded without registering".
 *  - The settings namespace is the Host entry id from `cordis.patch.yml`
 *    (`global-todo-connector`), not the package name. `configForms.get()`
 *    resolves by entry id.
 *  - A bundle's factory gets exactly one module: `react`. Requiring
 *    `@deepseek-ai/dsh-client-ui-*` is rejected by the module table and takes
 *    the whole section down, so every control below is a plain element.
 *  - `apply(ctx)` on the client side receives no config; the seat switches come
 *    from the synced Host schema via `ctx.get('config')`.
 *  - The config schema lives on the Host (`lib/schema.js`); only its
 *    `.volatile()` fields are editable, and every edit is a path op
 *    (`{op:'set', path:['hub','url'], value}`) applied by the host form.
 */
;(function () {
  'use strict'

  const PACKAGE_NAME = 'dsh-global-todo-connector'
  const ENTRY_ID = 'global-todo-connector'

  window.__ModuleLoader__.load({
    id: PACKAGE_NAME,
    factory: function (require) {
      const React = require('react')
      const h = React.createElement

      // -- text ----------------------------------------------------------
      //
      // The host ships its own dictionaries; ours ride along so the section
      // reads correctly in both locales without claiming a locale namespace
      // (a duplicate (ns, locale) registration throws).
      const DICTIONARIES = {
        zh: {
          title: '全局待办连接器',
          summary: '用 YAML 连接器把全局待办同步到外部系统。连接器文件由 dsh_connector_* 工具管理。',
          unavailable: '配置暂不可用：宿主没有提供这个插件的配置表单（可能未启用，或配置结构声明失败）。',
          seatGuard: '三个入口都被关掉了，已强制打开这一处，避免配置页无处可进。',
          fieldStorePath: '待办文件路径',
          fieldDataDir: '数据目录',
          fieldHubUrl: 'Hub 地址',
          fieldHubInstance: '本实例标识',
          fieldHubTimeout: 'Hub 超时（毫秒）',
          fieldFileProxy: '待办读写方式',
          fieldTools: '注册 dsh_connector_* 工具',
          fieldRoutes: '注册 HTTP 路由',
          fieldSchedule: '启用定时同步',
          fieldSettingsPage: '在设置页显示配置',
          fieldDetailPage: '在插件详情页显示配置',
          fieldSidebarTab: '在左侧标签栏显示配置',
          hintStorePath: '留空使用默认位置（$DSH_HOME/global-todo/todos.json）。',
          hintDataDir: '连接器 YAML 与同步状态目录，留空使用默认位置。',
          hintHubUrl: '可选。多个 Harness 共享连接器配置时才需要。',
          hintHubInstance: '留空自动生成（主机名/进程号）。',
          hintHubTimeout: '单次 hub 请求的超时时间。',
          hintFileProxy: '留空=直接读写本地文件；填 hub=经 hub 的 file-manager 代理（实验性）。',
          hintTools: '关掉后模型看不到 dsh_connector_* 工具，连接器只能手工编辑。',
          hintRoutes: '关掉后本插件的 HTTP 接口与同步面板都会失效。',
          hintSchedule: '关掉后所有连接器都只在手动触发时运行。',
          hintSettingsPage: '左下角设置页里的这一页。三个入口至少保留一个。',
          hintDetailPage: '插件管理里那一行展开后的配置页。',
          hintSidebarTab: '左侧图标栏新增一个标签页。',
          token: 'Hub 访问令牌',
          tokenHint: '只写：留空=不改动，已存的值不会被读回。',
          tokenPlaceholder: '未设置时留空',
          reset: '还原',
          overridden: '已覆盖',
          invalidNumber: '需要一个数字',
          saveRejected: '宿主拒绝了这次修改（配置可能已被别处改过，刷新后重试）。',
          saveFailed: '保存失败',
          saving: '保存中…',
          syncTitle: '同步',
          syncHint: '立刻推/拉一次。定时同步由每个连接器自己的 schedule 决定。',
          syncAll: '全部同步',
          syncNoConnectors: '还没有连接器。用 dsh_connector_scaffold 生成一个，改完写回即可。',
          syncBusy: '同步中…',
          syncFailed: '同步失败：',
          syncDisabled: '已停用',
          syncNext: '下次',
          syncNever: '没有定时',
          syncNoChange: '没有变化',
          syncRefresh: '刷新',
          syncDormant: '宿主里没有安装 dsh-global-todo，本插件当前不启用',
          syncUnknown: '读不到连接器列表',
        },
        en: {
          title: 'Global Todo Connector',
          summary: 'Sync the global todo list to external systems through YAML connectors. Connector files are managed by the dsh_connector_* tools.',
          unavailable: 'Configuration is unavailable: the host exposes no form for this plugin (it may be disabled, or the config schema failed to resolve).',
          seatGuard: 'All three seats were switched off, so this one was forced on — otherwise the page would be unreachable.',
          fieldStorePath: 'Todo file path',
          fieldDataDir: 'Data directory',
          fieldHubUrl: 'Hub URL',
          fieldHubInstance: 'Instance id',
          fieldHubTimeout: 'Hub timeout (ms)',
          fieldFileProxy: 'Todo read/write mode',
          fieldTools: 'Register dsh_connector_* tools',
          fieldRoutes: 'Register HTTP routes',
          fieldSchedule: 'Enable scheduled sync',
          fieldSettingsPage: 'Show settings page',
          fieldDetailPage: 'Show on the plugin detail page',
          fieldSidebarTab: 'Show as a sidebar tab',
          hintStorePath: 'Empty means the default location ($DSH_HOME/global-todo/todos.json).',
          hintDataDir: 'Connector YAML and sync state; empty means the default location.',
          hintHubUrl: 'Optional. Only needed when several Harnesses share connector definitions.',
          hintHubInstance: 'Empty means generated (hostname/pid).',
          hintHubTimeout: 'Timeout of a single hub request.',
          hintFileProxy: 'Empty means read/write the local file directly; "hub" routes it through the hub file-manager proxy (experimental).',
          hintTools: 'Switch off and the model no longer sees the dsh_connector_* tools.',
          hintRoutes: 'Switch off and this plugin loses its HTTP surface, including the sync panel.',
          hintSchedule: 'Switch off and every connector only runs when triggered by hand.',
          hintSettingsPage: 'This page inside the settings panel. Keep at least one seat on.',
          hintDetailPage: 'The configure control on the plugin row in the plugin manager.',
          hintSidebarTab: 'Adds a tab to the left icon bar.',
          token: 'Hub access token',
          tokenHint: 'Write-only: leave empty to keep the stored value; it is never read back.',
          tokenPlaceholder: 'Leave empty unless setting one',
          reset: 'Reset',
          overridden: 'Overridden',
          invalidNumber: 'A number is required',
          saveRejected: 'The host rejected the change (the configuration may have moved on; refresh and retry).',
          saveFailed: 'Save failed',
          saving: 'Saving…',
          syncTitle: 'Sync',
          syncHint: 'Push and pull once, now. Recurring runs follow each connector’s own schedule.',
          syncAll: 'Sync all',
          syncNoConnectors: 'No connectors yet. Generate one with dsh_connector_scaffold, edit it, then write it back.',
          syncBusy: 'Syncing…',
          syncFailed: 'Sync failed: ',
          syncDisabled: 'Disabled',
          syncNext: 'Next',
          syncNever: 'No timer',
          syncNoChange: 'no changes',
          syncRefresh: 'Refresh',
          syncDormant: 'dsh-global-todo is not installed on this host, so this plugin stays dormant',
          syncUnknown: 'Cannot read the connector list',
        },
      }

      function translate(locale, key) {
        const table = DICTIONARIES[locale] ?? DICTIONARIES.en
        return table[key] ?? DICTIONARIES.en[key] ?? key
      }

      /** Accepts either a seat translate function or a locale tag. */
      function translatorFor(seat) {
        if (typeof seat === 'function') return seat
        return (key) => translate(seat, key)
      }

      // -- fields --------------------------------------------------------

      const FIELDS = [
        { path: ['storePath'], kind: 'text', label: 'fieldStorePath', hint: 'hintStorePath' },
        { path: ['dataDir'], kind: 'text', label: 'fieldDataDir', hint: 'hintDataDir' },
        { path: ['hub', 'url'], kind: 'text', label: 'fieldHubUrl', hint: 'hintHubUrl', placeholder: 'http://127.0.0.1:8765' },
        { path: ['hub', 'instance'], kind: 'text', label: 'fieldHubInstance', hint: 'hintHubInstance' },
        { path: ['hub', 'timeoutMs'], kind: 'number', label: 'fieldHubTimeout', hint: 'hintHubTimeout' },
        { path: ['fileProxy'], kind: 'text', label: 'fieldFileProxy', hint: 'hintFileProxy' },
        { path: ['tools'], kind: 'boolean', label: 'fieldTools', hint: 'hintTools' },
        { path: ['routes'], kind: 'boolean', label: 'fieldRoutes', hint: 'hintRoutes' },
        { path: ['schedule'], kind: 'boolean', label: 'fieldSchedule', hint: 'hintSchedule' },
        { path: ['settingsPage'], kind: 'boolean', label: 'fieldSettingsPage', hint: 'hintSettingsPage' },
        { path: ['detailPage'], kind: 'boolean', label: 'fieldDetailPage', hint: 'hintDetailPage' },
        { path: ['sidebarTab'], kind: 'boolean', label: 'fieldSidebarTab', hint: 'hintSidebarTab' },
      ]

      const SEAT_FLAGS = ['settingsPage', 'detailPage', 'sidebarTab']
      const SEAT_DEFAULTS = { settingsPage: true, detailPage: false, sidebarTab: false }
      const TOKEN_PATH = ['hub', 'token']

      const keyOf = (path) => path.join('.')
      const valueAt = (root, path) => {
        let node = root
        for (const key of path) {
          if (node === undefined || node === null) return undefined
          node = node[key]
        }
        return node
      }

      // -- minimal store -------------------------------------------------
      //
      // The host's snapshot store package is off limits (see the header), and
      // `useSyncExternalStore` needs a cached snapshot; a tiny subscribe/notify
      // pair keeps both requirements without a dependency.

      function createStore(initial) {
        let state = initial
        const listeners = new Set()
        return {
          getSnapshot: () => state,
          subscribe(listener) {
            listeners.add(listener)
            return () => { listeners.delete(listener) }
          },
          update(mutator) {
            const next = mutator(state)
            state = next === undefined ? state : next
            for (const listener of Array.from(listeners)) listener()
            return state
          },
        }
      }

      /** Subscribe a component to a controller whose projection is memoized. */
      function useController(controller) {
        const [view, setView] = React.useState(() => controller.projection())
        React.useEffect(() => {
          setView(() => controller.projection())
          return controller.store.subscribe(() => setView(() => controller.projection()))
        }, [controller])
        return view
      }

      // -- styles --------------------------------------------------------
      //
      // The host's own tokens, with literal fallbacks so the page still looks
      // sane when a token is renamed.

      const styles = {
        section: { display: 'flex', flexDirection: 'column', gap: 14, padding: '4px 0 18px' },
        card: {
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.25))',
          borderRadius: 8,
          padding: '10px 12px',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
        },
        groupTitle: { fontWeight: 600, fontSize: 13, paddingBottom: 6 },
        row: { padding: '7px 0', borderTop: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.14))' },
        rowFirst: { padding: '2px 0 7px' },
        rowHead: { display: 'flex', alignItems: 'center', gap: 8 },
        label: { fontSize: 13 },
        hint: { fontSize: 12, opacity: 0.68, paddingTop: 3, lineHeight: 1.45 },
        input: {
          marginLeft: 'auto',
          width: 260,
          maxWidth: '55%',
          padding: '3px 7px',
          font: 'inherit',
          fontSize: 12,
          color: 'inherit',
          background: 'transparent',
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
          borderRadius: 6,
        },
        invalidInput: { borderColor: 'var(--dsw-alias-label-error, #d43)' },
        error: { fontSize: 12, color: 'var(--dsw-alias-label-error, #d43)', paddingTop: 3 },
        meta: { fontSize: 11, opacity: 0.6, paddingTop: 3 },
        linkButton: {
          marginLeft: 8,
          padding: 0,
          border: 'none',
          background: 'transparent',
          color: 'var(--dsw-alias-brand-primary, #247bbf)',
          font: 'inherit',
          fontSize: 11,
          cursor: 'pointer',
        },
        button: {
          padding: '3px 10px',
          borderRadius: 6,
          border: '1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.35))',
          background: 'transparent',
          color: 'inherit',
          font: 'inherit',
          fontSize: 12,
          cursor: 'pointer',
        },
        buttonDisabled: { opacity: 0.5, cursor: 'default' },
        syncRow: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0' },
        syncName: { fontWeight: 500 },
        syncMeta: { fontSize: 12, opacity: 0.65 },
        spacer: { marginLeft: 'auto' },
        switchTrack: (on) => ({
          marginLeft: 'auto',
          width: 34,
          height: 19,
          borderRadius: 10,
          padding: 2,
          boxSizing: 'border-box',
          cursor: 'pointer',
          border: 'none',
          background: on ? 'var(--dsw-alias-brand-primary, #247bbf)' : 'rgba(128,128,128,0.35)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: on ? 'flex-end' : 'flex-start',
          transition: 'background 120ms',
        }),
        switchKnob: {
          width: 15,
          height: 15,
          borderRadius: '50%',
          background: '#fff',
          boxShadow: '0 1px 2px rgba(0,0,0,0.25)',
        },
      }

      // -- form controller ----------------------------------------------

      /**
       * Reads the host form and turns each control into one settings path op.
       *
       * The three outcomes of `mutate` are kept apart on purpose: `true` is a
       * write, `false` is a refusal (revision fence / volatile check — the value
       * did NOT change), and a throw is a transport failure. Treating `false` as
       * success is the classic "saves nothing but says nothing" bug.
       */
      function createFormController(form, t) {
        const store = createStore({ saving: false, failed: '' })

        if (form !== undefined && typeof form.subscribe === 'function') {
          form.subscribe(() => store.update((state) => ({ ...state })))
        }

        let cachedView = null
        let cachedForm = null
        let cachedState = null

        const projection = () => {
          const state = store.getSnapshot()
          const snapshot = form === undefined ? undefined : form.getSnapshot()
          if (cachedView !== null && cachedForm === snapshot && cachedState === state) return cachedView

          const available = snapshot !== undefined && snapshot.status === 'ready'
          const writable = available && snapshot.writable === true
          const value = snapshot?.value ?? {}
          const base = snapshot?.base ?? {}
          const user = snapshot?.user ?? {}

          const fields = FIELDS.map((field) => {
            const current = valueAt(value, field.path)
            const mine = valueAt(user, field.path)
            const theirs = valueAt(base, field.path)
            return {
              field,
              key: keyOf(field.path),
              label: field.label,
              hint: field.hint,
              kind: field.kind,
              placeholder: field.placeholder ?? '',
              value: current,
              overridden: mine !== undefined && JSON.stringify(mine) !== JSON.stringify(theirs),
            }
          })

          cachedView = { available, writable, fields, saving: state.saving, failed: state.failed, revision: snapshot?.revision, t }
          cachedForm = snapshot
          cachedState = state
          return cachedView
        }

        const run = async (ops) => {
          if (form === undefined || typeof form.mutate !== 'function' || ops.length === 0) return false
          store.update((state) => ({ saving: true, failed: '' }))
          let outcome
          let failure = ''
          try {
            outcome = await form.mutate(ops)
            if (outcome === false) failure = t('saveRejected')
          } catch (error) {
            failure = `${t('saveFailed')}: ${error?.message ?? String(error)}`
          }
          store.update((state) => ({ saving: false, failed: failure }))
          return failure === ''
        }

        const setValue = (path, value) => {
          // The token is a write-only secret: an empty write would clear it, and
          // nothing in the UI can show what was there. Refuse it at the lowest
          // level so no future control can lose the secret by accident.
          if (path.length === TOKEN_PATH.length && path.every((key, index) => key === TOKEN_PATH[index])) {
            if (typeof value !== 'string' || value.trim() === '') return Promise.resolve(false)
          }
          return run([{ op: 'set', path, value }])
        }
        const clearValue = (path) => run([{ op: 'unset', path }])

        return {
          store,
          projection,
          actions: { setValue, clearValue, reset: clearValue },
        }
      }

      // -- sync controller ----------------------------------------------
      //
      // Separate from the form: this answers "is it working right now" and must
      // not make the configuration look dirty. It talks to the plugin's own
      // read-only HTTP surface, so it works even when the host settings service
      // is unavailable.

      const API_BASE = '/api/global-todo-connector'

      async function apiCall(path, init, t) {
        const response = await fetch(`${API_BASE}${path}`, {
          credentials: 'same-origin',
          ...init,
          headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
        })
        const payload = await response.json().catch(() => null)
        if (payload === null || typeof payload !== 'object') {
          // A 404 here is the plugin being dormant rather than a bug: the HTTP
          // surface is registered only when dsh-global-todo is present, so an
          // uninstalled companion looks exactly like a missing route. Say so,
          // otherwise the panel reports a bare "HTTP 404" that reads as broken.
          const dormant = response.status === 404
          // `t` is optional so a caller without locale still gets a usable
          // message rather than a TypeError on top of the original failure.
          const error = new Error(dormant && typeof t === 'function' ? t('syncDormant') : `HTTP ${response.status}`)
          error.reason = dormant ? 'dormant' : 'http'
          throw error
        }
        if (payload.ok === false) {
          const error = new Error(payload.error ?? `HTTP ${response.status}`)
          error.reason = payload.reason
          throw error
        }
        return payload.data
      }

      function formatWhen(at, t) {
        if (typeof at !== 'number' || !Number.isFinite(at)) return t('syncNever')
        const date = new Date(at)
        const now = new Date()
        const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
        const sameDay = date.getFullYear() === now.getFullYear()
          && date.getMonth() === now.getMonth()
          && date.getDate() === now.getDate()
        if (sameDay) return time
        return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${time}`
      }

      function summarizeReport(report, t) {
        if (report === undefined || report === null) return ''
        const bits = []
        if (report.created) bits.push(`+${report.created}`)
        if (report.updated) bits.push(`~${report.updated}`)
        if (report.pushed) bits.push(`↑${report.pushed}`)
        if (report.conflicts) bits.push(`!${report.conflicts}`)
        if (report.unlinked) bits.push(`−${report.unlinked}`)
        return bits.length > 0 ? bits.join(' ') : t('syncNoChange')
      }

      function createSyncController(t) {
        const store = createStore({
          loading: false,
          connectors: [],
          running: '',
          results: {},
          error: '',
          loadError: '',
        })

        const refresh = async () => {
          store.update((state) => ({ ...state, loading: true }))
          try {
            const data = await apiCall('/connectors', { method: 'GET' }, t)
            const list = Array.isArray(data?.connectors) ? data.connectors : []
            store.update((state) => ({
              ...state,
              loading: false,
              loadError: '',
              connectors: list.map((item) => ({
                name: item.name,
                label: item.label || item.name,
                enabled: item.enabled === true,
                direction: item.direction ?? '',
                scheduleLabel: item.scheduleLabel ?? '',
                nextRunAt: typeof item.nextRunAt === 'number' ? item.nextRunAt : null,
                ok: item.ok !== false,
              })),
            }))
          } catch (error) {
            store.update((state) => ({ ...state, loading: false, loadError: error?.message ?? String(error) }))
          }
        }

        const settle = async (name, call) => {
          store.update((state) => ({ ...state, running: name, error: '' }))
          try {
            await call()
          } catch (error) {
            store.update((state) => ({ ...state, error: `${name}: ${error?.message ?? String(error)}` }))
          } finally {
            store.update((state) => ({ ...state, running: '' }))
          }
          await refresh()
        }

        const runOne = (name) => settle(name, async () => {
          const data = await apiCall('/sync', { method: 'POST', body: JSON.stringify({ name }) }, t)
          store.update((state) => ({ ...state, results: { ...state.results, [name]: data?.report ?? null } }))
        })

        const runAll = () => settle('*', async () => {
          const data = await apiCall('/sync', { method: 'POST', body: JSON.stringify({}) }, t)
          const results = Array.isArray(data?.results) ? data.results : []
          store.update((state) => {
            const merged = { ...state.results }
            for (const item of results) {
              merged[item.connector] = item.ok === true ? item.report : { failed: true, error: item.error }
            }
            const failed = typeof data?.failed === 'number' ? data.failed : 0
            return { ...state, results: merged, error: failed > 0 ? `${failed} ✕` : '' }
          })
        })

        let cached = null
        let cachedState = null
        const projection = () => {
          const state = store.getSnapshot()
          if (cached !== null && cachedState === state) return cached
          cachedState = state
          cached = {
            t,
            loading: state.loading,
            running: state.running,
            // The list error outranks the run error: without the list, the
            // per-connector results below are stale anyway.
            error: state.loadError !== '' ? state.loadError : state.error,
            connectors: state.connectors.map((item) => ({
              ...item,
              when: formatWhen(item.nextRunAt, t),
              result: summarizeReport(state.results[item.name], t),
            })),
            anyEnabled: state.connectors.some((item) => item.enabled && item.ok),
          }
          return cached
        }

        void refresh()
        return { store, projection, actions: { refresh, runOne, runAll } }
      }

      // -- controls ------------------------------------------------------
      //
      // No component takes a prop literally named `key`: React consumes it, so
      // `form.set(props.key, …)` would quietly write `undefined`.

      function FieldShell(props) {
        const t = props.t
        const kind = props.kind
        const path = props.path
        const current = props.value
        const asText = current === undefined || current === null ? '' : String(current)
        const [draft, setDraft] = React.useState(asText)
        const [editing, setEditing] = React.useState(false)
        const [problem, setProblem] = React.useState('')

        // Follow the stored value unless the user is mid-edit.
        React.useEffect(() => {
          if (!editing) setDraft(asText)
        }, [asText, editing])

        const commit = (text) => {
          const trimmed = text.trim()
          if (kind === 'number') {
            if (trimmed === '') { void props.onCommit(path, undefined); return }
            const parsed = Number(trimmed)
            if (!Number.isFinite(parsed)) { setProblem(t('invalidNumber')); return }
            setProblem('')
            void props.onCommit(path, parsed)
            return
          }
          setProblem('')
          void props.onCommit(path, trimmed === '' ? undefined : trimmed)
        }

        const inputProps = {
          type: kind === 'password' ? 'password' : 'text',
          value: draft,
          placeholder: props.placeholder,
          disabled: props.disabled === true,
          autoComplete: kind === 'password' ? 'new-password' : 'off',
          spellCheck: false,
          style: problem === '' ? styles.input : { ...styles.input, ...styles.invalidInput },
          onChange: (event) => { setEditing(true); setDraft(event.target.value) },
          onBlur: () => {
            setEditing(false)
            if (draft !== asText) commit(draft)
          },
          onKeyDown: (event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            event.currentTarget.blur()
          },
        }
        if (kind === 'number') inputProps.inputMode = 'numeric'

        return h('div', { style: props.first === true ? styles.rowFirst : styles.row },
          h('div', { style: styles.rowHead },
            h('label', { style: styles.label, htmlFor: props.domId }, t(props.label)),
            h('input', { ...inputProps, id: props.domId }),
            props.overridden === true
              ? h('button', { type: 'button', style: styles.linkButton, onClick: () => props.onReset(path) }, t('reset'))
              : null,
          ),
          h('div', { style: styles.hint }, t(props.hint)),
          problem !== '' ? h('div', { style: styles.error }, problem) : null,
        )
      }

      function ToggleShell(props) {
        const t = props.t
        const checked = props.value === true
        return h('div', { style: props.first === true ? styles.rowFirst : styles.row },
          h('div', { style: styles.rowHead },
            h('span', { style: styles.label }, t(props.label)),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': checked,
              'aria-label': t(props.label),
              disabled: props.disabled === true,
              style: styles.switchTrack(checked),
              onClick: () => props.onCommit(props.path, !checked),
            }, h('span', { style: styles.switchKnob })),
            props.overridden === true
              ? h('button', { type: 'button', style: styles.linkButton, onClick: () => props.onReset(props.path) }, t('reset'))
              : null,
          ),
          h('div', { style: styles.hint }, t(props.hint)),
        )
      }

      function TokenField(props) {
        const t = props.t
        const [draft, setDraft] = React.useState('')
        return h('div', { style: styles.row },
          h('div', { style: styles.rowHead },
            h('label', { style: styles.label, htmlFor: `${ENTRY_ID}-token` }, t('token')),
            h('input', {
              id: `${ENTRY_ID}-token`,
              type: 'password',
              value: draft,
              placeholder: t('tokenPlaceholder'),
              autoComplete: 'new-password',
              spellCheck: false,
              disabled: props.disabled === true,
              style: styles.input,
              onChange: (event) => setDraft(event.target.value),
              onBlur: () => {
                const next = draft.trim()
                if (next === '') return
                setDraft('')
                void props.onCommit(TOKEN_PATH, next)
              },
              onKeyDown: (event) => {
                if (event.key !== 'Enter') return
                event.preventDefault()
                event.currentTarget.blur()
              },
            }),
          ),
          h('div', { style: styles.hint }, t('tokenHint')),
        )
      }

      // -- sync panel ----------------------------------------------------

      function SyncPanel(props) {
        const view = props.view
        const t = view.t
        const actions = props.actions
        const busy = view.running !== ''

        const rows = view.connectors.map((item) => {
          const rowBusy = view.running === item.name || view.running === '*'
          return h('div', { key: item.name, style: styles.syncRow },
            h('span', { style: styles.syncName }, item.label),
            h('span', { style: styles.syncMeta }, item.direction),
            h('span', { style: styles.syncMeta },
              item.enabled
                ? `${t('syncNext')} ${item.when}${item.scheduleLabel !== '' ? ` · ${item.scheduleLabel}` : ''}`
                : t('syncDisabled')),
            item.result !== '' ? h('span', { style: { ...styles.syncMeta, ...styles.spacer } }, item.result) : h('span', { style: styles.spacer }),
            h('button', {
              type: 'button',
              disabled: rowBusy || !item.ok,
              style: rowBusy || !item.ok ? { ...styles.button, ...styles.buttonDisabled } : styles.button,
              onClick: () => actions.runOne(item.name),
            }, rowBusy ? t('syncBusy') : t('syncTitle')),
          )
        })

        return h('div', { style: styles.card },
          h('div', { style: styles.rowHead },
            h('span', { style: styles.groupTitle }, t('syncTitle')),
            h('span', { style: styles.syncMeta }, t('syncHint')),
            h('span', { style: styles.spacer }),
            h('button', {
              type: 'button',
              disabled: busy || !view.anyEnabled,
              style: busy || !view.anyEnabled ? { ...styles.button, ...styles.buttonDisabled } : styles.button,
              onClick: () => actions.runAll(),
            }, busy ? t('syncBusy') : t('syncAll')),
          ),
          view.error !== '' ? h('div', { style: styles.error }, `${t('syncFailed')}${view.error}`) : null,
          rows.length > 0 ? rows : h('div', { style: styles.syncMeta }, t('syncNoConnectors')),
        )
      }

      // -- the section ---------------------------------------------------

      function ConfigSection(props) {
        const t = translatorFor(props.t)
        const formView = useController(props.forms)
        const syncView = useController(props.sync)
        const actions = props.actions

        if (!formView.available) {
          return h('div', { style: { ...styles.hint, padding: '8px 0' } }, t('unavailable'))
        }

        const disabled = !formView.writable || formView.saving
        const rows = formView.fields.map((item, index) => {
          const shared = {
            key: item.key,
            t,
            label: item.label,
            hint: item.hint,
            path: item.field.path,
            value: item.value,
            overridden: item.overridden,
            disabled,
            first: index === 0,
            placeholder: item.placeholder,
            domId: `${ENTRY_ID}-${item.key}`,
            onCommit: actions.setValue,
            onReset: actions.reset,
          }
          if (item.kind === 'boolean') return h(ToggleShell, shared)
          return h(FieldShell, shared)
        })

        return h('div', { style: styles.section },
          h('div', { style: styles.hint }, t('summary')),
          props.guard === true ? h('div', { style: styles.meta }, t('seatGuard')) : null,
          formView.failed !== '' ? h('div', { style: styles.error }, formView.failed) : null,
          h('div', { style: styles.card },
            h('div', { style: styles.groupTitle }, t('title')),
            rows,
            h(TokenField, { t, disabled, onCommit: actions.setValue }),
          ),
          h(SyncPanel, { view: syncView, actions: props.syncActions }),
        )
      }

      /** The plugin detail page renders a one-line summary collapsed. */
      function ConfigRow(props) {
        const t = translatorFor(props.t)
        const formView = useController(props.forms)
        if (props.view === 'summary') {
          return h('span', { style: styles.syncMeta },
            formView.available ? t('summary') : t('unavailable'))
        }
        return h(ConfigSection, { ...props, t })
      }

      function PanelPage(props) {
        const t = translatorFor(props.t)
        return h('div', { style: { padding: 16, maxWidth: 620, margin: '0 auto' } },
          h(ConfigSection, { ...props, t }))
      }

      function PanelIcon(props) {
        const size = props.size ?? 20
        return h('svg', {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
          h('rect', { x: 3, y: 4, width: 9, height: 16, rx: 2 }),
          h('path', { d: 'M5.6 8.6l1.1 1.1 1.9-2.3' }),
          h('path', { d: 'M5.6 13.6l1.1 1.1 1.9-2.3' }),
          h('path', { d: 'M12.5 12h2.5', strokeDasharray: '2 2' }),
          h('circle', { cx: 18, cy: 12, r: 3 }),
        )
      }

      // -- seats ---------------------------------------------------------

      /** A synced config field arrives as {get, subscribe} or as a plain value. */
      function readFlag(synced, name) {
        if (synced === undefined || synced === null) return SEAT_DEFAULTS[name]
        let value
        try {
          const ref = synced[name]
          value = ref !== undefined && typeof ref.get === 'function' ? ref.get() : ref
        } catch {
          return SEAT_DEFAULTS[name]
        }
        return typeof value === 'boolean' ? value : SEAT_DEFAULTS[name]
      }

      /**
       * Turning every seat off would leave the page with no entry point at all
       * (the switches live inside the page they hide). One seat is forced back
       * on instead, and the section says so.
       */
      function resolveSeats(synced) {
        const flags = {}
        for (const name of SEAT_FLAGS) flags[name] = readFlag(synced, name)
        const anyOn = SEAT_FLAGS.some((name) => flags[name] === true)
        return { flags: anyOn ? flags : { ...flags, settingsPage: true }, guard: anyOn !== true }
      }

      /** `whileServed` exists in the host; the headless checker only has get(). */
      function whenServed(forms, register) {
        if (forms !== undefined && typeof forms.whileServed === 'function') {
          return forms.whileServed([ENTRY_ID], register)
        }
        return register()
      }

      function apply(ctx) {
        // `configForms` is declared in this module's `inject`, so Cordis only
        // calls `apply` once it exists. Reading it through `ctx.get()` without
        // declaring it was the bug: apply ran first, saw undefined, returned,
        // and the page never appeared — with no error anywhere.
        const forms = ctx.configForms ?? (ctx.get === undefined ? undefined : ctx.get('configForms'))
        if (forms === undefined || typeof forms.get !== 'function') return

        const form = forms.get(ENTRY_ID)
        const synced = ctx.get === undefined ? undefined : ctx.get('config')
        const resolved = synced !== undefined && typeof synced.resolveConfigByPackage === 'function'
          ? synced.resolveConfigByPackage(PACKAGE_NAME)
          : undefined

        // `ctx.locale` is the service instance the framework puts on the context
        // (official client modules read it that way); `ctx.get('locale')` is the
        // equivalent lookup when the instance is not pre-bound.
        const localeService = ctx.locale ?? (ctx.get === undefined ? undefined : ctx.get('locale'))
        const locale = () => {
          try {
            return localeService?.getSnapshot?.().active ?? 'en'
          } catch {
            return 'en'
          }
        }
        const t = (key) => translate(locale(), key)

        const formController = createFormController(form, t)
        const syncController = createSyncController(t)

        const injectFace = () => ({
          forms: formController,
          sync: syncController,
          actions: formController.actions,
          syncActions: syncController.actions,
          t: (key) => translate(locale(), key),
        })

        ctx.effect(() => {
          let disposers = []
          const deactivate = () => {
            for (const dispose of disposers) {
              try { dispose?.() } catch { /* a stale disposer must not block the rest */ }
            }
            disposers = []
          }

          const activate = () => {
            deactivate()
            const { flags, guard } = resolveSeats(resolved)
            const face = injectFace

            if (flags.settingsPage) {
              disposers.push(ctx.slots.inject('settings.section', () => ctx.slots.register({
                name: 'settings.section',
                id: ENTRY_ID,
                order: 62,
                label: () => t('title'),
                inject: () => ({ ...face(), guard }),
              }, ConfigSection)) ?? (() => {}))
            }

            if (flags.detailPage) {
              disposers.push(ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
                name: 'plugins.row.config',
                key: `${PACKAGE_NAME}#${ENTRY_ID}`,
                inject: face,
              }, ConfigRow)) ?? (() => {}))
            }

            if (flags.sidebarTab) {
              disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
                name: 'main',
                key: ENTRY_ID,
                inject: face,
              }, PanelPage)) ?? (() => {}))
              disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
                name: 'sidebar.panellist',
                id: ENTRY_ID,
                order: 40,
                label: () => t('title'),
                inject: () => ({}),
              }, PanelIcon)) ?? (() => {}))
            }
          }

          const stop = whenServed(forms, activate)

          // Seat switches are volatile fields: flip one and the seats follow
          // without a reload.
          const unsubscribes = []
          for (const name of SEAT_FLAGS) {
            const ref = resolved === undefined ? undefined : resolved[name]
            if (ref !== undefined && typeof ref.subscribe === 'function') {
              try { unsubscribes.push(ref.subscribe(activate)) } catch { /* optional */ }
            }
          }

          return () => {
            for (const unsubscribe of unsubscribes) {
              try { unsubscribe?.() } catch { /* ignore */ }
            }
            if (typeof stop === 'function') {
              try { stop() } catch { /* ignore */ }
            }
            deactivate()
          }
        }, `${ENTRY_ID}: configuration page`)
      }

      // `inject` gates `apply`: listing `configForms` is what makes Cordis wait
      // for the settings transport instead of racing it.
      return { name: 'dsh-global-todo-connector-client', inject: ['slots', 'locale', 'configForms'], apply }
    },
  })
})()
