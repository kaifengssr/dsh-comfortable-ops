/**
 * Client half of 更舒服的操作.
 *
 * The Client is intentionally dependency-light: only React and the existing DSH
 * slot/context-menu services are used. The local RPC server of the Host half
 * carries settings, session actions and tool-call state.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-comfortable-ops-ghostfix',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch {}

    const UPDATE_LABELS = new Set([
      '新版本', 'Update', 'New version', 'Update available',
      '更新', 'Actualizar', 'Mise à jour', 'Aktualisieren', 'Обновить', 'Atualizar',
    ])
    const MODE_OPTIONS = [
      { value: 1, label: '一档：关闭（保持默认）', hint: '不做任何防删除干预。' },
      { value: 2, label: '二档 A：思考链自检', hint: '只通过提示词要求 Agent 在删除前自行思考；不拦截工具。' },
      { value: 3, label: '二档 B：工具拦截 + Agent 自证', hint: '绿色直接删；红色/黄色需要 Agent 自检后再次调用并传入 safe: true。删除文件夹时会检查里面每个子项；可用校验工具预先逐个标绿。' },
      { value: 4, label: '三档：工具拦截 + 用户确认', hint: '绿色直接删；红色/黄色需要你确认。Agent 在较宽松档位自证的绿色，切到本档会重新变黄并需要你确认；删除文件夹时同样检查子项。' },
    ]
    const COLOR_NAMES = { red: '红', yellow: '黄', green: '绿' }
    const S = {
      card: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        padding: 16,
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        marginBottom: 16,
      },
      title: { margin: '0 0 8px', fontSize: 16, fontWeight: 600 },
      hint: { margin: '4px 0 0', color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.65 },
      row: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 10 },
      button: {
        cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)', borderRadius: 8, padding: '6px 12px', fontSize: 13,
      },
      primary: {
        cursor: 'pointer', border: '1px solid var(--dsw-alias-brand-primary)', background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-label-primary-foreground, #fff)', borderRadius: 8, padding: '6px 12px', fontSize: 13,
      },
      danger: {
        cursor: 'pointer', border: '1px solid var(--dsw-alias-state-error-primary)', background: 'var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-label-primary-foreground, #fff)', borderRadius: 8, padding: '6px 12px', fontSize: 13,
      },
      backdrop: {
        position: 'fixed', inset: 0, zIndex: 100000, display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'var(--dsw-alias-bg-mask-1)', padding: 20, pointerEvents: 'auto',
      },
      modal: {
        width: 'min(560px, 100%)', maxHeight: '80vh', overflow: 'auto', borderRadius: 14,
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-overlay)',
        color: 'var(--dsw-alias-label-primary)', boxShadow: '0 18px 60px var(--dsw-alias-bg-mask-3)', padding: 20,
      },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12, wordBreak: 'break-all' },
      page: { height: '100%', overflow: 'auto', padding: 'calc(28px + var(--dsh-frame-top-clearance, 0px)) 24px 56px', color: 'var(--dsw-alias-label-primary)' },
      pageInner: { maxWidth: 820, margin: '0 auto' },
    }

    let clientConnection = null

    async function api(method, path, body, signal) {
      if (!clientConnection?.rpc?.call) {
        throw new Error('无法连接 DSH 插件通道。请刷新页面或重启 DSH。')
      }
      let result
      try {
        result = await clientConnection.rpc.call(
          '/comfortable-ops',
          'call',
          { method, path, body },
          signal,
        )
      } catch (error) {
        throw new Error(`调用插件服务失败：${error instanceof Error ? error.message : String(error)}`)
      }
      if (!result.ok) {
        throw new Error(result.error?.message || '插件服务调用失败')
      }
      const data = result.value
      if (data?.ok === false) throw new Error(data.error || '插件服务返回错误')
      return data
    }

    function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }
    function messageOf(error) { return error instanceof Error ? error.message : String(error) }

    function currentSessionId(ctx) {
      try {
        const snapshot = ctx.get('sessions')?.list?.getSnapshot?.()
        if (!snapshot?.byId) return undefined
        return Object.values(snapshot.byId).find(row => (row?.retainedBy?.mainView ?? 0) > 0)?.id
      } catch {
        return undefined
      }
    }

    function isLowerLeft(element) {
      const rect = element.getBoundingClientRect()
      return rect.left < 420 && rect.bottom > window.innerHeight - 220
    }

    function isUpdateButton(element) {
      return UPDATE_LABELS.has((element.getAttribute('aria-label') || '').trim())
    }

    function formatSeconds(startedAt, now) {
      const total = Math.max(0, Math.floor((now - startedAt) / 1000))
      const minutes = Math.floor(total / 60)
      return minutes > 0 ? `${minutes}m ${total % 60}s` : `${total}s`
    }

    function Portal({ children }) {
      if (ReactDOM?.createPortal && typeof document !== 'undefined') {
        return ReactDOM.createPortal(children, document.body)
      }
      return children
    }

    function Icon({ size = 18 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
      }, h('path', {
        d: 'M5 8h10M5 13h14M5 18h8', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
      }), h('circle', { cx: 18, cy: 8, r: 3, fill: 'var(--dsw-alias-brand-primary)' }))
    }

    function Bubble({ sessionId }) {
      const [calls, setCalls] = React.useState([])
      const [now, setNow] = React.useState(Date.now())
      const [cancelling, setCancelling] = React.useState(() => new Set())
      const [cancelErrors, setCancelErrors] = React.useState({})

      React.useEffect(() => {
        let disposed = false
        let inFlight = false
        const poll = async () => {
          if (inFlight) return
          inFlight = true
          try {
            const data = await api('GET', `/tools/active?sessionId=${encodeURIComponent(sessionId)}`)
            if (!disposed) setCalls(Array.isArray(data.calls) ? data.calls : [])
          } catch {
            if (!disposed) setCalls([])
          } finally {
            inFlight = false
          }
        }
        void poll()
        const timer = setInterval(poll, 350)
        const clock = setInterval(() => setNow(Date.now()), 200)
        return () => {
          disposed = true
          clearInterval(timer)
          clearInterval(clock)
        }
      }, [sessionId])

      if (calls.length === 0) return null

      const cancel = async (call) => {
        const key = `${call.agentId}:${call.callId}`
        setCancelErrors(previous => {
          const next = { ...previous }
          delete next[key]
          return next
        })
        setCancelling(previous => new Set(previous).add(key))
        try {
          await api('POST', '/tools/cancel', { agentId: call.agentId, callId: call.callId })
        } catch (error) {
          console.warn('[comfortable-ops] cancel failed', error)
          setCancelErrors(previous => ({ ...previous, [key]: '取消失败，可重试' }))
        }
        setCancelling(previous => {
          const next = new Set(previous)
          next.delete(key)
          return next
        })
      }

      const bubble = h('div', {
        role: 'status', 'aria-live': 'polite',
        style: {
          position: 'fixed', top: 'max(12px, var(--dsh-frame-overlay-top, 46px))',
          left: '50%', transform: 'translateX(-50%)', zIndex: 99990,
          display: 'flex', flexDirection: 'column', gap: 5, padding: '8px 10px 8px 14px',
          borderRadius: 16, border: '1px solid color-mix(in srgb, var(--dsw-alias-tooltip-label) 22%, transparent)',
          background: 'color-mix(in srgb, var(--dsw-alias-tooltip-bg) 82%, transparent)',
          color: 'var(--dsw-alias-tooltip-label)',
          font: 'inherit', fontSize: 13, backdropFilter: 'blur(12px)',
          boxShadow: '0 8px 28px var(--dsw-alias-bg-mask-2)', pointerEvents: 'auto',
        },
      }, calls.map(call => {
        const key = `${call.agentId}:${call.callId}`
        return h('div', { key, style: { display: 'flex', alignItems: 'center', gap: 10, minHeight: 26 } },
          h('span', { style: { opacity: 0.72, fontSize: 11, maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, call.toolName),
          h('span', { 'aria-hidden': 'true', style: { fontVariantNumeric: 'tabular-nums', fontWeight: 600, minWidth: 38 } }, formatSeconds(call.startedAt, now)),
          cancelErrors[key] ? h('span', { role: 'alert', style: { fontSize: 11, color: 'var(--dsw-alias-state-error-secondary)' } }, cancelErrors[key]) : null,
          h('button', {
            type: 'button',
            'aria-label': cancelling.has(key) ? '正在取消本次工具调用' : '取消本次工具调用',
            title: '取消本次工具调用',
            disabled: cancelling.has(key),
            onClick: () => { void cancel(call) },
            style: {
              width: 26, height: 26, lineHeight: '22px', padding: 0, borderRadius: 13,
              border: '1px solid color-mix(in srgb, var(--dsw-alias-tooltip-label) 35%, transparent)',
              background: 'color-mix(in srgb, var(--dsw-alias-tooltip-label) 12%, transparent)',
              color: 'var(--dsw-alias-tooltip-label)', cursor: cancelling.has(key) ? 'default' : 'pointer', fontSize: 16,
            },
          }, cancelling.has(key) ? '…' : '×'),
        )
      }))
      return h(Portal, null, bubble)
    }

    function SessionDialog({ ctx, target, busy, error, onAction, onClose }) {
      const panelRef = React.useRef(null)
      React.useEffect(() => {
        if (!target) return
        const previous = document.activeElement
        panelRef.current?.focus?.()
        return () => { if (previous instanceof HTMLElement) previous.focus?.() }
      }, [target])
      if (!target) return null
      const title = target.displayTitle || '未命名'
      return h('div', {
        style: S.backdrop, role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onClose() },
      }, h('div', { role: 'dialog', 'aria-modal': true, 'aria-label': '删除会话', tabIndex: -1, ref: panelRef, style: { ...S.modal, outline: 'none' } },
        h('h2', { style: S.title }, '删除会话'),
        h('div', { style: { marginTop: 10, fontWeight: 600 } }, title),
        h('div', { style: S.mono }, String(target.sessionId)),
        h('p', { style: S.hint }, '确认删除会永久移除该会话 ID 对应的本地目录与投影缓存。此操作不可恢复，也不会等待运行中的任务结束。'),
        error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 13, marginTop: 12 } }, error) : null,
        h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20, flexWrap: 'wrap' } },
          h('button', { type: 'button', style: S.button, disabled: busy, onClick: onClose }, '取消'),
          h('button', { type: 'button', style: S.danger, disabled: busy, onClick: () => onAction('delete') }, '确认删除'),
        ),
      ))
    }

    function UpdateDialog({ value, ignored, error, busy, onConfirm, onCancel, onIgnore }) {
      const panelRef = React.useRef(null)
      React.useEffect(() => {
        if (!value) return
        const previous = document.activeElement
        panelRef.current?.focus?.()
        return () => { if (previous instanceof HTMLElement) previous.focus?.() }
      }, [value])
      if (!value) return null
      const version = value.version ? `版本 ${value.version}` : ''
      return h('div', { style: S.backdrop, role: 'presentation' },
        h('div', { role: 'dialog', 'aria-modal': true, 'aria-label': '更新 DSH', tabIndex: -1, ref: panelRef, style: { ...S.modal, outline: 'none' } },
          h('h2', { style: S.title }, '更新 DSH'),
          h('p', { style: { margin: '8px 0', lineHeight: 1.7 } }, '更新可能会改变部分内容，是否继续？'),
          version ? h('div', { style: { ...S.mono, color: 'var(--dsw-alias-label-secondary)' } }, version) : null,
          h('p', { style: S.hint }, '确认后走 DSH 自身的正常更新流程；取消不会做任何变更；忽略只隐藏当前新版本提示（含收起侧栏的提醒点），以后有更新版本仍会提示，可在设置页撤销。'),
          error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 13, marginTop: 12 } }, error) : null,
          h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 20, flexWrap: 'wrap' } },
            h('button', { type: 'button', style: S.button, disabled: busy, onClick: onCancel }, '取消'),
            h('button', { type: 'button', style: S.button, disabled: busy, onClick: onIgnore }, '忽略此版本'),
            h('button', { type: 'button', style: S.primary, disabled: busy, onClick: onConfirm }, '确认更新'),
          ),
        ),
      )
    }

    function Overlay({ ctx }) {
      const [dialog, setDialog] = React.useState(null)
      const [dialogBusy, setDialogBusy] = React.useState(false)
      const [dialogError, setDialogError] = React.useState('')
      const [updateDialog, setUpdateDialog] = React.useState(null)
      const [updateBusy, setUpdateBusy] = React.useState(false)
      const [updateError, setUpdateError] = React.useState('')
      const [ignored, setIgnored] = React.useState([])
      const [stateHidden, setStateHidden] = React.useState([])
      const [extraHidden, setExtraHidden] = React.useState([])
      const [updateStatus, setUpdateStatus] = React.useState(null)

      const refreshUi = React.useCallback(async () => {
        try {
          const data = await api('GET', '/ui-state')
          setIgnored(Array.isArray(data.ignoredUpdateVersions) ? data.ignoredUpdateVersions : [])
          setStateHidden(Array.isArray(data.hiddenSessionIds) ? data.hiddenSessionIds : [])
        } catch {}
      }, [])

      React.useEffect(() => {
        void api('POST', '/client-alive').catch(() => {})
        void refreshUi()
        const timer = setInterval(() => { void refreshUi() }, 2000)
        const onChanged = () => { void refreshUi() }
        window.addEventListener('comfortable-ops:state-changed', onChanged)
        return () => {
          clearInterval(timer)
          window.removeEventListener('comfortable-ops:state-changed', onChanged)
        }
      }, [refreshUi])

      React.useEffect(() => {
        const bridge = window.dshDesktop?.updates
        if (!bridge?.status) return
        let disposed = false
        const poll = async () => {
          try { const value = await bridge.status(); if (!disposed) setUpdateStatus(value) } catch {}
        }
        void poll()
        const timer = setInterval(() => { void poll() }, 2500)
        return () => { disposed = true; clearInterval(timer) }
      }, [])

      React.useEffect(() => {
        const onSession = (event) => {
          if (!event?.detail?.sessionId) return
          setDialogError('')
          setDialogBusy(false)
          setDialog(event.detail)
        }
        window.addEventListener('comfortable-ops:session-request', onSession)
        return () => window.removeEventListener('comfortable-ops:session-request', onSession)
      }, [])

      React.useEffect(() => {
        const handler = (event) => {
          const target = event.target instanceof Element ? event.target.closest('button') : null
          if (!target || !isUpdateButton(target) || !isLowerLeft(target)) return
          event.preventDefault()
          event.stopImmediatePropagation()
          setUpdateError('')
          const bridge = window.dshDesktop?.updates
          if (bridge?.status) {
            bridge.status().then(value => setUpdateDialog(value || {})).catch(() => setUpdateDialog({}))
          } else {
            setUpdateDialog({})
          }
        }
        document.addEventListener('click', handler, true)
        return () => document.removeEventListener('click', handler, true)
      }, [])

      React.useEffect(() => {
        const ignoredSet = new Set(ignored)
        const shouldHide = Boolean(updateStatus?.version && ignoredSet.has(updateStatus.version) && updateStatus?.phase === 'available')
        const sync = () => {
          for (const element of document.querySelectorAll('button[aria-label], span[role="img"][aria-label]')) {
            const button = element.tagName === 'BUTTON'
            if (!button && !element.matches('span[role="img"][aria-label]')) continue
            if (!isUpdateButton(element)) continue
            if (button && !isLowerLeft(element)) continue
            if (shouldHide) {
              if (element.dataset.comfortableHidden !== '1') {
                element.dataset.comfortableHidden = '1'
                element.style.setProperty('display', 'none', 'important')
              }
            } else if (element.dataset.comfortableHidden === '1') {
              delete element.dataset.comfortableHidden
              element.style.removeProperty('display')
            }
          }
        }
        sync()
        const timer = setInterval(sync, 1500)
        window.addEventListener('resize', sync)
        return () => {
          clearInterval(timer)
          window.removeEventListener('resize', sync)
          for (const element of document.querySelectorAll('[data-comfortable-hidden="1"]')) {
            delete element.dataset.comfortableHidden
            element.style.removeProperty('display')
          }
        }
      }, [ignored, updateStatus])

      React.useEffect(() => {
        const ids = new Set([...stateHidden, ...extraHidden])
        if (ids.size === 0) {
          document.getElementById('comfortable-ops-hidden-rows')?.remove()
          return
        }
        let style = document.getElementById('comfortable-ops-hidden-rows')
        if (!style) {
          style = document.createElement('style')
          style.id = 'comfortable-ops-hidden-rows'
          document.head.appendChild(style)
        }
        const selectors = []
        for (const id of ids) {
          const escaped = String(id).replace(/["\\]/g, '\\$&')
          selectors.push(`[data-row-key="session:${escaped}"]`)
        }
        style.textContent = `${selectors.join(', ')} { display: none !important; }`
        return () => { style?.remove() }
      }, [stateHidden, extraHidden])

      React.useEffect(() => {
        if (!dialog && !updateDialog) return
        const onKey = (event) => {
          if (event.key === 'Escape' && !dialogBusy && !updateBusy) {
            setDialog(null)
            setUpdateDialog(null)
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [dialog, updateDialog, dialogBusy, updateBusy])

      const closeSession = () => {
        if (!dialogBusy) setDialog(null)
      }

      const sessionAction = async (kind) => {
        if (!dialog?.sessionId || dialogBusy) return
        const target = dialog
        setDialogBusy(true)
        setDialogError('')
        try {
          if (currentSessionId(ctx) === target.sessionId) {
            ctx.get('uiWorkspace')?.startSession?.()
            await delay(450)
          }
          await api('POST', '/session/delete', { sessionId: target.sessionId })
          setExtraHidden(previous => previous.includes(target.sessionId) ? previous : [...previous, target.sessionId])
          setDialog(null)
          window.dispatchEvent(new Event('comfortable-ops:state-changed'))
        } catch (error) {
          setDialogError(messageOf(error))
        } finally {
          setDialogBusy(false)
        }
      }

      const confirmUpdate = () => {
        setUpdateError('')
        const bridge = window.dshDesktop?.updates
        if (!bridge?.open) {
          setUpdateError('桌面更新接口不可用')
          return
        }
        let pending
        try {
          pending = bridge.open()
        } catch (error) {
          setUpdateError(messageOf(error))
          return
        }
        // The native update prompt owns the long-running download/install flow.
        // Do not keep this custom confirmation modal busy behind it.
        setUpdateDialog(null)
        setUpdateBusy(false)
        Promise.resolve(pending).catch((error) => {
          console.warn('[comfortable-ops] desktop update open failed', error)
          try {
            ctx.get('contextMenus')?.notify?.(`打开更新失败：${messageOf(error)}`, false)
          } catch {}
        })
      }

      const ignoreUpdate = async () => {
        setUpdateBusy(true)
        setUpdateError('')
        try {
          const version = updateDialog?.version || updateStatus?.version
          if (!version) throw new Error('无法读取当前更新版本')
          const result = await api('POST', '/ignore', { version })
          if (Array.isArray(result.ignoredUpdateVersions)) setIgnored(result.ignoredUpdateVersions)
          setUpdateDialog(null)
        } catch (error) {
          setUpdateError(messageOf(error))
        } finally {
          setUpdateBusy(false)
        }
      }

      return h(React.Fragment, null,
        h(SessionDialog, {
          ctx, target: dialog, busy: dialogBusy, error: dialogError,
          onAction: sessionAction, onClose: closeSession,
        }),
        h(UpdateDialog, {
          value: updateDialog, ignored, error: updateError, busy: updateBusy,
          onConfirm: confirmUpdate, onCancel: () => { if (!updateBusy) setUpdateDialog(null) }, onIgnore: ignoreUpdate,
        }),
      )
    }

    function SettingsPage({ ctx }) {
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [restartError, setRestartError] = React.useState('')
      const [restartNotice, setRestartNotice] = React.useState('')
      const restartTimer = React.useRef(null)

      const refresh = React.useCallback(async () => {
        try {
          const next = await api('GET', '/state')
          setData(next)
          setError('')
        } catch (cause) {
          setError(messageOf(cause))
        }
      }, [])

      React.useEffect(() => {
        let disposed = false
        const load = async () => {
          try {
            const next = await api('GET', '/state')
            if (!disposed) { setData(next); setError('') }
          } catch (cause) {
            if (!disposed) setError(messageOf(cause))
          }
        }
        void load()
        const timer = setInterval(() => { void load() }, 3000)
        return () => { disposed = true; clearInterval(timer) }
      }, [])

      React.useEffect(() => () => {
        if (restartTimer.current) clearTimeout(restartTimer.current)
      }, [])

      const save = async (patch) => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await api('POST', '/settings', patch)
          await refresh()
          window.dispatchEvent(new Event('comfortable-ops:state-changed'))
        } catch (cause) {
          setError(messageOf(cause))
        } finally {
          setBusy(false)
        }
      }

      const setPlanAuto = (planAuto) => { void save({ planAuto }) }
      const setMode = (deleteMode) => { void save({ deleteMode: Number(deleteMode) }) }

      const clearIgnored = async (version) => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await api('POST', '/unignore', version === undefined ? {} : { version })
          await refresh()
          window.dispatchEvent(new Event('comfortable-ops:state-changed'))
        } catch (cause) {
          setError(messageOf(cause))
        } finally {
          setBusy(false)
        }
      }

      const restart = async () => {
        if (busy) return
        if (!window.confirm('将结束并重新启动整个 DSH Desktop（Electron + Host）。运行中的任务会中断，继续？')) return
        setBusy(true)
        setRestartError('')
        setRestartNotice('')
        try {
          await api('POST', '/restart')
          setRestartNotice('已触发完整重启，DSH 桌面应用即将退出并重新启动。')
        } catch (cause) {
          setRestartError(messageOf(cause))
          setBusy(false)
        }
      }

      const settings = data?.settings || { planAuto: false, deleteMode: 1 }
      const mode = Number(settings.deleteMode) || 1

      return h('div', { style: S.page },
        h('div', { style: S.pageInner },
          h('h1', { style: { fontSize: 22, margin: '0 0 6px' } }, '更舒服的操作'),
          h('p', { style: { ...S.hint, marginBottom: 20 } }, '会话操作、防删除、自动计划、更新提示和完整重启。'),
          error ? h('div', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 13, marginBottom: 14 } }, error) : null,

          h('section', { style: S.card },
            h('h2', { style: S.title }, '自动计划模式'),
            h('label', { style: { ...S.row, cursor: data?.planAvailable ? 'pointer' : 'default' } },
              h('input', {
                type: 'checkbox', checked: Boolean(settings.planAuto),
                disabled: busy || !data?.planAvailable,
                onChange: (event) => { setPlanAuto(event.target.checked) },
              }),
              h('span', null, '每个新请求都按 /plan 开始计划模式'),
            ),
            h('p', { style: S.hint }, data?.planAvailable
              ? '开启后，每个新的用户请求在开始前自动输入一次隐藏的 /plan；计划阶段按 DSH 自带的计划模式引导和审批执行，不额外拦截工具。设置默认关闭。'
              : '当前无法加载 DSH 自带的 plan-mode 服务。'),
          ),

          h('section', { style: S.card },
            h('h2', { style: S.title }, '防删除模式'),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 } },
              MODE_OPTIONS.map(option => h('label', { key: option.value, style: { display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' } },
                h('input', {
                  type: 'radio', name: 'comfortable-delete-mode', value: option.value,
                  checked: mode === option.value, disabled: busy,
                  onChange: () => setMode(option.value),
                }),
                h('span', null,
                  h('span', { style: { display: 'block' } }, option.label),
                  h('span', { style: { ...S.hint, display: 'block' } }, option.hint),
                ),
              )),
            ),
            h('p', { style: S.hint }, '文件颜色由 Agent 标记：黄色=修改中/不确定，Agent 标红=稳定/准备保留，未标记默认红（受保护），绿色=已通过删除安全性校验（可预先标绿）。绿色不能手动设置，只能由校验工具（二档B需 Agent 自检，三档需你确认）授予；Agent 自证的绿色切到三档会重新变为黄色并需要你确认，删除失败不会留下绿色。删除文件夹时会检查里面每个子项；所有颜色持久保存在插件缓存中，不改真实文件属性。'),
          ),

          h('section', { style: S.card },
            h('h2', { style: S.title }, '已忽略的更新版本'),
            (data?.ignoredUpdateVersions || []).length === 0
              ? h('p', { style: S.hint }, '无')
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
                data.ignoredUpdateVersions.map(version => h('div', { key: version, style: { display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between' } },
                  h('span', { style: S.mono }, version),
                  h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => { void clearIgnored(version) } }, '撤销忽略'),
                )),
                h('button', { type: 'button', style: { ...S.button, alignSelf: 'flex-start' }, disabled: busy, onClick: () => { void clearIgnored(undefined) } }, '全部撤销'),
              ),
          ),

          h('section', { style: S.card },
            h('h2', { style: S.title }, '完整重启 DSH'),
            h('p', { style: S.hint }, '结束整个 DSH Desktop 应用（Electron + Host）并重新启动。运行中的 Agent、终端和任务会中断。'),
            h('button', {
              type: 'button', style: S.primary, disabled: busy,
              onClick: () => { void restart() },
            }, busy ? '重启中…' : '完整重启 DSH'),
            restartError ? h('p', { role: 'alert', style: { color: 'var(--dsw-alias-state-error-primary)', fontSize: 13, marginTop: 10 } }, restartError) : null,
            restartNotice ? h('p', { style: { ...S.hint, marginTop: 10 } }, restartNotice) : null,
          ),

          h('p', { style: { ...S.hint, marginTop: 20 } }, '档位、忽略版本等设置立即生效；自动计划从下一个新请求开始生效。Agent 只能请求修改防删除档位，且必须经过你确认。'),
        ),
      )
    }

    function registerSessionMenu(ctx) {
      return ctx.contextMenus.register({
        id: 'comfortable-ops.session-actions',
        target: 'session',
        order: 50,
        resolve: (target) => [{
          id: 'delete-session',
          label: '删除会话…',
          danger: true,
          separatorBefore: true,
          run: () => {
            window.dispatchEvent(new CustomEvent('comfortable-ops:session-request', {
              detail: { sessionId: target.sessionId, displayTitle: target.displayTitle },
            }))
          },
        }],
      })
    }

    return {
      inject: ['slots', 'contextMenus', 'connection'],
      apply(ctx) {
        clientConnection = ctx.get('connection')
        ctx.effect(() => registerSessionMenu(ctx), 'comfortable ops: session menu')
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'comfortable-ops.overlay', order: 900,
        }, () => h(Overlay, { ctx })))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'comfortable-ops',
        }, () => h(SettingsPage, { ctx })))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'comfortable-ops', order: 15,
          label: () => '更舒服的操作',
        }, Icon))
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'comfortable-ops.bubble', order: 50,
        }, (props) => props?.sessionId ? h(Bubble, { sessionId: props.sessionId }) : null))
        void api('POST', '/client-alive').catch(() => {})
        // Temporary UI self-test harness is disabled (sealed) for production.
      },
    }
  },
})
