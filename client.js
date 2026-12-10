// dsh-prompt-polish —— Client 半边
//
// 只有一枚菱形按钮，没有面板：
//   点一下 → 输入框里的文字被替换成改写后的提示词（菱形变实心）
//   再点一下 → 变回你改写前的完整原文
//
// 位置：conversation.input.left（输入框工具栏，表情/识图那一排）。
// composer.dock 里只留一行几秒后自动消失的提示，出错/空输入时才出现，平时不占位。
//
// 三条硬立场：
//   1. 绝不自动发送：全程不碰 inputActions.submit。
//   2. 原文不能丢：点下去之前先把完整草稿存下来，撤销恢复的是它，不是空串；
//      失败时草稿一个字节都不动。
//   3. 不 require 任何 @deepseek-ai/* 客户端包（practices 明文禁止），控件自绘，
//      颜色只用 --dsw-alias-* 主题变量。
window.__ModuleLoader__.load({
  id: 'dsh-prompt-polish',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const OPTIMIZE_URL = '/api/dsh-prompt-polish/optimize'
    const MODELS_URL = '/api/dsh-prompt-polish/models'
    const CONFIG_URL = '/api/dsh-prompt-polish/config'
    const MAX_INPUT_CHARS = 8000
    const HINT_MS = 4000
    // 下拉里「跟随当前对话」用一个不可能与真实 provider 撞车的值表示。
    const AUTO_VALUE = '\u0000auto'

    // 站点可能挂在反代子路径下：从加载本 bundle 的 <script src> 反推前缀，
    // 否则 /api/... 会落到反代的 SPA 兜底上，拿回 index.html 让 r.json() 炸掉。
    const APP_BASE = (() => {
      const strip = (p) => String(p || '').replace(/\/+$/, '')
      const fromPath = (p) => {
        const m = /^(.*?)\/plugins\//.exec(String(p || ''))
        return m ? strip(m[1]) : null
      }
      try {
        const src = document.currentScript && document.currentScript.src
        if (src) {
          const base = fromPath(new URL(src, document.baseURI || location.href).pathname)
          if (base !== null) return base
        }
      } catch { /* 非浏览器环境 */ }
      try {
        for (const el of document.querySelectorAll('script[src]')) {
          const base = fromPath(new URL(el.src, document.baseURI || location.href).pathname)
          if (base !== null) return base
        }
      } catch { /* 极简 DOM */ }
      try {
        const path = new URL(document.baseURI).pathname
        if (path.endsWith('/')) return strip(path)
      } catch { /* 无 baseURI */ }
      return ''
    })()

    const absPath = (u) => {
      const s = String(u == null ? '' : u)
      if (!s || s[0] !== '/' || s[1] === '/') return s
      if (!APP_BASE || s === APP_BASE || s.indexOf(APP_BASE + '/') === 0) return s
      return APP_BASE + s
    }

    const COPY = {
      zh: {
        label: 'AI 优化',
        tip: '把输入框里的大白话改写成清晰的提示词',
        busyTip: '正在改写…',
        undoTip: '撤销：恢复优化前的原文',
        retryTip: '重试（原文没有改动）',
        empty: '输入框是空的，先写两句再点。',
        tooLong: (n) => '内容太长（上限 ' + MAX_INPUT_CHARS + ' 字，当前 ' + n + ' 字），先精简一下。',
        failed: '优化失败，原文没有任何改动。',
        noDraftApi: '这个界面没有暴露草稿写入接口，改不了输入框。',
        done: '已替换输入框内容，再点一下菱形可撤销。',
        restored: '已恢复优化前的原文。',
        // —— 记录状态（决定菱形那一下是优化还是撤销）——
        sentCleared: '已发送，本轮优化的记录已清除，可以继续优化下一段。',
        sendFailedKeep: '发送失败或超时，内容保留；可以撤销，也可以直接重新优化。',
        draftChanged: '输入框内容变了，上一轮的优化记录已作废。',
        undoUnavailable: '输入框内容已经变了，没有可撤回的原文了。',
        staleResult: '优化完成时输入框内容已经变了，这次结果已丢弃。',
        sendBusy: '正在发送，等这次发送结束再操作。',
        loading: '正在改写…',
        fixedHint: '设置里选的优化模型可能已失效，去设置「AI 提示词优化」换一个或改回跟随对话。',
        // —— 设置页 ——
        settingsTitle: '优化模型',
        settingsSub: '选哪个模型来改写提示词。默认跟随当前对话所用的模型。',
        settingsFollow: '跟随当前对话（默认）',
        settingsPick: '优化模型',
        settingsHint: '选完立即保存，只影响本插件的改写，不改对话本身的模型。',
        settingsSaved: '已保存',
        settingsSaving: '保存中…',
        settingsFailed: '保存失败：',
        settingsLoadFailed: '模型列表加载失败：',
        settingsRetry: '重试',
        settingsLoading: '加载中…',
        settingsNoModels: '宿主没有报告任何可用模型。',
        settingsFile: '配置文件',
        settingsStale: '设置里选的那个模型不在当前列表里了，可能已下线。',
        settingsWarn: '部分模型不可用：',
        // —— 读取上下文开关 ——
        ctxTitle: '读取上下文',
        ctxOn: '已开启',
        ctxOff: '已关闭',
        ctxHintOff: '这条看着像承接上文，打开「读取上下文」会更准。',
        ctxSkipped: '这个对话还没有可读的历史，这次只按当前输入改写。',
      },
      en: {
        label: 'Polish prompt',
        tip: 'Rewrite the composer text as a clear prompt',
        busyTip: 'Rewriting…',
        undoTip: 'Undo: restore the text you had before',
        retryTip: 'Retry (your text was not touched)',
        empty: 'The composer is empty — write a line first.',
        tooLong: (n) => 'Too long (limit ' + MAX_INPUT_CHARS + ', now ' + n + '). Trim it first.',
        failed: 'Polish failed. Your original text is untouched.',
        noDraftApi: 'This UI exposes no draft setter, so the composer cannot be changed.',
        done: 'Composer replaced — click the diamond again to undo.',
        restored: 'Restored your original text.',
        sentCleared: 'Sent — this round is cleared, so you can polish the next one.',
        sendFailedKeep: 'Send failed or timed out — your text is kept. You can undo, or polish again.',
        draftChanged: 'The composer changed, so the last polish record was dropped.',
        undoUnavailable: 'The composer changed, so there is no earlier text to restore.',
        staleResult: 'The composer changed while polishing, so this result was discarded.',
        sendBusy: 'Sending right now — try again once this send settles.',
        loading: 'Rewriting…',
        fixedHint: 'The model you picked may be gone — open Settings › AI prompt polish to choose another or follow the conversation.',
        settingsTitle: 'Polish model',
        settingsSub: 'Which model rewrites your prompt. Defaults to the model this conversation uses.',
        settingsFollow: 'Follow this conversation (default)',
        settingsPick: 'Polish model',
        settingsHint: 'Saved as soon as you pick. It only affects this plugin — your conversation model is untouched.',
        settingsSaved: 'Saved',
        settingsSaving: 'Saving…',
        settingsFailed: 'Save failed: ',
        settingsLoadFailed: 'Could not load models: ',
        settingsRetry: 'Retry',
        settingsLoading: 'Loading…',
        settingsNoModels: 'The host reported no available models.',
        settingsFile: 'Config file',
        settingsStale: 'The model you picked is no longer in this list — it may have been removed.',
        settingsWarn: 'Some models are unavailable: ',
        ctxTitle: 'Read the conversation',
        ctxOn: 'On',
        ctxOff: 'Off',
        ctxHintOff: 'This reads like a follow-up — turning on "Read the conversation" would make it more accurate.',
        ctxSkipped: 'This conversation has no readable history yet, so only the current line was used.',
      },
    }

    function pickCopy(ctx) {
      let id = ''
      try {
        const snap = ctx && ctx.locale && typeof ctx.locale.getLocale === 'function' ? ctx.locale.getLocale() : null
        id = String((snap && (snap.id || snap.locale || snap.language)) || '')
      } catch { /* 语言服务不可用时按中文 */ }
      return /^en/i.test(id) ? COPY.en : COPY.zh
    }

    // ── 共享状态 ──────────────────────────────────────────────────────────
    // phase: idle（可改写）| loading | polished（已替换，可撤销）| error（可重试）
    //
    // 「像承接上文」的确定性判据：短句，或整句几乎只是一个指代/承接词。
    // 只用来决定「要不要提一句可以打开读取上下文」，不参与改写本身。
    // 故意收得紧：完整的句子通常自带上下文，不该被反复提示。
    const FOLLOW_UP_RE = /^(这个|那个|它|继续|再来|同上|再改|接着|然后|还有)/
    const FOLLOW_UP_MAX_CHARS = 12
    function looksLikeFollowUp(text) {
      const value = String(text || '').trim()
      if (value === '') return false
      return value.length <= FOLLOW_UP_MAX_CHARS || FOLLOW_UP_RE.test(value)
    }

    // 宿主提交相位：这三个期间草稿被冻结，发送结果落定后回到 plain / claimed。
    // 只读宿主 input 快照里的 phase，不碰它的任何提交逻辑。
    const HOST_BUSY_PHASES = ['adjudicating', 'submitting', 'sending']
    function hostIsSending(phase) {
      return HOST_BUSY_PHASES.indexOf(String(phase || '')) >= 0
    }

    function createStore() {
      // optimized = 我们写进输入框的那份文本，是「记录是否还对得上当前内容」的唯一凭据。
      let state = {
        phase: 'idle', original: '', optimized: '', hint: null, flagged: false,
        session: undefined, hostBusy: false, sawBusy: false,
      }
      const listeners = new Set()
      const ios = []
      let abort = null
      let seq = 0

      const get = () => Object.assign({}, state, { canUndo: canUndo() })
      const set = (patch) => {
        state = Object.assign({}, state, patch)
        for (const fn of Array.from(listeners)) { try { fn() } catch { /* ignore */ } }
      }
      const subscribe = (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } }
      const hint = (text, tone) => set({ hint: text ? { text, tone: tone || 'muted' } : null })
      /** 记录作废：只清记录，绝不写输入框。 */
      const dropRecord = (text, tone, extra) => set(Object.assign({
        phase: 'idle', original: '', optimized: '', flagged: false,
        hint: text ? { text, tone: tone || 'warn' } : null,
      }, extra || null))

      /** 两个入口（工具栏 / 提示行）各自挂一份草稿桥，用栈，互不覆盖。 */
      const pickIo = () => ios.find((entry) => entry && typeof entry.draft === 'function') || null
      const registerIo = (next) => {
        ios.push(next)
        return () => { const at = ios.indexOf(next); if (at >= 0) ios.splice(at, 1) }
      }
      const draftOf = () => {
        const entry = pickIo()
        try { return entry ? String(entry.draft() || '') : '' } catch { return '' }
      }
      /**
       * 是否还能撤销：本轮结果确实还在输入框里。
       * 由记录现算，不单独存一份 —— 避免两份真值不同步；
       * 也正因为带着「草稿仍然等于结果」这一条，撤销不会覆盖任何后来的输入。
       */
      const canUndo = () => state.phase === 'polished'
        && state.original !== '' && state.optimized !== ''
        && draftOf() === state.optimized
      const writeDraft = (text) => {
        for (const entry of ios) {
          if (!entry || typeof entry.setDraft !== 'function') continue
          try { entry.setDraft(text); return true } catch { /* 试下一份 */ }
        }
        return false
      }
      const sessionOf = () => {
        const entry = pickIo()
        try { return entry && entry.sessionId ? String(entry.sessionId) : '' } catch { return '' }
      }
      const abortInFlight = () => {
        seq += 1
        if (abort) { try { abort.abort() } catch { /* ignore */ } abort = null }
      }

      /** 一句话改写：成功就直接改写输入框，失败什么也不动。 */
      const run = async (source, t) => {
        abortInFlight()
        const controller = new AbortController()
        abort = controller
        const mine = seq
        set({ phase: 'loading' })
        hint(t.loading, 'muted')
        try {
          const resp = await fetch(absPath(OPTIMIZE_URL), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ text: source, sessionId: sessionOf() }),
            signal: controller.signal,
          })
          let data = null
          try { data = await resp.json() } catch { data = null }
          if (mine !== seq) return                 // 已被撤销 / 已被新一轮取代
          if (!resp.ok || !data || data.ok === false) {
            throw Object.assign(new Error((data && data.message) || ('HTTP ' + resp.status)), { code: data && data.code })
          }
          const next = typeof data.text === 'string' ? data.text : ''
          if (next.trim() === '') throw Object.assign(new Error(t.failed), { code: 'empty-result' })
          // 优化在途期间草稿被改过（多半是用户已经发送、宿主清空了输入框）：
          // 这时写回去等于复活一份已经作废的结果，直接丢弃。
          if (draftOf() !== source) { dropRecord(t.staleResult, 'warn'); return }
          if (!writeDraft(next)) { set({ phase: 'idle', original: '', optimized: '', flagged: false }); hint(t.noDraftApi, 'error'); return }
          set({ phase: 'polished', optimized: next })
          // 开关开了却没读到历史时说实话，别让用户以为上文被读过了。
          const used = data.contextUsed
          const ctxOn = !!(used && used.enabled)
          const skipped = ctxOn && !used.used
          // 关闭时对承接语提一句（只提一次、不阻断）；开着且读到了就不再唠叨。
          if (skipped) hint(t.ctxSkipped, 'warn')
          else if (!ctxOn && state.flagged) hint(t.done + ' ' + t.ctxHintOff, 'warn')
          else hint(t.done, 'ok')
        } catch (error) {
          if (mine !== seq) return
          if (error && error.name === 'AbortError') { set({ phase: 'idle' }); hint(null); return }
          // 失败：草稿原样保留，只把状态标成可重试。
          // 若错误来自「设置里指定的那个模型」，额外点明去设置换，而不是含糊的“模型调用失败”。
          set({ phase: 'error' })
          const detail = String((error && error.message) || error)
          const fixedBroken = error && error.code === 'fixed-model-failed'
          hint(t.failed + ' ' + detail + (fixedBroken ? ' ' + t.fixedHint : ''), 'error')
        } finally {
          if (abort === controller) abort = null
        }
      }

      const api = {
        get, subscribe, registerIo,
        /**
         * 观察宿主输入状态：草稿变了、发送相位变了就叫到这里。
         * 记录只有在「输入框里还是我们写进去的那份文本」时才合法，其余一律作废。
         * 全程只读，绝不写输入框。t 缺省时回退中文文案。
         */
        observeInput(input, t) {
          const copy = t || COPY.zh
          const src = input && typeof input === 'object' ? input : {}
          const draft = typeof src.draft === 'string' ? src.draft : ''
          const busy = hostIsSending(src.phase)
          const wasBusy = state.sawBusy === true
          const settled = wasBusy && !busy            // 刚走完一轮「发送中」

          /** 宿主相位的簿记（只记状态，不动记录）。 */
          const flagsPatch = () => {
            const patch = {}
            if (busy !== state.hostBusy) patch.hostBusy = busy
            if (busy !== wasBusy) patch.sawBusy = busy
            return patch
          }
          const trackFlags = () => {
            const patch = flagsPatch()
            if (Object.keys(patch).length) set(patch)
          }

          if (state.phase === 'loading') {
            // 优化请求在途：结果回来时由 run() 自己校验草稿有没有被改，这里只记账。
            trackFlags()
            return
          }

          // polished 要原文 + 写进去的那份都在；error 只需要原文（还没写出结果）。
          const hasRecord = state.phase === 'polished'
            ? (state.original !== '' && state.optimized !== '')
            : (state.phase === 'error' && state.original !== '')
          const recordRef = state.phase === 'polished' ? state.optimized : state.original

          if (hasRecord && settled) {
            // 发送落定。草稿已经不等于我们写进去的那份 = 宿主 commit 了这次提交（成功）；
            // 草稿仍是那份 = 宿主没 commit（发送失败或超时）——这种情况**保留**记录与撤销。
            if (draft !== recordRef) {
              dropRecord(copy.sentCleared, 'ok', flagsPatch())
              return
            }
            set(Object.assign({
              phase: 'polished',
              hint: { text: copy.sendFailedKeep, tone: 'error' },
            }, flagsPatch()))
            return
          }
          if (hasRecord && !busy && draft !== recordRef) {
            // 非发送期间草稿被改动：记录作废，免得上一次点击把旧原文写回来。
            dropRecord(copy.draftChanged, 'warn', flagsPatch())
            return
          }
          trackFlags()
        },
        /**
         * 点菱形。同一枚按钮管两件事：
         *   本轮结果还在（phase==='polished' 且草稿仍是那份结果）→ 撤销，恢复本轮原文；
         *   其余情况 → 按输入框当前内容发起一轮新的优化。
         * 撤销排在前面，且先校验草稿确实等于本轮结果，所以绝不会拿旧原文覆盖新内容。
         */
        press(t) {
          if (state.phase === 'loading') return
          if (state.hostBusy) { hint(t.sendBusy, 'warn'); return }
          // 本轮结果还在输入框里 → 这一下是撤销。
          if (canUndo()) return api.undo(t)
          // 记录过期（内容被改过）：作废后按当前内容优化。
          if (state.phase === 'polished') dropRecord(t.draftChanged, 'warn')
          // 优化失败且草稿没被改动过：直接拿同一条原文重试。
          if (state.phase === 'error' && state.original !== '' && draftOf() === state.original) {
            return void run(state.original, t)
          }
          const source = draftOf()
          if (source.trim() === '') { hint(t.empty, 'warn'); return }
          if (source.length > MAX_INPUT_CHARS) { hint(t.tooLong(source.length), 'warn'); return }
          set({ original: source, optimized: '', flagged: looksLikeFollowUp(source) })
          return run(source, t)
        },
        /** 撤销：把输入框恢复成本轮优化前的原文（只在记录仍然对口时）。 */
        undo(t) {
          abortInFlight()
          const restored = state.original
          if (restored === '' || state.optimized === '' || draftOf() !== state.optimized) {
            // 内容已经变了，这时候写回原文等于拿旧内容覆盖用户的新输入。
            set({
              phase: 'idle', original: '', optimized: '', flagged: false,
              hint: { text: t.undoUnavailable, tone: 'warn' },
            })
            return
          }
          writeDraft(restored)
          set({ phase: 'idle', original: '', optimized: '', flagged: false })
          hint(t.restored, 'ok')
        },
        clearHint() { if (state.hint) set({ hint: null }) },
        /** 切换会话时清干净，别把上一个对话的原文带到新对话里。 */
        resetForSession(sessionId) {
          if (state.session === sessionId) return
          if (state.phase === 'idle' && state.original === '' && !state.hint && state.optimized === '') {
            set({ session: sessionId })
            return
          }
          abortInFlight()
          set({
            phase: 'idle', original: '', optimized: '', hint: null,
            session: sessionId, flagged: false, hostBusy: false, sawBusy: false,
          })
        },
      }
      return api
    }

    const STORE = createStore()

    function useStore() {
      const [, force] = React.useState(0)
      React.useEffect(() => STORE.subscribe(() => force((n) => n + 1)), [])
      return STORE.get()
    }

    /**
     * 两个 slot 都把草稿读写挂上来；卸载时只摘自己那一份。
     * 订阅整个输入快照（不只要 draft）：发送相位一变就得知道，
     * 否则记录会活过「已发送」，下一次点击又把旧原文写回输入框。
     */
    function useDraftBridge(props, draftRef, snapshot, t) {
      const actions = props.inputActions
      const setDraft = actions && typeof actions.setDraft === 'function' ? actions.setDraft.bind(actions) : null
      React.useEffect(() => STORE.registerIo({
        draft: () => draftRef.current,
        setDraft,
        sessionId: props.sessionId,
      }), [setDraft, props.sessionId])
      React.useEffect(() => { STORE.resetForSession(props.sessionId) }, [props.sessionId])
      const draft = snapshot && typeof snapshot.draft === 'string' ? snapshot.draft : ''
      const phase = snapshot && typeof snapshot.phase === 'string' ? snapshot.phase : ''
      React.useEffect(() => {
        STORE.observeInput({ draft, phase }, t)
      }, [draft, phase, t])
      return !!setDraft
    }

    const CSS = [
      '.dpp-tool{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;',
      'box-sizing:border-box;margin:0;padding:0;border:1px solid transparent;border-radius:6px;background:transparent;',
      'color:var(--dsw-alias-label-secondary,#68707b);line-height:1;cursor:pointer;',
      'transition:background .15s ease,color .15s ease,transform .15s ease}',
      '.dpp-tool:hover:not(:disabled){background:var(--dsw-alias-bg-layer-1,rgba(120,128,140,.08));color:var(--dsw-alias-label-primary,#20252b)}',
      '.dpp-tool:active:not(:disabled){transform:scale(.94)}',
      '.dpp-tool:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2788d9);outline-offset:2px}',
      '.dpp-tool:disabled{cursor:progress}',
      '.dpp-tool[data-phase=loading]{color:var(--dsw-alias-brand-primary,#2788d9)}',
      '.dpp-tool[data-phase=sending]{opacity:.55}',
      '.dpp-tool[data-phase=polished]{color:var(--dsw-alias-brand-primary,#2788d9)}',
      '.dpp-tool[data-phase=error]{color:var(--dsw-alias-state-error-primary,#b42318)}',
      '.dpp-tool svg{display:block;flex:none}',
      '.dpp-diamond{transition:transform .3s ease}',
      '.dpp-diamond-spin{animation:dpp-orbit 1.1s linear infinite}',
      '@keyframes dpp-orbit{from{transform:rotate(0)}to{transform:rotate(360deg)}}',
      '.dpp-hint{display:block;padding:1px 2px 0;font-size:12px;line-height:18px;',
      'color:var(--dsw-alias-label-secondary,#68707b);overflow-wrap:anywhere}',
      '.dpp-hint[data-tone=warn]{color:var(--dsw-alias-state-warn-primary,#b25f00)}',
      '.dpp-hint[data-tone=error]{color:var(--dsw-alias-state-error-primary,#b42318)}',
      '.dpp-hint[data-tone=ok]{color:var(--dsw-alias-state-success-primary,#169760)}',
    ].join('')

    /**
     * 菱形：空心=可改写，旋转=正在改写，实心=已替换（再点撤销），红色=失败。
     * 不写文字 —— 状态全在图形与 tooltip 里。
     */
    const DiamondIcon = (props) => h('svg', {
      viewBox: '0 0 16 16', width: 15, height: 15, 'aria-hidden': true, focusable: 'false',
      className: props.spin ? 'dpp-diamond dpp-diamond-spin' : 'dpp-diamond',
    },
      h('path', {
        d: 'M8 1.6 14.4 8 8 14.4 1.6 8z',
        fill: props.filled ? 'currentColor' : 'none',
        stroke: 'currentColor',
        'stroke-width': '1.5',
        'stroke-linejoin': 'round',
      }),
      h('path', {
        d: 'M8 4.1 10.6 6.7 8 9.3 5.4 6.7z',
        fill: 'currentColor',
        opacity: props.filled ? '0.3' : '0.5',
      }),
    )

    // ── 设置页：选哪个模型来改写 ────────────────────────────────────────────
    // 分两段：①「跟随当前对话」/ 具体 provider+model；② 保存状态与配置文件路径。
    // 下拉选项用 provider\u0000model 编码，避免不同浏览器对 optgroup 的渲染差异。

    const encodePick = (provider, model) => String(provider) + '\u0000' + String(model)
    const decodePick = (value) => {
      const at = String(value || '').indexOf('\u0000')
      if (at < 0) return null
      return { provider: String(value).slice(0, at), model: String(value).slice(at + 1) }
    }

    function SettingsSection(props) {
      const t = React.useMemo(() => pickCopy(props.ctx), [props.ctx])
      const [state, setState] = React.useState('loading')     // loading | ready | error
      const [error, setError] = React.useState('')
      const [warn, setWarn] = React.useState('')
      const [providers, setProviders] = React.useState([])
      const [selection, setSelection] = React.useState({ mode: 'auto', provider: '', model: '' })
      const [useContext, setUseContext] = React.useState(false)
      const [file, setFile] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [note, setNote] = React.useState(null)            // { text, tone }
      const aliveRef = React.useRef(true)

      React.useEffect(() => () => { aliveRef.current = false }, [])

      const load = React.useCallback(async () => {
        setState('loading')
        setError('')
        setWarn('')
        try {
          const resp = await fetch(absPath(MODELS_URL), { headers: { accept: 'application/json' } })
          const data = await resp.json()
          if (!aliveRef.current) return
          if (!resp.ok || !data || data.ok === false) throw new Error((data && data.message) || ('HTTP ' + resp.status))
          setProviders(Array.isArray(data.providers) ? data.providers : [])
          setSelection(normalizeClientSelection(data.selection))
          if (data.context) setUseContext(data.context.enabled === true)
          setWarn(typeof data.error === 'string' ? data.error : '')
          setState('ready')
        } catch (err) {
          if (!aliveRef.current) return
          setError(String((err && err.message) || err))
          setState('error')
        }
        // 配置文件路径单独取：模型目录挂了也该能看到它
        try {
          const resp = await fetch(absPath(CONFIG_URL), { headers: { accept: 'application/json' } })
          const data = await resp.json()
          if (aliveRef.current && data && typeof data.path === 'string') {
            setFile(data.path)
            if (data.selection) setSelection(normalizeClientSelection(data.selection))
            if (data.context) setUseContext(data.context.enabled === true)
          }
        } catch { /* 路径只是辅助信息 */ }
      }, [])

      React.useEffect(() => { load() }, [load])

      const save = React.useCallback(async (patch) => {
        const previous = { selection, useContext: useContext }
        // 乐观更新：先按用户点的样子画，失败再拉回服务端真值。
        if (patch.mode !== undefined) {
          setSelection(patch.mode === 'fixed'
            ? { mode: 'fixed', provider: patch.provider || '', model: patch.model || '' }
            : { mode: 'auto', provider: '', model: '' })
        }
        if (patch.useContext !== undefined) setUseContext(patch.useContext)
        setSaving(true)
        setNote(null)
        try {
          const resp = await fetch(absPath(CONFIG_URL), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(patch),
          })
          const data = await resp.json().catch(() => null)
          if (!aliveRef.current) return
          if (!resp.ok || !data || data.ok === false) {
            throw new Error((data && data.message) || ('HTTP ' + resp.status))
          }
          setSelection(normalizeClientSelection(data.selection))
          if (data.context) setUseContext(data.context.enabled === true)
          if (typeof data.path === 'string') setFile(data.path)
          setNote({ text: t.settingsSaved, tone: 'ok' })
        } catch (err) {
          if (!aliveRef.current) return
          // 存不下来就把两项都拉回服务端的真实值，不假装成功。
          setSelection(previous.selection)
          setUseContext(previous.useContext)
          setNote({ text: t.settingsFailed + String((err && err.message) || err), tone: 'error' })
        } finally {
          if (aliveRef.current) setSaving(false)
        }
      }, [selection, useContext, t])

      const currentValue = selection.mode === 'fixed' ? encodePick(selection.provider, selection.model) : AUTO_VALUE
      const known = currentValue === AUTO_VALUE || providers.some((p) => (p.models || []).some((m) => m.id === selection.model))
      const stale = !known

      const onPick = (value) => {
        if (value === AUTO_VALUE) { save({ mode: 'auto', provider: '', model: '' }); return }
        const picked = decodePick(value)
        if (!picked) return
        save({ mode: 'fixed', provider: picked.provider, model: picked.model })
      }

      const body = () => {
        if (state === 'loading') {
          return h('div', { style: S.hint }, t.settingsLoading)
        }
        if (state === 'error') {
          return h('div', { style: S.field },
            h('div', { style: S.error }, t.settingsLoadFailed + error),
            h('button', { type: 'button', style: S.button, onClick: load }, t.settingsRetry),
          )
        }
        const options = [h('option', { key: '__auto', value: AUTO_VALUE }, t.settingsFollow)]
        for (const provider of providers) {
          const models = Array.isArray(provider.models) ? provider.models : []
          if (models.length === 0) continue
          options.push(h('optgroup', { key: 'p:' + provider.id, label: provider.name || provider.id },
            models.map((model) => h('option', {
              key: 'm:' + provider.id + ':' + model.id,
              value: encodePick(provider.id, model.id),
            }, model.name || model.id)),
          ))
        }
        return h('div', { style: S.field },
          h('label', { style: S.fieldTitle, htmlFor: 'dpp-model' }, t.settingsPick),
          h('select', {
            id: 'dpp-model',
            style: Object.assign({}, S.select, saving ? { opacity: 0.6 } : null),
            value: currentValue,
            disabled: saving,
            onChange: (e) => onPick(e.target.value),
          }, options),
          providers.length === 0 ? h('div', { style: S.hint }, t.settingsNoModels) : null,
          stale && selection.mode === 'fixed'
            ? h('div', { style: S.warn }, t.settingsStale + '（' + selection.provider + ' / ' + selection.model + '）')
            : null,
          warn ? h('div', { style: S.warn }, t.settingsWarn + warn) : null,
          h('div', { style: S.hint }, t.settingsHint),
          // —— 读取上下文 ——
          h('div', { style: S.divider }),
          h('div', { style: S.row },
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': useContext ? 'true' : 'false',
              'aria-label': t.ctxTitle,
              style: Object.assign({}, S.switchTrack, useContext ? S.switchOn : S.switchOff),
              disabled: saving,
              onClick: () => save({ useContext: !useContext }),
            }, h('span', {
              style: Object.assign({}, S.switchKnob, useContext ? S.knobOn : S.knobOff),
            })),
            h('div', { style: S.switchText },
              h('div', { style: S.fieldTitle }, t.ctxTitle + ' · ' + (useContext ? t.ctxOn : t.ctxOff)),
            ),
          ),
          note ? h('div', {
            style: note.tone === 'error' ? S.error : S.ok,
            role: 'status',
          }, note.text) : null,
          file ? h('div', { style: S.path }, t.settingsFile + '：' + file) : null,
        )
      }

      return h('div', { style: S.root },
        h('style', { 'data-dsh-prompt-polish': '' }, SETTINGS_CSS),
        h('h2', { style: S.h2 }, t.settingsTitle),
        h('div', { style: S.sub }, t.settingsSub),
        body(),
      )
    }

    const SETTINGS_CSS = [
      '.dpp-settings select{font:inherit}',
    ].join('')

    const S = {
      root: { display: 'flex', flexDirection: 'column', gap: 14, padding: 16, maxWidth: 720 },
      h2: { margin: 0, fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary,#20252b)' },
      sub: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary,#68707b)' },
      hint: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary,#68707b)' },
      field: { display: 'flex', flexDirection: 'column', gap: 8 },
      fieldTitle: { fontSize: 13, fontWeight: 600, color: 'var(--dsw-alias-label-primary,#20252b)' },
      divider: {
        height: 1, margin: '4px 0', background: 'var(--dsw-alias-border-l1,#e5e7eb)',
      },
      row: { display: 'flex', alignItems: 'flex-start', gap: 10 },
      switchText: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
      // 轨道 32×18、圆点 14 —— 与宿主里同类小开关同一量级。
      switchTrack: {
        position: 'relative', flex: '0 0 auto', width: 32, height: 18, boxSizing: 'border-box',
        margin: '1px 0 0', padding: 0, border: 'none', borderRadius: 999,
        cursor: 'pointer', transition: 'background .15s ease',
      },
      switchOn: { background: 'var(--dsw-alias-brand-primary,#2788d9)' },
      switchOff: { background: 'var(--dsw-alias-border-l2,#c9ced4)' },
      switchKnob: {
        position: 'absolute', top: 2, display: 'block', width: 14, height: 14,
        borderRadius: '50%', background: '#fff', transition: 'left .15s ease',
      },
      knobOn: { left: 16 },
      knobOff: { left: 2 },
      select: {
        width: '100%', maxWidth: 520, boxSizing: 'border-box', padding: '7px 10px',
        fontFamily: 'inherit', fontSize: 13, lineHeight: '20px',
        color: 'var(--dsw-alias-label-primary,#20252b)',
        background: 'var(--dsw-alias-bg-layer-2,#fff)',
        border: '1px solid var(--dsw-alias-border-l2,#d9dde2)',
        borderRadius: 6, outline: 'none', cursor: 'pointer',
      },
      button: {
        alignSelf: 'flex-start', height: 28, padding: '0 12px', boxSizing: 'border-box',
        font: 'inherit', fontSize: 12, lineHeight: 1, cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary,#20252b)',
        background: 'var(--dsw-alias-bg-layer-2,#fff)',
        border: '1px solid var(--dsw-alias-border-l2,#d9dde2)', borderRadius: 6,
      },
      ok: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-success-primary,#169760)' },
      warn: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-warn-primary,#b25f00)' },
      error: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary,#b42318)', overflowWrap: 'anywhere' },
      path: { fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary,#68707b)', overflowWrap: 'anywhere' },
    }

    function normalizeClientSelection(input) {
      const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
      const mode = src.mode === 'fixed' ? 'fixed' : 'auto'
      const provider = typeof src.provider === 'string' ? src.provider : ''
      const model = typeof src.model === 'string' ? src.model : ''
      if (mode === 'fixed' && (provider === '' || model === '')) return { mode: 'auto', provider: '', model: '' }
      return { mode, provider: mode === 'fixed' ? provider : '', model: mode === 'fixed' ? model : '' }
    }

    /** 工具栏那一枚菱形：唯一的操作入口。 */
    function ToolbarButton(props) {
      const t = React.useMemo(() => pickCopy(props.ctx), [props.ctx])
      const state = useStore()
      const useLiveInput = typeof props.useInput === 'function' ? props.useInput : null
      const inputSnapshot = useLiveInput ? useLiveInput((s) => s) : null
      const draftRef = React.useRef('')
      draftRef.current = inputSnapshot && typeof inputSnapshot.draft === 'string' ? inputSnapshot.draft : ''
      useDraftBridge(props, draftRef, inputSnapshot, t)

      const phase = state.phase
      const writing = phase === 'loading'
      const sending = state.hostBusy === true
      const canUndo = state.canUndo === true
      const title = writing
        ? t.busyTip
        : (sending ? t.sendBusy : (canUndo ? t.undoTip : (phase === 'error' ? t.retryTip : t.tip)))

      return h(React.Fragment, null,
        h('style', { 'data-dsh-prompt-polish': '' }, CSS),
        h('button', {
          type: 'button',
          className: 'dpp-tool',
          'data-phase': sending ? 'sending' : phase,
          'aria-label': canUndo ? t.undoTip : t.label,
          'aria-busy': writing || sending ? 'true' : 'false',
          disabled: writing || sending,
          title,
          // 同一枚菱形：没记录就优化，有记录就撤销。
          onClick: () => STORE.press(t),
        }, h(DiamondIcon, { spin: writing, filled: canUndo || phase === 'error' })),
      )
    }

    /** 提示行：只有出错/空输入/刚生效时才出现，几秒后自己消失，不留常驻版面。 */
    function HintRow(props) {
      const state = useStore()
      const useLiveInput = typeof props.useInput === 'function' ? props.useInput : null
      const inputSnapshot = useLiveInput ? useLiveInput((s) => s) : null
      const draftRef = React.useRef('')
      draftRef.current = inputSnapshot && typeof inputSnapshot.draft === 'string' ? inputSnapshot.draft : ''
      useDraftBridge(props, draftRef, inputSnapshot, t)

      const note = state.hint
      React.useEffect(() => {
        if (!note) return undefined
        const timer = setTimeout(() => STORE.clearHint(), HINT_MS)
        return () => clearTimeout(timer)
      }, [note])

      if (!note) return null
      return h(React.Fragment, null,
        h('style', { 'data-dsh-prompt-polish': '' }, CSS),
        h('span', { className: 'dpp-hint', 'data-tone': note.tone, role: 'status' }, note.text),
      )
    }

    function apply(ctx) {
      const slots = ctx.slots
      if (!slots) return
      // 唯一的入口：输入框工具栏里的菱形（表情、识图那一排）。
      slots.inject('conversation.input.left', () => slots.register({
        name: 'conversation.input.left',
        id: 'dsh-prompt-polish-toolbar',
        order: 25,
        label: 'AI 优化',
      }, (props) => h(ToolbarButton, Object.assign({}, props, { ctx }))))
      // 一行提示（出错/空输入/刚生效），平时什么都不渲染。
      slots.inject('conversation.composer.dock', () => slots.register({
        name: 'conversation.composer.dock',
        id: 'dsh-prompt-polish',
        order: 20,
      }, (props) => h(HintRow, Object.assign({}, props, { ctx }))))
      // 设置页：选哪个模型来改写。
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: 'dsh-prompt-polish',
        order: 65,
        label: 'AI 提示词优化',
      }, (props) => h(SettingsSection, Object.assign({}, props, { ctx }))))
    }

    // 宿主只读 inject / apply；多出的这一个键是本地单测用的缝，不挂 window、不影响加载。
    return {
      inject: ['slots'],
      apply,
      __test: { createStore, looksLikeFollowUp, hostIsSending, COPY, STORE, ToolbarButton },
    }
  },
})
