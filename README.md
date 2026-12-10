# dsh-prompt-polish

给 DSH 对话输入区加一枚**菱形图标按钮**：把大白话描述改写成清晰、专业、可执行的提示词。

只有这一枚按钮，没有面板：

| 点击次数 | 输入框 |
|---|---|
| 第 1 次 | 文字**直接换成**改写后的提示词（菱形由空心变实心） |
| 第 2 次 | 变回你点击前的**完整原文**（按字符完全一致，菱形回到空心） |

- 空心=可改写，旋转=正在改写（按钮禁用，不重复请求），实心=已改写可撤销（再点即撤销），红色=失败（再点即重试）。
- **永不自动发送**：全程不调用 `submit`，发送权始终在用户手里；撤销也不发任何请求。
- 输入为空 / 超 8000 字：不发请求，只给一行提示。
- 改写失败：输入框一个字节都不动。
- 换会话会清空状态，不会把上个对话的原文带到新对话。

## 四种状态

「本轮记录」= 优化前原文 + 写进输入框的优化结果。菱形那一下是优化还是撤销，完全由这份记录决定。

| 状态 | 进入 | 菱形 | 输入框 |
|---|---|---|---|
| 可优化 | 初始 / 撤销后 / 发送成功后 | 空心，点了发起优化 | 你的内容 |
| 优化中 | 点了菱形，请求在途 | 旋转、禁用 | 未改动 |
| 可撤销 | 优化成功写入 | 实心，**再点即撤销** | 优化结果 |
| 失败 | 优化请求失败 | 红色，再点重试 | 原样未动 |

- **发送成功**（宿主提交后清空草稿）→ 销毁本轮记录，菱形回空心，可直接发起下一轮。
- **发送失败或超时**（相位回落但草稿仍在）→ **保留**结果与记录，菱形仍是实心，再点仍能撤销；同时给明确失败提示。
- **手动改动输入框** → 记录作废、菱形回空心，避免把旧原文覆盖到你的新输入上。
- **撤销时若内容已被改过** → 不写回（不覆盖你的输入），只作废记录并说明。
- **发送中** → 菱形暂时禁用，避免和宿主的草稿提交抢写。

优化请求还没回来时如果输入框已被改变（例如你直接发送了），返回的结果会被丢弃，不会写进已经变空的输入框。

## 设置页（设置 → AI 提示词优化）

| 项 | 说明 |
|---|---|
| 优化模型 | 下拉选 provider / model，或保持「跟随当前对话」。选完立即保存。 |
| 读取上下文 | 开关。开启后改写会参考本对话最近几轮（最多 6 条、合计 ≤4000 字，只取 user/assistant 文本）。**默认关闭**；切换立即生效，不影响对话本身的上下文。 |

配置存在 `$DSH_HOME/prompt-polish.json`：

```json
{
  "selection": { "mode": "auto", "provider": "", "model": "" },
  "context": { "enabled": false }
}
```

写盘是**局部合并**：只改模型不会动开关，只改开关也不会动模型；文件里其它键原样保留。

## 结构

```
index.js          Host 半边：optimize / models / config 三个路由
client.js         Client 半边：工具栏菱形 + 一行自动消失的提示 + 设置页
cordis.patch.yml  bundle 行声明
locale/{zh,en}.json  插件管理页显示用的标题与描述
icon.svg          插件图标（菱形 + 星光）
test/store.test.mjs  客户端状态机的单测（node --test）
```

## 测试

```
node --test test/
```

单测用 `node:vm` 起一个沙箱，桩掉 `window.__ModuleLoader__`、`document`、`react`、`fetch`，直接驱动 `client.js` 导出的 `__test.createStore`，按宿主真实的提交相位序列（`sending` → `plain`）跑「优化 → 发送 → 再优化」整条链。不依赖浏览器、不联网。

`__test` 是 factory 返回值上多出的一个键，宿主只读 `inject` / `apply`，不受影响。

## 接口

`POST /api/dsh-prompt-polish/optimize`

```json
{ "text": "大白话原文", "sessionId": "session-...（可选）" }
```

成功 `200`：

```json
{ "ok": true, "text": "...", "provider": "...", "model": "...", "source": "fixed|session|default",
  "contextUsed": { "enabled": true, "used": true, "turns": 6, "chars": 259 } }
```

`contextUsed.used === false` 时带 `reason`（`no-session` / `empty-history` / `read-failed`）：开关开着但确实没读到历史时，界面会明说这次只按当前输入改写，不假装读过。

失败带 `ok:false` 与 `code`：

| code | HTTP | 含义 |
|---|---|---|
| `empty` | 400 | 原文为空白 |
| `too-long` | 413 | 超过 8000 字或请求体过大（不截断） |
| `no-llm` / `no-model` | 503 | 宿主没有模型服务，或没有可用模型 |
| `fixed-model-failed` | 502 | 设置里指定的模型不可用（**不回退**到别的模型，提示去设置换） |
| `model-error` | 502 | 模型报错 / 未答完 |
| `empty-result` | 502 | 模型回了空内容 |
| `timeout` | 504 | 超过 90 秒 |

`GET /api/dsh-prompt-polish/models` → `{ selection, context, providers: [{ id, name, models: [{ id, name }] }] }`。单家 provider 拉模型失败只记进 `error`，不影响整表。

`GET|POST /api/dsh-prompt-polish/config` → `{ selection, context, path }`。POST 接受 `mode` / `provider` / `model` / `useContext` 的**任意子集**。

## 复用而非重造

- 模型调用走宿主 `ctx.get('llm').stream(...)`，不新建 HTTP 客户端、不读 API Key。
- 模型路由：设置指定 → 当前会话自己的 `provider/model` → `agentDefaultModel`；不写死模型名。
- 推理档位取该模型声明的最低档，避免高档思考吃光输出预算。
- 读历史只用 `session.deriveMessages()`，只取 user/assistant 的文本块，跳过 system/developer/tool。
- 不改宿主任何核心扩展点（`agent/pre-step`、`system-prompt` 等），对话本身的上下文逻辑零改动。
- 不落盘会话数据、不写会话日志。

## 本地安装

```
plugin_manager install_bundle  target: D:\下载\dsh\dsh-prompt-polish
```

改了 `index.js`（Host）需要重启插件行让新代码生效；改了 `client.js` 刷新页面（Ctrl+R）即可。
