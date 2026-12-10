// dsh-prompt-polish —— 工具栏渲染单测
//
// 主人要的是「再点一下菱形就撤销」，不是旁边多个按钮。这一份就守着这个：
//   · 工具栏永远只有一枚按钮（.dpp-tool），不存在 .dpp-undo
//   · 优化成功 → 菱形变实心（data-phase=polished），tooltip 变成撤销
//   · 再点同一枚菱形 → 输入框回到本轮原文、菱形回空心
//   · 发送成功 → 菱形回空心（记录销毁）
//   · 发送失败 → 菱形仍是实心（记录保留）
//   · 发送中 → 菱形禁用

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'client.js')
const SOURCE = fs.readFileSync(CLIENT, 'utf8')

function makeSandbox() {
  const out = { exported: null }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: Symbol('Fragment'),
    useState: () => [0, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (_url, init) => {
      const body = JSON.parse(init.body)
      return { ok: true, status: 200, json: async () => ({ ok: true, text: 'POLISHED:' + body.text }) }
    },
    document: { currentScript: null, baseURI: 'http://127.0.0.1:4458/', querySelectorAll: () => [] },
    location: { href: 'http://127.0.0.1:4458/' },
    window: {
      __ModuleLoader__: {
        load(entry) {
          out.exported = entry.factory((name) => {
            if (name === 'react') return React
            if (name === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null }
            throw new Error('意外的 require：' + name)
          })
        },
      },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(SOURCE, sandbox, { filename: 'client.js' })
  return { exported: out.exported, sandbox }
}

const LOADED = makeSandbox()
const { COPY, STORE, ToolbarButton } = LOADED.exported.__test

const ctx = { locale: { getLocale: () => ({ id: 'zh' }) } }

/** 用真实 STORE 的状态渲染一次工具栏。 */
function render(box) {
  return ToolbarButton({
    ctx,
    sessionId: 'session-render',
    useInput: (selector) => selector({ draft: box.draft, phase: box.phase || 'plain' }),
    inputActions: { setDraft: (text) => { box.draft = text } },
  })
}

/** 元素树里所有 button。 */
function buttons(node) {
  const hits = []
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (n.type === 'button') hits.push(n)
    for (const child of n.children || []) walk(child)
  }
  walk(node)
  return hits
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0))
}

/**
 * 每个用例从干净的 STORE 开始。
 * STORE 是模块单例，registerIo 必须先卸上一份，否则 pickIo 会取到废弃的 box。
 */
let disposeIo = null
function reset(box) {
  if (disposeIo) { disposeIo(); disposeIo = null }
  STORE.resetForSession('session-render-' + Math.random())
  box.draft = ''
  box.phase = 'plain'
  disposeIo = STORE.registerIo({
    draft: () => box.draft,
    setDraft: (text) => { box.draft = text },
    sessionId: 'session-render',
  })
  STORE.resetForSession('session-render')
}

async function optimize(box, raw) {
  box.draft = raw
  STORE.observeInput({ draft: raw, phase: 'plain' }, COPY.zh)
  STORE.press(COPY.zh)
  await settle()
}

test('初始态：工具栏只有一枚菱形，不存在独立撤销按钮', () => {
  const box = { draft: '' }
  reset(box)
  const tree = render(box)
  const bs = buttons(tree)
  assert.equal(bs.length, 1, '工具栏只能有一枚按钮')
  assert.equal(bs[0].props.className, 'dpp-tool')
  assert.equal(bs[0].props['data-phase'], 'idle')
})

test('优化成功后：同一枚菱形变实心，tooltip 变成撤销', async () => {
  const box = { draft: '' }
  reset(box)
  await optimize(box, 'RAW-A')

  const tree = render(box)
  const bs = buttons(tree)
  assert.equal(bs.length, 1, '优化后也不能多出第二个按钮')
  assert.equal(bs[0].props['data-phase'], 'polished', '菱形应变实心')
  assert.equal(bs[0].props.title, COPY.zh.undoTip, 'tooltip 应提示这一下是撤销')
  assert.equal(bs[0].props['aria-label'], COPY.zh.undoTip)
})

test('再点同一枚菱形 = 撤销：输入框回原文、菱形回空心', async () => {
  const box = { draft: '' }
  reset(box)
  await optimize(box, 'RAW-A')

  // 用户点的还是那一枚按钮。
  buttons(render(box))[0].props.onClick()
  await settle()

  assert.equal(box.draft, 'RAW-A', '撤销把输入框恢复成本轮原文')
  const after = buttons(render(box))
  assert.equal(after.length, 1)
  assert.equal(after[0].props['data-phase'], 'idle', '撤销后菱形回空心')
  assert.equal(after[0].props.title, COPY.zh.tip, 'tooltip 回到优化语义')
})

test('发送成功后：菱形回空心，可继续下一轮', async () => {
  const box = { draft: '' }
  reset(box)
  await optimize(box, 'RAW-A')

  STORE.observeInput({ draft: box.draft, phase: 'sending' }, COPY.zh)
  box.draft = ''
  STORE.observeInput({ draft: '', phase: 'plain' }, COPY.zh)

  const bs = buttons(render(box))
  assert.equal(bs.length, 1)
  assert.equal(bs[0].props['data-phase'], 'idle')
  assert.equal(STORE.get().canUndo, false)
})

test('发送失败后：菱形仍是实心，再点还是撤销', async () => {
  const box = { draft: '' }
  reset(box)
  await optimize(box, 'RAW-A')

  STORE.observeInput({ draft: box.draft, phase: 'sending' }, COPY.zh)
  STORE.observeInput({ draft: box.draft, phase: 'plain' }, COPY.zh)

  const bs = buttons(render(box))
  assert.equal(bs[0].props['data-phase'], 'polished', '失败后记录还在，菱形必须保持实心')
  assert.equal(bs[0].props.disabled, false, '落定后应可点')

  buttons(render(box))[0].props.onClick()
  await settle()
  assert.equal(box.draft, 'RAW-A', '失败后再点菱形仍能撤销')
})

test('发送中：菱形禁用', async () => {
  const box = { draft: '' }
  reset(box)
  await optimize(box, 'RAW-A')
  STORE.observeInput({ draft: box.draft, phase: 'sending' }, COPY.zh)

  const bs = buttons(render(box))
  assert.equal(bs.length, 1)
  assert.equal(bs[0].props.disabled, true, '发送中禁用，避免和宿主 commit 抢写')
})
