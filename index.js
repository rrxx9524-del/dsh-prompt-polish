// dsh-prompt-polish —— Host 半边
//
// 做三件事：
//   1. 把用户的大白话交给宿主**已有的** llm 服务改写，再把结果原样回给界面。
//   2. 暴露「这台机器上有哪些 provider / model 可选」给设置页。
//   3. 记住用户在设置页选的优化模型（存插件自己的 JSON，不动 profile 的 patch）。
//
// 设计立场（与「不重复开发一套 AI 请求系统」这条要求对齐）：
//   - 不 import @deepseek-ai/dsh-llm：本插件是可 link 的独立包，跨包 import 在本机
//     profile 里解析不到。GenerateOptions.messages 接受 RequestUserInput 形状
//     ({ role: 'user', content: [...] })，裸对象就是合法入参。
//   - 模型路由：设置里指定了就用指定的；没指定就沿用**当前会话自己的** provider/model，
//     再回落到 agentDefaultModel —— 不写死任何模型名。
//   - 配置存 $DSH_HOME/prompt-polish.json，不写 profile 的 cordis.patch.yml：那属于用户
//     的文件，改它还会触发本插件重启（选个模型不该把插件重载一遍）。
//   - 不落盘会话数据、不写会话日志、不动草稿：失败一律只回错误。
//
// 路由：
//   POST /api/dsh-prompt-polish/optimize  { text, sessionId? } -> { ok, text, provider, model, source }
//   GET  /api/dsh-prompt-polish/models                         -> { ok, selection, providers[], error? }
//   GET  /api/dsh-prompt-polish/config                         -> { ok, selection, path }
//   POST /api/dsh-prompt-polish/config    { mode, provider, model } -> { ok, selection, path }
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const name = 'dsh-prompt-polish';
export const inject = ['webServer'];

const ROUTE = '/api/dsh-prompt-polish/optimize';
const MODELS_ROUTE = '/api/dsh-prompt-polish/models';
const CONFIG_ROUTE = '/api/dsh-prompt-polish/config';
// 接口协议号：client 用它识别「页面已刷新、宿主没重启」的错配。
const PROTO = 2;

/** 单次输入上限。超了直接拒绝，绝不静默截断（截断等于偷偷改需求）。 */
const MAX_INPUT_CHARS = 8000;
/** 请求体上限：中文按 UTF-8 三字节算，8000 字约 24KB，留足余量。 */
const MAX_BODY_BYTES = 64 * 1024;
/** 整次优化（含排队）的硬上限。 */
const TIMEOUT_MS = 90_000;
const MAX_TOKENS = 1600;
/** 设置页下拉的规模上限：某家 provider 返回上千条时不把页面撑爆。 */
const MAX_PROVIDERS = 50;
const MAX_MODELS_PER_PROVIDER = 80;
const MAX_NAME_CHARS = 200;

const SYSTEM_PROMPT = `你是一名专业的提示词工程师。用户会用口语化、零散甚至不完整的方式描述自己的需求。请理解用户真正想表达的意思，将其整理成清晰、准确、专业且可直接执行的提示词。

优化规则：

1. 忠实保留用户的原始意图、功能需求和限制，不得擅自增加、删除或改变重要需求。
2. 优化语言表达和逻辑结构，让 AI 能够准确理解用户想做什么，以及具体应该怎么做。
3. 合理补充原文中能够明确推导出的操作顺序、触发条件、执行逻辑和必要的异常处理，不要凭空编造。
4. 将模糊的描述适当具体化，但不能改变用户原本的想法。
5. 对于无法确定的关键信息，标注「待确认」，不要自行猜测。
6. 保留原文中的专有名词、数字、文件名、变量名、技术术语及具体参数，不得擅自修改。
7. 用户使用中文时，使用中文输出。
8. 根据需求复杂程度控制篇幅。简单需求保持简洁，复杂需求适当细化，不要为了显得专业而过度扩写。

输出要求：
只输出优化后的提示词正文，不要解释、不要前言、不要结束语，不要使用 Markdown 代码围栏。`;

/** 开关打开且真读到了历史时换这一段：允许把指代解析成上文里的具体内容。 */
const SYSTEM_PROMPT_WITH_CONTEXT = `你是一名专业的提示词工程师。用户会用口语化、零散甚至不完整的方式描述自己的需求。请结合当前消息和相关历史对话，理解用户真正想表达的意思，将其整理成清晰、准确、专业且可直接执行的提示词。

你会收到【本对话最近几轮】和【要改写的这一条】两部分内容。

优化规则：

1. 当前消息是本次改写的核心对象，历史对话仅用于理解背景、补全指代和继承仍然有效的要求，不得混入无关话题。
2. 准确理解「这个」「那个」「继续」「再改一下」等表达，结合上下文确定具体对象和修改方向。
3. 忠实保留用户的原始意图、功能需求和限制，不得擅自增加、删除或改变重要需求。
4. 用户之前明确提出且仍然有效的要求应当保留；用户最新明确提出的修改优先。
5. AI 曾经提出但用户没有明确认可的建议，不得直接视为用户的需求。
6. 合理补充能够从当前消息和历史对话中推导出的操作顺序、执行逻辑和必要的异常处理，不要凭空编造。
7. 将模糊的描述适当具体化，但不能改变用户原本的想法。无法确定的关键信息标注「待确认」。
8. 保留专有名词、数字、文件名、变量名、技术术语及具体参数，不得擅自修改。
9. 根据需求复杂程度控制篇幅。简单需求保持简洁，复杂需求适当细化，不要为了显得专业而过度扩写。

输出要求：
只输出优化后的提示词正文，不要解释、不要前言、不要结束语，不要使用 Markdown 代码围栏。`;

// ── 配置：$DSH_HOME/prompt-polish.json ───────────────────────────────────────

function configPath() {
  const home = process.env.DSH_HOME && String(process.env.DSH_HOME).trim()
    ? String(process.env.DSH_HOME).trim()
    : path.join(os.homedir(), '.dsh');
  return path.join(home, 'prompt-polish.json');
}

const DEFAULT_SELECTION = { mode: 'auto', provider: '', model: '' };
/** 「改写时是否读本对话的历史」——只影响本插件，不碰对话本身。默认关（与改动前行为一致）。 */
const DEFAULT_CONTEXT = { enabled: false };
/** 带上文时的硬上限：条数与字符数，避免把历史整段塞进一次改写。 */
const CONTEXT_MAX_TURNS = 6;
const CONTEXT_MAX_CHARS = 4000;
const CONTEXT_TAIL_CHARS = 500;

function normalizeSelection(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const mode = src.mode === 'fixed' ? 'fixed' : 'auto';
  const provider = typeof src.provider === 'string' ? src.provider.trim() : '';
  const model = typeof src.model === 'string' ? src.model.trim() : '';
  // fixed 缺一半就退回 auto：半截配置只会让每次改写都失败。
  if (mode === 'fixed' && (provider === '' || model === '')) return { ...DEFAULT_SELECTION };
  return { mode, provider: mode === 'fixed' ? provider : '', model: mode === 'fixed' ? model : '' };
}

function normalizeContext(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return { enabled: src.enabled === true };
}

function readConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return {
        selection: normalizeSelection(raw.selection !== undefined ? raw.selection : raw),
        context: normalizeContext(raw.context),
      };
    }
  } catch { /* 文件不存在或损坏：按默认值 */ }
  return { selection: { ...DEFAULT_SELECTION }, context: { ...DEFAULT_CONTEXT } };
}

/** 非破坏性写盘：只覆盖本插件字段，保留文件里其它键（可能是别的版本写的）。 */
function writeConfig(next) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let base = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) base = raw;
  } catch { /* 从空对象开始 */ }
  const out = { ...base, selection: next.selection, context: next.context };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n', 'utf8');
  return file;
}

// ── HTTP 小工具 ──────────────────────────────────────────────────────────────

function sendJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(data.length),
  });
  res.end(data);
}

function isLoopback(req) {
  const ra = (req.socket && req.socket.remoteAddress) || '';
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
}

/** 浏览器侧只允许同源调用：跨站页面拿不到这些接口。 */
function sameOrigin(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  try {
    const url = new URL(origin);
    if (url.host !== (req.headers && req.headers.host)) return false;
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('payload too large'), { code: 'too-large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { code: 'bad-body' }));
      }
    });
    req.on('error', reject);
  });
}

/** 每个路由共用的守卫：回环 + 同源。返回 false 表示已经写过响应。 */
function guard(req, res) {
  if (!isLoopback(req)) { res.writeHead(403); res.end('forbidden'); return false; }
  if (!sameOrigin(req)) {
    sendJson(res, 403, { ok: false, code: 'foreign-origin', message: 'forbidden origin' });
    return false;
  }
  return true;
}

// ── 模型路由 ────────────────────────────────────────────────────────────────

/**
 * 决定这次用哪个模型。
 * 顺序：① 设置里指定的固定模型 → ② 当前会话自己的 provider/model → ③ 宿主默认模型。
 * source 会随响应回传，方便界面区分「你选的那个模型坏了」和「对话模型有问题」。
 */
function resolveRoute(ctx, sessionId, selection) {
  const fixed = normalizeSelection(selection);
  if (fixed.mode === 'fixed') {
    return { provider: fixed.provider, model: fixed.model, source: 'fixed' };
  }
  if (typeof sessionId === 'string' && sessionId !== '') {
    try {
      const options = ctx.get('agents')?.get(sessionId)?.options;
      if (options && typeof options.provider === 'string' && options.provider !== ''
        && typeof options.model === 'string' && options.model !== '') {
        return { provider: options.provider, model: options.model, source: 'session' };
      }
    } catch { /* 会话没活起来就往下走 */ }
  }
  try {
    const current = ctx.get('agentDefaultModel')?.currentSelection();
    if (current && typeof current.provider === 'string' && current.provider !== ''
      && typeof current.model === 'string' && current.model !== '') {
      return { provider: current.provider, model: current.model, source: 'default' };
    }
  } catch { /* ignore */ }
  return undefined;
}

/**
 * 改写时不需要深思：这个模型若声明了 reasoning efforts 就取最低档。
 * 高档思考会吃掉整个输出预算，换来一条空消息（dsh-better-sidebar 踩过同一个坑）。
 */
async function lowestEffort(llm, route) {
  if (typeof llm.resolveModelInfo !== 'function') return undefined;
  try {
    const info = await llm.resolveModelInfo(route.provider, route.model);
    const efforts = info && info.reasoning && info.reasoning.efforts;
    if (!Array.isArray(efforts) || efforts.length === 0) return undefined;
    const first = efforts[0];
    return first && typeof first.id === 'string' ? first.id : undefined;
  } catch {
    return undefined;
  }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 把 llm.listProviders()/listModels() 的返回整理成设置页要的形状。单家失败不影响整表。 */
async function collectProviders(llm) {
  const providers = [];
  const warnings = [];
  if (typeof llm.listProviders !== 'function') return { providers, warnings };

  let raw = [];
  try {
    raw = llm.listProviders();
    if (!Array.isArray(raw)) raw = [];
  } catch (error) {
    warnings.push('读取 provider 失败：' + String((error && error.message) || error));
    return { providers, warnings };
  }

  const seen = new Set();
  for (const entry of raw.slice(0, MAX_PROVIDERS)) {
    const id = textOf(entry && entry.id);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);

    let models = [];
    try {
      const list = typeof llm.listModels === 'function' ? await llm.listModels(id) : [];
      if (Array.isArray(list)) {
        const usedModel = new Set();
        for (const model of list.slice(0, MAX_MODELS_PER_PROVIDER)) {
          const modelId = textOf(model && model.id);
          if (modelId === '' || usedModel.has(modelId)) continue;
          usedModel.add(modelId);
          models.push({ id: modelId, name: textOf(model && model.name) || modelId });
        }
      }
    } catch (error) {
      // 一家挂了不该让整页空掉：记一条，继续下一家。
      warnings.push(id + '：' + String((error && error.message) || error));
    }
    models.sort((a, b) => a.name.localeCompare(b.name));
    providers.push({ id, name: textOf(entry && entry.name) || id, models });
  }

  providers.sort((a, b) => a.name.localeCompare(b.name));
  return { providers, warnings };
}

// ── 上下文装配：只在开关打开时读本对话历史 ─────────────────────────────────
//
// 立场：只读 user / assistant 的文本块。
//   - 不读 system / developer（那是系统提示，塞进去等于把宿主的人设抄一遍）；
//   - 不读 tool 消息与 tool-call 块（工具输出可能是几百行日志，一次改写用不上）；
//   - 条数与字符都有硬上限，超了从**最旧的那条开始丢**。
// 任何一步失败都不抛给调用方：改写照常进行，只是不带历史。

/** 从一条 Message 里取出可用的纯文本；不合适的角色/块返回空串。 */
function messageText(message) {
  if (!message || typeof message !== 'object') return '';
  const role = message.role;
  if (role !== 'user' && role !== 'assistant') return '';
  const content = message.content;
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * 把最近几轮整理成一段「上文」。
 * @returns {{ used: boolean, reason?: string, turns: number, chars: number, text: string }}
 */
function collectHistory(ctx, sessionId) {
  const empty = (reason) => ({ used: false, reason, turns: 0, chars: 0, text: '' });
  if (typeof sessionId !== 'string' || sessionId === '') return empty('no-session');

  let messages;
  try {
    const session = ctx.get('sessions')?.get(sessionId);
    if (!session || typeof session.deriveMessages !== 'function') return empty('no-session');
    messages = session.deriveMessages();
  } catch {
    return empty('read-failed');
  }
  if (!Array.isArray(messages) || messages.length === 0) return empty('empty-history');

  const picked = [];
  let chars = 0;
  // 从最新往回取，凑够条数或字符就停；最后再翻回时间正序。
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (picked.length >= CONTEXT_MAX_TURNS) break;
    let text = messageText(messages[i]);
    if (text === '') continue;
    if (text.length > CONTEXT_TAIL_CHARS) text = text.slice(-CONTEXT_TAIL_CHARS);
    if (chars + text.length > CONTEXT_MAX_CHARS) break;
    picked.push({ role: messages[i].role, text });
    chars += text.length;
  }
  if (picked.length === 0) return empty('empty-history');

  picked.reverse();
  const text = picked
    .map((item) => (item.role === 'user' ? '用户：' : '助手：') + item.text)
    .join('\n\n');
  return { used: true, turns: picked.length, chars: chars, text };
}

// ── 插件主体 ────────────────────────────────────────────────────────────────

export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    const route = (p, handler) => webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: p, handler }),
      'dsh-prompt-polish: route ' + p,
    );
    route(ROUTE, handleOptimize);
    route(MODELS_ROUTE, handleModels);
    route(CONFIG_ROUTE, handleConfig);
  });

  /** 设置页的模型目录。 */
  async function handleModels(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return; }
    }
    if (!guard(req, res)) return;
    const current = readConfig();
    const llm = ctx.get('llm');
    if (!llm) {
      sendJson(res, 200, {
        ok: true, proto: PROTO, selection: current.selection, context: current.context, providers: [],
        error: '宿主没有可用的模型服务',
      });
      return;
    }
    const collected = await collectProviders(llm);
    sendJson(res, 200, {
      ok: true,
      proto: PROTO,
      selection: current.selection,
      context: current.context,
      providers: collected.providers,
      ...(collected.warnings.length ? { error: collected.warnings.join('；') } : {}),
    });
  }

  /** 设置页读写「用哪个模型优化 / 是否读上下文」。 */
  async function handleConfig(req, res) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (!guard(req, res)) return;
      const current = readConfig();
      sendJson(res, 200, {
        ok: true, proto: PROTO,
        selection: current.selection,
        context: current.context,
        path: configPath(),
      });
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, HEAD, POST' }); res.end(); return; }
    if (!guard(req, res)) return;

    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      const tooLarge = error && error.code === 'too-large';
      sendJson(res, tooLarge ? 413 : 400, {
        ok: false,
        code: tooLarge ? 'too-large' : 'bad-body',
        message: tooLarge ? '请求体太大' : '请求体不是合法 JSON',
      });
      return;
    }

    // 局部合并：client 可以只发其中一项（改开关不能把模型清掉，反过来也一样）。
    const current = readConfig();
    let selection = current.selection;
    let context = current.context;

    if (body && body.mode !== undefined) {
      const mode = typeof body.mode === 'string' ? body.mode : '';
      if (mode !== 'auto' && mode !== 'fixed') {
        sendJson(res, 400, { ok: false, code: 'bad-mode', message: 'mode 只能是 auto 或 fixed' });
        return;
      }
      if (mode === 'auto') {
        selection = { mode: 'auto', provider: '', model: '' };
      } else {
        const provider = textOf(body.provider);
        const model = textOf(body.model);
        if (provider === '' || model === '') {
          sendJson(res, 400, { ok: false, code: 'missing-model', message: '固定模型必须同时给出 provider 和 model' });
          return;
        }
        if (provider.length > MAX_NAME_CHARS || model.length > MAX_NAME_CHARS) {
          sendJson(res, 400, { ok: false, code: 'too-long', message: 'provider / model 名字太长' });
          return;
        }
        selection = { mode: 'fixed', provider, model };
      }
    }

    if (body && body.useContext !== undefined) {
      if (typeof body.useContext !== 'boolean') {
        sendJson(res, 400, { ok: false, code: 'bad-context', message: 'useContext 必须是布尔值' });
        return;
      }
      context = { enabled: body.useContext };
    }

    try {
      writeConfig({ selection, context });
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        code: 'write-failed',
        message: '写入配置失败：' + String((error && error.message) || error),
      });
      return;
    }
    sendJson(res, 200, { ok: true, proto: PROTO, selection, context, path: configPath() });
  }

  /** 改写：点菱形就是调它。 */
  async function handleOptimize(req, res) {
    if (!isLoopback(req)) { res.writeHead(403); res.end('forbidden'); return; }
    if (req.method === 'GET' || req.method === 'HEAD') {
      sendJson(res, 200, { ok: true, proto: PROTO });
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, HEAD, POST' }); res.end(); return; }
    if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, code: 'foreign-origin', message: 'forbidden origin' }); return; }

    let body;
    try {
      body = await readBody(req);
    } catch (error) {
      const code = error && error.code;
      if (code === 'too-large') {
        sendJson(res, 413, { ok: false, code: 'too-long', message: '内容太长，请精简后再优化' });
      } else {
        sendJson(res, 400, { ok: false, code: 'bad-body', message: '请求体不是合法 JSON' });
      }
      return;
    }

    const text = typeof body.text === 'string' ? body.text : '';
    const source = text.trim();
    if (source === '') {
      sendJson(res, 400, { ok: false, code: 'empty', message: '输入框是空的，先写两句再优化' });
      return;
    }
    if (source.length > MAX_INPUT_CHARS) {
      sendJson(res, 413, {
        ok: false,
        code: 'too-long',
        message: '内容太长（上限 ' + MAX_INPUT_CHARS + ' 字，当前 ' + source.length + ' 字），请精简后再优化',
      });
      return;
    }

    const llm = ctx.get('llm');
    if (!llm || typeof llm.stream !== 'function') {
      sendJson(res, 503, { ok: false, code: 'no-llm', message: '宿主没有可用的模型服务' });
      return;
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
    const config = readConfig();
    const route = resolveRoute(ctx, sessionId, config.selection);
    if (!route) {
      sendJson(res, 503, { ok: false, code: 'no-model', message: '还没有选定模型：去设置里指定一个，或在这个对话里选一个模型' });
      return;
    }

    // 开关每次请求现读，所以设置里一改，下一次点菱形就生效（无需重启/刷新）。
    const history = config.context.enabled ? collectHistory(ctx, sessionId) : { used: false, turns: 0, chars: 0, text: '' };
    const contextUsed = config.context.enabled
      ? { enabled: true, used: history.used, turns: history.turns, chars: history.chars, ...(history.reason ? { reason: history.reason } : {}) }
      : { enabled: false, used: false, turns: 0, chars: 0 };
    const systemPrompt = history.used ? SYSTEM_PROMPT_WITH_CONTEXT : SYSTEM_PROMPT;
    const userText = history.used
      ? '【本对话最近几轮】\n' + history.text + '\n\n【要改写的这一条】\n' + source
      : source;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', onClose);

    let out = '';
    let finishKind = 'unknown';
    try {
      const effort = await lowestEffort(llm, route);
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        system: systemPrompt,
        messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
        maxTokens: MAX_TOKENS,
        signal: controller.signal,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      });
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') out += chunk.text;
        else if (chunk.type === 'finish' && chunk.reason && typeof chunk.reason.kind === 'string') {
          finishKind = chunk.reason.kind;
        }
      }
    } catch (error) {
      clearTimeout(timer);
      res.removeListener('close', onClose);
      if (res.writableEnded) return;
      const aborted = error && (error.name === 'AbortError' || controller.signal.aborted);
      const raw = String((error && error.message) || error);
      // 设置里指定的模型挂了必须说清楚是那个模型的问题，且**不回退**到别的模型：
      // 悄悄换模型等于用户不知道自己看到的答案是谁写的。
      const fixedHint = route.source === 'fixed'
        ? '（设置里选的优化模型 ' + route.provider + ' / ' + route.model + ' 可能已失效，去设置里换一个或改回「跟随当前对话」）'
        : '';
      sendJson(res, aborted ? 504 : 502, {
        ok: false,
        code: aborted ? 'timeout' : (route.source === 'fixed' ? 'fixed-model-failed' : 'model-error'),
        message: aborted
          ? '模型超过 ' + Math.round(TIMEOUT_MS / 1000) + ' 秒没有回完，原文没有改动' + fixedHint
          : '模型调用失败：' + raw + fixedHint,
        finish: finishKind,
        provider: route.provider,
        model: route.model,
        source: route.source,
        contextUsed,
      });
      return;
    }
    clearTimeout(timer);
    res.removeListener('close', onClose);
    if (res.writableEnded) return;

    const result = out.trim();
    if (result === '') {
      sendJson(res, 502, {
        ok: false,
        code: 'empty-result',
        message: '模型返回了空内容（finish=' + finishKind + '），原文没有改动',
        finish: finishKind,
        provider: route.provider,
        model: route.model,
        source: route.source,
        contextUsed,
      });
      return;
    }
    if (finishKind === 'error' || finishKind === 'aborted') {
      sendJson(res, 502, {
        ok: false,
        code: 'model-error',
        message: '模型这次没答完（finish=' + finishKind + '），原文没有改动',
        finish: finishKind,
        provider: route.provider,
        model: route.model,
        source: route.source,
        contextUsed,
      });
      return;
    }

    sendJson(res, 200, {
      ok: true,
      proto: PROTO,
      text: result,
      provider: route.provider,
      model: route.model,
      source: route.source,
      contextUsed,
    });
  }
}
