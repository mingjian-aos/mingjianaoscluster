/**
 * Browser half of dsh-agent-message: adds two session context-menu actions.
 *
 *  - 清空上下文：抹掉该会话的历史（会话窗口、sessionId、标题、工作盘都保留）。
 *  - 删除会话：整个会话从前端消失（不是归档）。
 *
 * The file work runs in the host half behind POST /dsh-agent-message/ops.
 * A running session holds its log file open, so the host queues the job, exits,
 * and the launcher applies it before restarting. The restart publishes its HTTP
 * port well before the plugin graph, agents and workspaces are up, so readiness
 * is probed through the API — not through "/" — before the page is reloaded.
 */
window.__ModuleLoader__.load({
  id: 'dsh-agent-message',
  factory: (require) => {
    const OPS_PATH = '/dsh-agent-message/ops'
    const POLL_INTERVAL_MS = 800
    const POLL_DEADLINE_MS = 120000
    /** Let projections settle once agents answer, before the shell re-boots. */
    const SETTLE_MS = 900

    /** POST one action; throws with the host's message on refusal. */
    const run = async (action, sessionId, extra = {}) => {
      const response = await fetch(OPS_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-dsh-ops': '1' },
        body: JSON.stringify({ action, sessionId, ...extra }),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`面板返回了无法解析的响应（HTTP ${response.status}）`)
      }
      if (!payload || payload.ok !== true) {
        throw new Error((payload && payload.error) || `操作失败（HTTP ${response.status}）`)
      }
      return payload
    }

    /** Full-screen notice so a restarting panel does not look like a frozen page. */
    const showOverlay = (title) => {
      const layer = document.createElement('div')
      layer.setAttribute('data-dsh-ops-overlay', '')
      layer.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:2147483647',
        'background:rgba(11,15,23,.88)', 'color:#e9eefb',
        'display:flex', 'align-items:center', 'justify-content:center',
        'flex-direction:column', 'gap:12px', 'backdrop-filter:blur(2px)',
        'font:14px/1.7 system-ui,"Microsoft YaHei",sans-serif',
      ].join(';')
      const heading = document.createElement('div')
      heading.textContent = title
      heading.style.cssText = 'font-size:16px;font-weight:600'
      const detail = document.createElement('div')
      detail.textContent = '正在等待面板就绪…'
      detail.style.cssText = 'opacity:.72'
      layer.append(heading, detail)
      document.body.appendChild(layer)
      const startedAt = Date.now()
      const ticker = setInterval(() => {
        const seconds = Math.floor((Date.now() - startedAt) / 1000)
        detail.textContent = `正在等待面板就绪… 已等待 ${seconds} 秒（就绪后自动刷新）`
      }, 500)
      return {
        note: (text) => { detail.textContent = text },
        close: () => { clearInterval(ticker); layer.remove() },
      }
    }

    /**
     * Is the restarted host actually usable? A listening port is not enough: the
     * shell, plugin bundles, agents and workspaces come up afterwards. Session
     * listing is the first call that fails until the app is genuinely composed,
     * and `agentAvailable` proves the configured agents were recreated.
     */
    const probeReadiness = async () => {
      try {
        const response = await fetch('/api/session/list', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'client-request',
            rpcId: 'dsh-ops-readiness',
            method: 'session/list',
            payload: { args: { _request: {} } },
          }),
        })
        if (response.status === 401) return 'unauthorized'
        if (!response.ok) return 'starting'
        const payload = await response.json()
        const items = payload?.result?.value?.items
        if (!Array.isArray(items) || items.length === 0) return 'starting'
        return items.some((item) => item && item.agentAvailable === true) ? 'ready' : 'starting'
      } catch {
        return 'starting'
      }
    }

    /** Wait for real readiness, then reload immediately; never reload into a blank shell. */
    const reloadWhenReady = async (title) => {
      // 件3（2026-11-21 操作员 · t-mwq8j5l2-l2lx）：判据要能看见「降级重启后确实走了
      // 等就绪→刷新」这条路径，故留一条执行记录（浏览器 console）。
      console.info('[dsh-agent-message] reloadWhenReady start:', title)
      const overlay = showOverlay(title)
      const deadline = Date.now() + POLL_DEADLINE_MS
      let unauthorizedStreak = 0
      while (Date.now() < deadline) {
        const state = await probeReadiness()
        if (state === 'ready') {
          overlay.note('面板已就绪，正在刷新页面…')
          console.info('[dsh-agent-message] reloadWhenReady ready → reloading')
          await new Promise((resolve) => { setTimeout(resolve, SETTLE_MS) })
          overlay.close()
          window.location.reload()
          return
        }
        if (state === 'unauthorized') {
          unauthorizedStreak += 1
          if (unauthorizedStreak >= 3) {
            overlay.close()
            window.alert(
              '面板已经重启，但当前页面的登录凭据不再被接受。\n'
              + '请用启动窗口里打印的地址重新打开面板（F5 刷新也可）。',
            )
            return
          }
        } else {
          unauthorizedStreak = 0
        }
        await new Promise((resolve) => { setTimeout(resolve, POLL_INTERVAL_MS) })
      }
      overlay.note('等待超时，正在尝试刷新页面…')
      setTimeout(() => { overlay.close(); window.location.reload() }, 1200)
    }

    /** 保存/清空在途锁：保存回合期间锁住重复点击（单页内）。 */
    let saveBusy = false

    /**
     * 清空上下文三选项弹窗：轻量保存 / 重点保存 / 退出。
     * 返回 'light' | 'heavy' | null（退出或 Esc = 不动）。
     */
    const showClearChoice = (title) => new Promise((resolve) => {
      const layer = document.createElement('div')
      layer.setAttribute('data-dsh-clear-choice', '')
      layer.style.cssText = [
        'position:fixed', 'inset:0', 'z-index:2147483647',
        'background:rgba(11,15,23,.72)', 'backdrop-filter:blur(2px)',
        'display:flex', 'align-items:center', 'justify-content:center',
        'font:14px/1.7 system-ui,"Microsoft YaHei",sans-serif',
      ].join(';')
      const box = document.createElement('div')
      box.style.cssText = [
        'min-width:320px', 'max-width:440px', 'padding:18px 20px', 'border-radius:12px',
        'background:#1a2130', 'color:#e9eefb', 'border:1px solid rgba(120,160,255,.28)',
        'display:flex', 'flex-direction:column', 'gap:10px',
        'box-shadow:0 12px 40px rgba(0,0,0,.45)',
      ].join(';')
      const heading = document.createElement('div')
      heading.textContent = `清空「${title}」的上下文`
      heading.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:2px'
      const hint = document.createElement('div')
      hint.textContent = '清空前是否保存本轮总结与交接？'
      hint.style.cssText = 'opacity:.75;margin-bottom:4px'
      const makeButton = (label, desc, onClick) => {
        const el = document.createElement('button')
        el.type = 'button'
        el.textContent = label
        el.title = desc
        el.style.cssText = [
          'text-align:left', 'padding:10px 12px', 'border-radius:8px', 'cursor:pointer',
          'background:rgba(120,160,255,.12)', 'color:#e9eefb',
          'border:1px solid rgba(120,160,255,.28)', 'font:14px/1.5 inherit',
        ].join(';')
        el.onclick = onClick
        return el
      }
      const onKey = (ev) => { if (ev.key === 'Escape') done(null) }
      const done = (value) => {
        document.removeEventListener('keydown', onKey)
        layer.remove()
        resolve(value)
      }
      const light = makeButton('轻量保存', '写 write_note(daily) + 覆盖 HANDOFF.md（≤300 字）后清空', () => done('light'))
      const heavy = makeButton('重点保存', '写 write_note(daily) + 覆盖 HANDOFF.md（六块，不限字数）后清空', () => done('heavy'))
      const exit = makeButton('退出', '直接取消，不清空', () => done(null))
      box.append(heading, hint, light, heavy, exit)
      layer.appendChild(box)
      layer.addEventListener('mousedown', (ev) => { if (ev.target === layer) done(null) })
      document.addEventListener('keydown', onKey)
      document.body.appendChild(layer)
      try { light.focus() } catch { /* focus 是增强项 */ }
    })

    /** react 只在模块表里可用；取不到就退回纯文本标签，绝不让聊天页崩。 */
    let reactCache
    const safeReact = () => {
      if (reactCache !== undefined) return reactCache
      try {
        const mod = typeof require === 'function' ? require('react') : undefined
        reactCache = mod !== null && mod !== undefined && typeof mod.createElement === 'function' ? mod : null
      } catch {
        reactCache = null
      }
      return reactCache
    }

    /** 「谁说的」标记：同事消息在气泡上方显示来源，跟主人自己的输入区分开。
     * 2026-11-20 操作员指令：对话里必须看得出哪一句是哪个岗说的、哪一句是他自己说的。 */
    const MessageOrigin = (props) => {
      const matched = props === null || props === undefined ? undefined : props.matched
      if (matched === undefined || typeof matched.label !== 'string' || matched.label === '') return null
      const text = `来自 ${matched.label}`
      const React = safeReact()
      if (React === null) return text
      return React.createElement(
        'div',
        {
          'data-agent-message-origin': matched.sender === undefined ? '' : String(matched.sender),
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '6px',
            margin: '2px 0 4px', padding: '2px 8px', borderRadius: '999px',
            background: 'rgba(120,160,255,.16)', color: 'rgba(190,210,255,.95)',
            border: '1px solid rgba(120,160,255,.28)',
            font: '12px/18px system-ui,"Microsoft YaHei",sans-serif',
          },
        },
        React.createElement('span', { style: { fontSize: '10px', opacity: 0.9 } }, '◆'),
        text,
      )
    }

    return {
      name: 'dsh-agent-message-client',
      inject: ['contextMenus', 'slots'],
      apply(ctx) {
        // 两个动作各占一个贡献：菜单按贡献的 order 排序，「删除会话」因此能沉到最底部，
        // 不会和「清空上下文」并排（后者 500 挨着「复制会话 ID」，归档 600 隔在中间）。
        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.dshClearContext',
          target: 'session',
          order: 500,
          resolve: (target) => {
            const sessionId = target.sessionId
            const title = target.displayTitle ?? sessionId
            return [
              {
                id: 'dsh-clear-context',
                label: '清空上下文',
                icon: { key: 'dsh-agent-message.clearContext' },
                run: async () => {
                  if (saveBusy) return
                  // 点「清空上下文」直接出三选项（不弹多余确认框）；只有空闲会话才弹。
                  try {
                    const state = await run('state', sessionId)
                    if (state && state.running) {
                      try { ctx.contextMenus.notify('会话正在运行中，请等本轮结束再清空上下文。', false) } catch { /* 增强项 */ }
                      return
                    }
                  } catch (error) {
                    const detail = error && error.message ? error.message : String(error)
                    try { ctx.contextMenus.notify(`无法清空上下文：${detail}`, false) } catch { /* 增强项 */ }
                    return
                  }
                  const choice = await showClearChoice(title)
                  if (choice === null) return   // 退出：不动
                  saveBusy = true
                  const overlay = showOverlay('保存中…')
                  overlay.note('模型正在保存总结与交接（请勿关闭页面）…')
                  // 件3（2026-11-21 操作员 · t-mwq8j5l2-l2lx）：`run` 在宿主拒绝/网络错误/
                  // 5xx 时是 throw，不是返回 ok:false。裸 await 会把异常丢进菜单框架 →
                  // 既不报错也不执行 reloadWhenReady ⇒ 页面停在半死态。此处显式兜住，
                  // 把失败变成用户看得见的一句话。
                  let result
                  try {
                    result = await run('clear', sessionId, { mode: choice })
                  } catch (error) {
                    saveBusy = false
                    overlay.close()
                    const detail = error && error.message ? error.message : String(error)
                    console.error('[dsh-agent-message] 清空上下文失败:', error)
                    try { ctx.contextMenus.notify(`清空上下文失败：${detail}`, false) } catch { /* notify 是增强项 */ }
                    window.alert(`清空上下文失败：${detail}\n上下文未清空，可重试；若反复失败，先 F5 刷新面板再试。`)
                    return
                  }
                  saveBusy = false
                  if (result.restart) {
                    await reloadWhenReady('上下文已清空')
                    return
                  }
                  overlay.close()
                  // reset 成功：前端已通过 api-session/reset 事件自动重拉空历史。
                  ctx.contextMenus.notify(
                    result.restoreInjected === false
                      ? '上下文已清空（恢复提示注入失败，请手动说「恢复上下文」）。'
                      : '上下文已清空，已注入恢复提示。',
                    true,
                  )
                },
              },
            ]
          },
        }), 'dsh-agent-message: clear-context menu action')

        ctx.effect(() => ctx.contextMenus.register({
          id: 'session.dshDeleteSession',
          target: 'session',
          order: 900,
          resolve: (target) => {
            const sessionId = target.sessionId
            const title = target.displayTitle ?? sessionId
            return [
              {
                id: 'dsh-delete-session',
                label: '删除会话',
                icon: { key: 'dsh-agent-message.deleteSession' },
                danger: true,
                // 独占末位一组（上方一条发丝线），与「清空上下文」隔着「归档会话」。
                separatorBefore: true,
                run: async () => {
                  const agreed = window.confirm(`确定删除「${title}」？此操作不可恢复。`)
                  if (!agreed) return
                  // 件3 同因：删除也走同一个 `run`，同样必须兜住 throw。
                  let result
                  try {
                    result = await run('delete', sessionId)
                  } catch (error) {
                    const detail = error && error.message ? error.message : String(error)
                    console.error('[dsh-agent-message] 删除会话失败:', error)
                    try { ctx.contextMenus.notify(`删除会话失败：${detail}`, false) } catch { /* notify 是增强项 */ }
                    window.alert(`删除会话失败：${detail}`)
                    return
                  }
                  if (result.restart) {
                    await reloadWhenReady('会话已删除')
                    return
                  }
                  ctx.contextMenus.notify('会话已删除。', true)
                },
              },
            ]
          },
        }), 'dsh-agent-message: delete-session menu action')

        // 菜单图标：与内置产品图标同一套 16×16 线稿（1px 描边、currentColor），
        // 尺寸与颜色由菜单的图标列统一给出（14px），故这里不写死宽高。
        // 注册失败只少两个图形，图标列仍然保留（声明了 icon.key 就占位），标签照旧对齐。
        const iconRenderer = (paths) => {
          const React = safeReact()
          if (React === null) return null
          return function DshMenuIcon() {
            return React.createElement(
              'svg',
              {
                viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
                strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
              },
              paths.map((d, index) => React.createElement('path', { key: index, d, stroke: 'currentColor' })),
            )
          }
        }
        try {
          const menuIcons = [
            // 回环箭头：清空上下文（抹历史、保留会话），对齐内置 refresh 线稿。
            ['dsh-agent-message.clearContext', [
              'M14.5001 8C14.5 9.28552 14.1188 10.5422 13.4045 11.611C12.6903 12.6799 11.6752 13.5129 10.4875 14.0049C9.29982 14.4968 7.99295 14.6255 6.73212 14.3747C5.4713 14.124 4.31314 13.505 3.4041 12.596C2.49514 11.687 1.87614 10.5288 1.62537 9.26798C1.37459 8.00716 1.50331 6.70028 1.99525 5.51261C2.48719 4.32494 3.32025 3.30981 4.3891 2.59557C5.45795 1.88134 6.71458 1.50008 8.0001 1.5C9.9001 1.5 11.7001 2.3 13.0001 3.6L14.5001 5.1',
              'M14.4999 1.5V5.1H10.8999',
            ]],
            // 垃圾桶：删除会话，与「删除工作区」同一条内置 trash 线稿。
            ['dsh-agent-message.deleteSession', [
              'M1.28149 3.88831H14.7187',
              'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833',
              'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831',
              'M6.44946 6.98926V11.1238',
              'M9.55054 6.98926V11.1238',
            ]],
          ]
          ctx.slots.inject('contextMenu.icon', function* () {
            for (const [key, paths] of menuIcons) {
              const Icon = iconRenderer(paths)
              if (Icon !== null) yield ctx.slots.register({ name: 'contextMenu.icon', key }, Icon)
            }
          })
        } catch (err) {
          console.warn('[dsh-agent-message] 菜单图标注册失败（不影响菜单与动作）：', err)
        }

        // 同事消息的来源标记：挂在 Chat 的 user.before 链座位，只选中 label=agent-message 的行，
        // 主人自己的输入保持官方样式（不抢座位、不改气泡）。
        try {
          ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
            name: 'conversation.chat.user.before',
            select: (owner) => {
              if (owner === null || owner === undefined || owner.kind !== 'user') return null
              const source = owner.source
              if (source === null || source === undefined || source.label !== 'agent-message') return null
              const label = typeof source.senderLabel === 'string' && source.senderLabel !== ''
                ? source.senderLabel
                : (typeof source.sender === 'string' && source.sender !== '' ? source.sender : '同事')
              return { label, sender: source.sender }
            },
          }, MessageOrigin))
        } catch (err) {
          // 座位注册失败只失去标记，不影响会话菜单与聊天本体。
          console.warn('[dsh-agent-message] 消息来源标记注册失败：', err)
        }
      },
    }
  },
})
