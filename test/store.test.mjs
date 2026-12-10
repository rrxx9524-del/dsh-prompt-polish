// dsh-prompt-polish —— 客户端状态机单测
//
// 覆盖四种状态切换：优化 / 撤销 / 发送成功 / 发送失败。
// 关键立场：
//   · 撤销是独立动作，菱形只负责发起优化（所以绝不会把旧原文写回输入框）；
//   · 发送成功才销毁记录与撤销能力；
//   · 发送失败保留结果与撤销；
//   · 撤销不发任何请求，也不改已发送的历史消息。
//
// 做法：在 node:vm 沙箱里当普通脚本跑一遍 client.js，桩掉
// window.__ModuleLoader__ / document / location / react / fetch，
// 用宿主真实的提交相位序列驱动 store。不联网、不需要浏览器。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLIENT = path.join(HERE, '..', 'client.js')

/** 把 client.js 装进沙箱，返回它的 factory 导出与沙箱本身。 */
function loadPlugin() {
  const source = fs.readFileSync(CLIENT, 'utf8')
  let exported = null

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: () => { throw new Error('fetch 不该在创建 store 时被调用') },
    document: {
      currentScript: null,
      baseURI: 'http://127.0.0.1:4458/',
      querySelectorAll: () => [],
    },
    location: { href: 'http://127.0.0.1:4458/' },
    window: {
      __ModuleLoader__: {
        load(entry) {
          exported = entry.factory((name) => {
            if (name === 'react') {
              return {
                createElement: () => null,
                useState: () => [0, () => {}],
                useRef: () => ({ current: null }),
                useEffect: () => {},
                useMemo: (fn) => fn(),
                useCallback: (fn) => fn,
                Fragment: 'Fragment',
              }
            }
            if (name === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null }
            throw new Error('意外的 require：' + name)
          })
        },
      },
    },
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: 'client.js' })
  assert.ok(exported, 'client.js 应该通过 __ModuleLoader__ 导出 factory 结果')
  assert.ok(exported.__test, 'factory 结果应带 __test 缝')
  return { exported, sandbox }
}

const LOADED = loadPlugin()
const { createStore, hostIsSending, COPY } = LOADED.exported.__test

/**
 * 起一个 store + 假输入框 + 假 fetch。
 * box.draft 是宿主输入框内容的唯一真相；box.writes 记录我们对它的每次写入。
 * fetch 必须装进沙箱（client.js 在 vm 里解析的是沙箱全局），不是 globalThis。
 */
function harness(responses = [{ ok: true, text: 'POLISHED' }]) {
  const store = createStore()
  const box = { draft: '', writes: [] }
  const requests = []

  LOADED.sandbox.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body.text)
    const next = typeof responses === 'function'
      ? responses(requests.length - 1, body.text)
      : responses[requests.length - 1]
    if (next && next.delay) await new Promise((r) => setTimeout(r, next.delay))
    if (next && next.status && next.status >= 400) {
      return { ok: false, status: next.status, json: async () => next.body || { ok: false, message: 'boom' } }
    }
    return { ok: true, status: 200, json: async () => next }
  }

  store.registerIo({
    draft: () => box.draft,
    setDraft: (text) => { box.draft = text; box.writes.push(text) },
    sessionId: 'session-test',
  })

  return { store, box, requests, t: COPY.zh }
}

/** 等本轮所有 microtask / 定时器排空，让 async run() 走完。 */
async function settle() {
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setTimeout(r, 0))
}

/** 宿主一轮提交：进入发送态再落定；commit=true 时模拟 commit-draft 清空草稿。 */
function hostSend(store, box, { commit, t }) {
  store.observeInput({ draft: box.draft, phase: 'sending' }, t)
  store.observeInput({ draft: box.draft, phase: 'submitting' }, t)
  if (commit) box.draft = ''
  store.observeInput({ draft: box.draft, phase: 'plain' }, t)
}

test('优化成功：记录成形（canUndo），输入框是结果', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  const s = store.get()
  assert.equal(s.phase, 'polished')
  assert.equal(s.canUndo, true, '优化成功后必须显示撤销')
  assert.equal(s.original, 'RAW-A')
  assert.equal(box.draft, 'POLISHED-A')
})

test('再点菱形 = 撤销：回到本轮原文、菱形回空心、不发任何请求', async () => {
  const { store, box, requests, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()
  assert.equal(store.get().canUndo, true, '第一下之后菱形应是实心（可撤销）')
  const before = requests.length

  // 第二下还是同一枚菱形，这一下是撤销。
  store.press(t)

  assert.equal(box.draft, 'RAW-A', '撤销恢复的是本轮优化前原文')
  assert.equal(store.get().phase, 'idle')
  assert.equal(store.get().canUndo, false, '撤销后菱形回空心')
  assert.equal(requests.length, before, '撤销不得发任何请求')
  assert.equal(store.get().hint.text, t.restored)
})

test('发送成功：记录与撤销一起销毁，回到可发起下一轮的初始态', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  hostSend(store, box, { commit: true, t })

  const s = store.get()
  assert.equal(s.phase, 'idle', '发送成功后回到初始态')
  assert.equal(s.canUndo, false, '发送后必须失去撤销能力')
  assert.equal(s.original, '', '不能留下本轮原文')
  assert.equal(s.optimized, '')
  assert.equal(s.hint.text, t.sentCleared)
})

test('发送失败：保留结果与撤销，给出明确失败反馈', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  // 宿主失败：相位回落，但草稿仍是优化结果（没有 commit）。
  hostSend(store, box, { commit: false, t })

  const s = store.get()
  assert.equal(s.phase, 'polished', '失败不销毁本轮状态')
  assert.equal(s.canUndo, true, '失败后必须仍能撤销')
  assert.equal(box.draft, 'POLISHED-A', '失败时内容一个字节都不能动')
  assert.equal(s.original, 'RAW-A', '本轮原文仍可撤回')
  assert.equal(s.hint.text, t.sendFailedKeep)
  assert.equal(s.hint.tone, 'error', '失败要给明确反馈')
})

test('发送失败后再点菱形 = 撤销，仍回到本轮原文', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()
  hostSend(store, box, { commit: false, t })
  assert.equal(store.get().canUndo, true, '失败后记录必须还在')

  store.press(t)

  assert.equal(box.draft, 'RAW-A')
  assert.equal(store.get().canUndo, false)
})

test('发送失败后改字再点菱形：按新内容优化，不回退', async () => {
  const { store, box, requests, t } = harness([
    { ok: true, text: 'POLISHED-A' },
    { ok: true, text: 'POLISHED-A2' },
  ])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()
  hostSend(store, box, { commit: false, t })

  // 用户把结果改成自己要的样子，记录随之作废。
  box.draft = 'POLISHED-A 再收紧一点'
  store.observeInput({ draft: 'POLISHED-A 再收紧一点', phase: 'plain' }, t)
  assert.equal(store.get().canUndo, false)

  store.press(t)
  await settle()

  assert.equal(requests.length, 2)
  assert.equal(requests[1], 'POLISHED-A 再收紧一点', '优化的是改后的内容')
  assert.equal(box.draft, 'POLISHED-A2')
  assert.ok(!box.writes.includes('RAW-A'), '不得把旧原文写回去')
})

test('主链：优化 → 发送成功 → 再次优化不回退、无旧记录干扰', async () => {
  const { store, box, requests, t } = harness([
    { ok: true, text: 'POLISHED-A' },
    { ok: true, text: 'POLISHED-B' },
  ])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()
  hostSend(store, box, { commit: true, t })
  assert.equal(store.get().canUndo, false)

  box.draft = 'RAW-B'
  store.observeInput({ draft: 'RAW-B', phase: 'plain' }, t)
  const mark = box.writes.length
  store.press(t)
  await settle()

  assert.equal(requests.length, 2)
  assert.equal(requests[1], 'RAW-B', '第二轮必须基于当前内容')
  assert.strictEqual(box.draft, 'POLISHED-B')
  assert.deepEqual(box.writes.slice(mark), ['POLISHED-B'], '第二轮只写新结果')
  assert.ok(!box.writes.slice(mark).includes('RAW-A'), '不得回退到上次优化前的原文')
  assert.ok(!box.writes.slice(mark).includes('POLISHED-A'), '也不得复活上次结果')
})

test('手动改动输入框：记录作废、撤销消失，再点按改后内容优化', async () => {
  const { store, box, requests, t } = harness([
    { ok: true, text: 'POLISHED-A' },
    { ok: true, text: 'POLISHED-B' },
  ])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  box.draft = 'POLISHED-A 再补一句'
  store.observeInput({ draft: 'POLISHED-A 再补一句', phase: 'plain' }, t)

  assert.equal(store.get().canUndo, false, '内容变了就不能再撤销')
  assert.equal(store.get().hint.text, t.draftChanged)

  store.press(t)
  await settle()
  assert.equal(requests[1], 'POLISHED-A 再补一句')
  assert.ok(!box.writes.includes('RAW-A'))
})

test('撤销兜底：草稿被绕过观察改过时，undo 也不写回', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  // 绕过 observeInput 直接改草稿，模拟时序竞态：undo 自己必须再校验一次，
  // 不能只依赖 observeInput 已经把 canUndo 清掉。这里故意直调 undo 来测这层兜底。
  box.draft = '用户新输入'
  store.undo(t)

  assert.equal(box.draft, '用户新输入', '绝不能覆盖用户的新输入')
  assert.equal(store.get().canUndo, false)
  assert.equal(store.get().hint.text, t.undoUnavailable)
})

test('优化在途时草稿被改动：结果丢弃，不写进已清空的输入框', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A', delay: 20 }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  assert.equal(store.get().phase, 'loading')

  store.observeInput({ draft: 'RAW-A', phase: 'sending' }, t)
  box.draft = ''
  store.observeInput({ draft: '', phase: 'plain' }, t)
  await new Promise((r) => setTimeout(r, 40))
  await settle()

  assert.equal(store.get().phase, 'idle')
  assert.equal(store.get().canUndo, false)
  assert.equal(box.draft, '', '结果必须丢弃')
  assert.ok(!box.writes.includes('POLISHED-A'))
  assert.equal(store.get().hint.text, t.staleResult)
})

test('优化失败：撤销隐藏、草稿不动、再点用同一原文重试', async () => {
  const { store, box, requests, t } = harness([
    { status: 502, body: { ok: false, code: 'model-error', message: '模型调用失败' } },
    { ok: true, text: 'POLISHED-A' },
  ])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  assert.equal(store.get().phase, 'error')
  assert.equal(store.get().canUndo, false, '没有结果就没有可撤销的东西')
  assert.equal(box.draft, 'RAW-A', '失败时草稿不动')

  store.press(t)
  await settle()
  assert.equal(requests[1], 'RAW-A')
  assert.equal(box.draft, 'POLISHED-A')
})

test('发送中：撤销被禁用（hostBusy），落定后恢复可用', async () => {
  const { store, box, t } = harness([{ ok: true, text: 'POLISHED-A' }])

  box.draft = 'RAW-A'
  store.observeInput({ draft: 'RAW-A', phase: 'plain' }, t)
  store.press(t)
  await settle()

  store.observeInput({ draft: 'POLISHED-A', phase: 'sending' }, t)
  const during = store.get()
  assert.equal(during.canUndo, true, '发送期间记录仍然在，按钮不能凭空消失')
  assert.equal(during.hostBusy, true, '发送期间按钮需禁用，避免和宿主 commit 抢写')

  // 发送失败落定：草稿仍是结果 → 保留撤销，且解除禁用
  store.observeInput({ draft: 'POLISHED-A', phase: 'plain' }, t)
  const after = store.get()
  assert.equal(after.hostBusy, false, '落定后必须解除禁用')
  assert.equal(after.canUndo, true)
})

test('hostIsSending 只认宿主真正的三个提交相位', () => {
  assert.equal(hostIsSending('plain'), false)
  assert.equal(hostIsSending('claimed'), false)
  assert.equal(hostIsSending('adjudicating'), true)
  assert.equal(hostIsSending('submitting'), true)
  assert.equal(hostIsSending('sending'), true)
  assert.equal(hostIsSending(undefined), false)
})
