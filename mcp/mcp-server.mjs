#!/usr/bin/env node
/**
 * mcp-server.mjs — 把记忆库暴露成标准 MCP server，实现「跨 Agent 中央大脑」。
 *
 * 目标：DSH 是主要使用者，但 Claude Code / Cursor / Codex / WorkBuddy / 任何
 * 支持 MCP 的客户端都能连同一份 `<memoryDir>`，读写同一套本体。
 *
 * 传输：stdio（MCP 标准，客户端 spawn 本进程）。
 * 并发：多个客户端可能同时写 → 用文件锁（.mcp-write.lock）串行化写入；
 *       读不加锁（正文是 append/整文件替换的原子写，读到旧版可接受）。
 *
 * 暴露的工具（与 DSH 插件同名，语义一致）：
 *   memory_search / memory_recall / memory_write / memory_stats
 *   memory_procedures（程序性记忆检索）/ memory_write_procedure
 *   memory_facts（双时态事实查询）
 *
 * 用法：
 *   node mcp-server.mjs                    # stdio，给 MCP 客户端用
 *   MEMORY_HUB=<dir> node mcp-server.mjs   # 指定库目录
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, openSync, closeSync, unlinkSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

import {
  prepareRetrieval,
  parseIndex,
  parseTriggers,
  truncateByBudget,
  truncateByBudgetPaged,
  extractSection,
} from '../lib/retrieval.mjs'
// 2026-12-14 代码审查：去掉未使用的 `_ef` 别名导入（同一符号重复导入）与
// 从未被调用的 estimateTokens。死 import 会误导后来的读者以为这里用了预算估算。
import { extractFacts, latestValue } from '../lib/temporal-facts.mjs'
import { rankProcedures, createProcedure } from '../lib/temporal-facts.mjs'
import { buildEntityIndex } from '../lib/entity-graph.mjs'
import { planConsolidation } from '../lib/consolidation.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

// ─────────────────────────── 库根解析（不写死路径）
//
// 为什么不能写死（2026-12-14 审计 P0-4）：原来这里是
//   `const HUB = process.env.MEMORY_HUB || '<memoryDir>'`
// 而库会搬家（本机已从 C 盘迁到 D 盘、`~/.dsh/memory` 是 junction）。
// 写死的后果不是报错而是**静默空库**：`memory_search` 返回"命中 0 篇"，
// 模型据此得出"记忆里没有这段历史"——比报错危险得多。
//
// 解析顺序（与 `tools/memory-paths.mjs` 同源）：
//   1. MEMORY_HUB（本进程约定）
//   2. DSH_MEMORY_HUB_DIR（插件那套的库目录覆盖）
//   3. DSH_MEMORY_ROOT + '/dsh'
//   4. %APPDATA%/dsh-memory/paths.json 的 hubDir / root
//   5. ~/.dsh/memory（插件默认；junction 缺失时它本身不成立）
//   6. ~/agent-memory/dsh（迁移后的实体位置，本机现状）
// 判据是「该目录里有 MEMORY.md」；一个都不成立时退回首个候选并记 fallback，
// 让读侧给出明确错误而不是"找到空库"。
const HUB_RESOLUTION = { fallback: false, tried: [], chosen: null };

function resolveHub() {
  const tried = [];
  const cands = [];
  const push = (p, why) => {
    if (!p) return;
    tried.push({ path: p, why });
    cands.push(p);
  };
  push(process.env.MEMORY_HUB, "MEMORY_HUB");
  push(process.env.DSH_MEMORY_HUB_DIR, "DSH_MEMORY_HUB_DIR");
  push(process.env.DSH_MEMORY_ROOT ? join(process.env.DSH_MEMORY_ROOT, "dsh") : null, "DSH_MEMORY_ROOT/dsh");
  if (process.env.APPDATA) {
    try {
      const cfgPath = join(process.env.APPDATA, "dsh-memory", "paths.json");
      if (existsSync(cfgPath)) {
        const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
        if (cfg && typeof cfg.hubDir === "string" && cfg.hubDir) push(cfg.hubDir, "paths.json:hubDir");
        else if (cfg && typeof cfg.root === "string" && cfg.root) push(join(cfg.root, "dsh"), "paths.json:root");
      }
    } catch {
      /* 配置文件坏了不能拦住启动：继续走后面的候选 */
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (home) {
    push(join(home, ".dsh", "memory"), "~/.dsh/memory");
    push(join(home, "agent-memory", "dsh"), "~/agent-memory/dsh");
  }
  for (const p of cands) {
    try {
      if (existsSync(join(p, "MEMORY.md"))) {
        HUB_RESOLUTION.chosen = p;
        return p;
      }
    } catch {}
  }
  HUB_RESOLUTION.fallback = true;
  const first = cands.find(Boolean) || "<memoryDir>";
  HUB_RESOLUTION.chosen = first;
  return first;
}

const HUB = resolveHub();
HUB_RESOLUTION.tried = [];
const LOCK = join(HUB, ".mcp-write.lock");

// ─────────────────────────── MCP 协议骨架（最小实现，无 SDK 依赖）
//
// ⚠ 2026-12-14 审计 P1-7 / P2-1：原骨架有四个会让客户端"永久挂起"的缺陷：
//   ① 畸形 JSON 被 `catch { return }` **静默吞掉**，不回 -32700 ——
//      客户端按规范发请求后等超时，表现为"连上了但不响应"，不可诊断。
//   ② 批量数组 / 畸形请求被当作通知（`id === undefined` 直接 return），同样无响应。
//   ③ 所有错误一律 -32000（未知方法应 -32601、参数错应 -32602）。
//   ④ `handleLine` 是 async 但没有 `.catch` —— 未处理 rejection 在 Node 22/24
//      默认直接让进程崩掉（stdio 关闭时 send 抛 EPIPE 就会触发）。
//      而 buffer 无上限，客户端不发换行时可无限增长。
const MAX_BUFFER = 4 * 1024 * 1024;
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  if (buffer.length > MAX_BUFFER) {
    buffer = ''
    sendError(null, -32700, '请求行超过 4 MB，已丢弃缓冲');
    return;
  }
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line) continue
    // ⚠ 必须接住 rejection：否则一次 EPIPE 就能让整个中央记忆服务消失
    handleLine(line).catch((e) => {
      process.stderr.write(`[mcp] handleLine 未捕获异常：${e && (e.stack || e.message || e)}\n`)
    })
  }
})
// stdin 关闭意味着客户端退出：主动收尾，不要留一个孤儿进程
process.stdin.on('end', () => {
  process.exit(0)
})

function send(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n')
  } catch (e) {
    // EPIPE：客户端已经走了。继续抛会让进程崩，这里只记录。
    if (e && (e.code === 'EPIPE' || e.code === 'ERR_STREAM_WRITE_AFTER_END')) return;
    throw e
  }
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id: id == null ? null : id, error: { code, message } })
}

async function handleLine(line) {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    // JSON-RPC 2.0 §5.1：解析错误必须是 -32700 且 id 为 null
    sendError(null, -32700, 'Parse error: 请求不是合法 JSON')
    return
  }
  if (Array.isArray(req)) {
    sendError(null, -32600, '不支持批量请求（JSON-RPC batch）')
    return
  }
  if (!req || typeof req !== 'object') {
    sendError(null, -32600, 'Invalid Request')
    return
  }
  if (req.id === undefined) return // notification（含 notifications/initialized）
  if (typeof req.method !== 'string' || !req.method) {
    sendError(req.id, -32600, 'Invalid Request: 缺少 method')
    return
  }
  try {
    const result = await dispatch(req.method, req.params || {})
    if (result && result.__protoError) {
      sendError(req.id, result.__protoError.code, result.__protoError.message)
      return
    }
    send({ jsonrpc: '2.0', id: req.id, result })
  } catch (e) {
    sendError(req.id, -32000, String(e && e.message ? e.message : e))
  }
}

// ─────────────────────────── 库读取
function splitFrontmatter(text) {
  const t = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!t.startsWith('---\n')) return { fields: {}, body: t }
  const end = t.indexOf('\n---', 3)
  if (end < 0) return { fields: {}, body: t }
  const fields = {}
  const meta = {}
  for (const line of t.slice(4, end).split('\n')) {
    if (!line.trim() || /^\s/.test(line)) continue
    const m = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line)
    if (m) fields[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  const mb = /\nmetadata:\n((?:\s+[A-Za-z0-9_.-]+:.*\n?)+)/.exec(t.slice(4, end))
  if (mb) {
    for (const line of mb[1].split('\n')) {
      const m = /^\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
      if (m) meta[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  }
  return { fields: { ...fields, metadata: meta }, body: t.slice(end + 4).replace(/^\n+/, '') }
}

function loadStore() {
  const docs = []
  const metaByFile = new Map()
  const rawByFile = new Map()
  if (!existsSync(HUB))
    return { docs, metaByFile, rawByFile, indexText: '', triggerText: '', manualAliases: null, fingerprint: '' }
  for (const name of readdirSync(HUB)) {
    // ⚠ 2026-12-14 审计 P1-6：只排除了 MEMORY.md，于是 **`.triggers.md` 被当成一篇记忆**
    // （`.md` 结尾且不是 MEMORY.md）。实测它会在检索里与真实记忆争位、
    // 并且 `memory_recall(file=".triggers.md")` 会原样吐出路由表当"正文"。
    // 与插件侧对齐（`lib/index.js` 的 listMarkdownFiles 排除点文件/下划线前缀）。
    if (!name.endsWith('.md') || name === 'MEMORY.md') continue
    if (name.startsWith('.') || name.startsWith('_')) continue
    const full = join(HUB, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    const raw = readFileSync(full, 'utf8')
    const { fields, body } = splitFrontmatter(raw)
    docs.push({ id: name, file: name, name: basename(name, '.md'), body })
    rawByFile.set(name, raw)
    metaByFile.set(name, {
      name: basename(name, '.md'),
      type: fields.metadata?.type || fields.type || '',
      kind: fields.metadata?.kind || '',
      tier: fields.metadata?.tier || '',
      description: fields.description || '',
      lastVerified: fields.metadata?.lastVerified,
      reviewAfter: fields.metadata?.reviewAfter,
    })
  }
  const indexText = existsSync(join(HUB, 'MEMORY.md')) ? readFileSync(join(HUB, 'MEMORY.md'), 'utf8') : ''
  const triggerText = existsSync(join(HUB, '.triggers.md')) ? readFileSync(join(HUB, '.triggers.md'), 'utf8') : ''
  // 2026-12-14 代码审查：**必须加载人工别名**，否则 MCP 与插件检索结果不一致。
  // 实测差异：插件传 manualAliases（来自 .entity-aliases.json），MCP 传 undefined
  // ⇒ 「中石油」这类靠别名映射到代码（600000）的查询，在 DSH 里能命中、
  //   从 Claude Code / Cursor 连进来却查不到。中央大脑不该有两套结果。
  let manualAliases = null
  const aliasPath = join(HUB, '.entity-aliases.json')
  if (existsSync(aliasPath)) {
    try {
      const parsed = JSON.parse(readFileSync(aliasPath, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) manualAliases = parsed
    } catch {
      manualAliases = null
    }
  }
  // 指纹：用来判断"库有没有被别处改过"。含索引/触发表/别名表的 mtime，
  // 以及正文目录里最新 mtime（另一写入方只改正文时也能感知）。
  const fingerprint = `${mtimeOf(join(HUB, 'MEMORY.md'))}:${mtimeOf(join(HUB, '.triggers.md'))}:${mtimeOf(join(HUB, '.entity-aliases.json'))}:${dirNewestMtime(HUB)}`;
  return { docs, metaByFile, rawByFile, indexText, triggerText, manualAliases, fingerprint }
}

function mtimeOf(p) {
  try {
    return statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/** 目录里正文文件的最新 mtime（含子目录一层，够用且便宜）。 */
function dirNewestMtime(dir) {
  let newest = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const t = mtimeOf(join(dir, name));
      if (t > newest) newest = t;
    }
  } catch {
    /* 目录读不了不影响判断：返回 0 只会让缓存多活一轮 */
  }
  return newest;
}

// ─────────────────────────── 库缓存（必须能感知"别人的写入"）
//
// ⚠ 2026-12-14 审计 P0-5：原来是 `if (!cached) cached = loadStore()`，
// 只在**本进程自己写完之后** invalidate()。而这是一个常驻 stdio 子进程，
// 与 DSH 同寿命：插件 `memory_write`、另一个 MCP 客户端（Codex/Cursor）、
// `memory-hub-sync --apply` 的写入**都不会通知它**。结果就是
// "启动那一刻的库"被冻结在整个生命周期里，与"多个 Agent 共享同一份库"的设计目标直接冲突。
//
// 修法：TTL + 指纹双判据。
//   · TTL：兜住"mtime 没变但内容变了"的边缘情况（同秒内两次写）
//   · 指纹：TTL 内也能立刻感知别处的写入（按目录最新 mtime，O(篇数) 的 stat）
const STORE_TTL_MS = 2000;
let cached = null
let cachedAt = 0
function store() {
  const now = Date.now()
  if (cached && now - cachedAt < STORE_TTL_MS) return cached
  if (cached) {
    const fp = `${mtimeOf(join(HUB, 'MEMORY.md'))}:${mtimeOf(join(HUB, '.triggers.md'))}:${mtimeOf(join(HUB, '.entity-aliases.json'))}:${dirNewestMtime(HUB)}`
    if (fp === cached.fingerprint) {
      cachedAt = now
      return cached
    }
  }
  cached = loadStore()
  cachedAt = now
  return cached
}
function invalidate() {
  cached = null
  cachedAt = 0
}

// ─────────────────────────── 预构建检索器（建索引很贵，必须缓存）
//
// ⚠ 2026-12-14 审计 P2-3：原来 `toolSearch` 与 `toolRecall` 各自每次调用
// 都 `prepareRetrieval({...})` —— 82 篇 / 595 KB 要重跑两个 BM25 索引
// （冷启动实测 262 ms）。stdio 是单线程，读盘建表期间事件循环完全阻塞。
let cachedRetriever = null
let cachedRetrieverFp = null
function retrieval() {
  const s = store()
  if (cachedRetriever && cachedRetrieverFp === s.fingerprint) return cachedRetriever
  cachedRetriever = prepareRetrieval({
    docs: s.docs,
    triggers: parseTriggers(s.triggerText),
    indexRows: parseIndex(s.indexText),
    metaByFile: s.metaByFile,
    // 与插件保持一致：别名表必须传，否则「中石油」这类查询在 MCP 侧查不到
    manualAliases: s.manualAliases,
    retrieval: {},
  })
  cachedRetrieverFp = s.fingerprint
  return cachedRetriever
}

// ─────────────────────────── 写入（带文件锁）
//
// ⚠ 2026-12-14 审计 P1-1 / P1-2：原实现有两个真实缺陷。
//
// **缺陷 A（异常作用域）**：`try { openSync(LOCK,'wx'); … return fn() } finally { unlink }`
// 外面再套一层 `catch` 判 EPERM/EBUSY —— 于是 `fn()` 内部**写盘**失败的
// EPERM/EBUSY（Windows 上杀软扫描、编辑器占用、OneDrive 同步都会产生）
// 被当成"锁竞争"：`finally` 先删掉自己的锁，然后 `continue` **重跑整个 fn()**。
// 后果是正文已写成、索引没写成，且错误信息说"并发写入"（诊断方向完全错）。
// 修法：只把**加锁**放进 try；拿到锁之后的 `fn()` 异常直接抛，不重试。
//
// **缺陷 B（无属主）**：锁文件是零字节，`finally` 无条件 unlink，
// 陈旧阈值 30 秒 —— 写入超过 30 秒时 B 会删掉 A 的锁，A 结束时再删 B 的，
// 两个进程同时"持锁"写索引（正好触发丢行）。修法：锁内写 `{pid, at}`，
// 释放前校验 owner；陈旧判断看内容里的 `at` 而不是文件 mtime。
const LOCK_STALE_MS = 30000;
const LOCK_WAIT_MS = 8000;

function lockOwnerId() {
  return `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 读锁内容（坏锁/空锁返回空对象）。 */
function readLockInfo() {
  try {
    const raw = readFileSync(LOCK, "utf8").trim();
    if (!raw) return {};
    const o = JSON.parse(raw);
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}

/**
 * 尝试获取锁；成功返回 owner id，失败返回 null。
 * 只在**加锁**这一步捕获文件系统异常，不吞掉调用方的异常。
 */
function tryAcquireLock(owner) {
  try {
    const fd = openSync(LOCK, "wx");
    try {
      writeFileSync(fd, JSON.stringify({ owner, pid: process.pid, at: Date.now() }));
    } finally {
      closeSync(fd);
    }
    return owner;
  } catch (e) {
    // Windows 上并发抢锁时，除了 EEXIST，还会返回 EPERM / EBUSY
    // （另一个进程刚 unlink 锁、句柄尚未完全释放的瞬间）。
    // 这三个码都只表示"锁暂时不可用"，不是致命错误。
    if (e && (e.code === "EEXIST" || e.code === "EPERM" || e.code === "EBUSY")) return null;
    // 库目录不存在时 open 会 ENOENT —— 这不是锁竞争，必须给出可诊断的信息。
    if (e && e.code === "ENOENT") {
      throw new Error(`库目录不存在，无法加写锁：${HUB}（检查 MEMORY_HUB / DSH_MEMORY_HUB_DIR）`);
    }
    throw e;
  }
}

/** 陈旧锁清理：看锁里的 `at`（写入方每 10s 续期），30 秒没续就认为持有者已死。 */
function reapStaleLock() {
  const info = readLockInfo();
  const at = Number(info.at);
  if (!Number.isFinite(at) || Date.now() - at <= LOCK_STALE_MS) return;
  try {
    unlinkSync(LOCK);
  } catch {
    /* 别人先删了也算成功 */
  }
}

/**
 * 在写锁保护下执行 `fn`。**fn 只会被调用一次**。
 * @param {() => any} fn
 */
function withLock(fn) {
  const owner = lockOwnerId();
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (Date.now() < deadline) {
    if (tryAcquireLock(owner) === owner) {
      acquired = true;
      break;
    }
    reapStaleLock();
    // 短暂让出，避免忙等把 CPU 打满（Windows 文件句柄释放是毫秒级）
    const until = Date.now() + 5;
    while (Date.now() < until) {
      /* spin ~5ms */
    }
  }
  if (!acquired) {
    const info = readLockInfo();
    const holder = info && info.pid ? ` (持有者 pid=${info.pid}, owner=${info.owner || "?"})` : "";
    throw new Error(`无法获取写入锁：等了 ${LOCK_WAIT_MS}ms${holder}；库=${HUB}`);
  }
  let heartbeat = null;
  try {
    // 续期：长写入（大库 + 慢盘）不能让别人把自己的锁判成陈旧
    heartbeat = setInterval(() => {
      try {
        const cur = readLockInfo();
        if (cur && cur.owner === owner) {
          writeFileSync(LOCK, JSON.stringify({ owner, pid: process.pid, at: Date.now() }));
        }
      } catch {
        /* 续期失败不影响主流程 */
      }
    }, 10000);
    if (typeof heartbeat.unref === "function") heartbeat.unref();
    // ⚠ fn() 的异常**直通**（不在这里 catch、不重试）—— 见缺陷 A 说明
    return fn();
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    // 只删自己的锁（别人可能已经清理过陈旧锁并拿到了新锁）
    const cur = readLockInfo();
    if (!cur || !cur.owner || cur.owner === owner) {
      try {
        unlinkSync(LOCK);
      } catch {
        /* 已被删 */
      }
    }
  }
}

// ─────────────────────────── 工具实现
function toolSearch(args) {
  const s = store()
  // ⚠ 2026-12-14 审计 P0-4（读侧）：库不存在时原来返回「命中 0 篇 … （无命中）」，
  // 这是一个**成功的空结果** —— 模型据此得出"记忆里没有这段历史"，
  // 而真实原因是库没连上。这两者的处置完全不同，必须用 isError 区分。
  if (!s.docs.length) {
    return {
      content: [
        {
          type: 'text',
          text:
            `⚠ 记忆库为空或未连上：${HUB}\n` +
            (HUB_RESOLUTION.fallback
              ? '所有候选路径都没有 MEMORY.md（解析尝试见 memory_stats）。'
              : '目录里没有可读的正文文件。') +
            '\n**这不等于「记忆里没有相关记录」**——先修好库路径再判断。',
        },
      ],
      isError: true,
    }
  }
  const prepared = retrieval()
  const limit = clampInt(args.limit, 1, 50, 5)
  const r = prepared.search(String(args.query || ''), Date.now())
  const shown = r.hits.slice(0, limit)
  const lines = shown.map((h, i) => {
    const meta = s.metaByFile.get(h.file) || {}
    return `${i + 1}. ${h.file} — ${meta.description || ''} [${(h.lanes || []).join('+')}] score=${h.score.toFixed(3)}`
  })
  return {
    content: [
      {
        type: 'text',
        text:
          `命中 ${r.hits.length} 篇（显示 ${shown.length} 篇）\n` +
          `laneCounts=${JSON.stringify(r.laneCounts)}\n\n` +
          (lines.length ? lines.join('\n') : '（无命中）'),
      },
    ],
  }
}

function toolRecall(args) {
  const s = store()
  if (args.file) {
    const raw = s.rawByFile.get(String(args.file))
    if (!raw) return { content: [{ type: 'text', text: `不存在：${args.file}` }] }
    const { body } = splitFrontmatter(raw)
    if (args.section) {
      const sec = extractSection(body, String(args.section))
      return { content: [{ type: 'text', text: sec || `未找到小节：${args.section}` }] }
    }
    const paged = truncateByBudgetPaged(body, Number(args.budgetTokens) || 2000, Number(args.offset) || 0)
    return { content: [{ type: 'text', text: paged.text + (paged.nextOffset ? `\n\n[nextOffset=${paged.nextOffset}]` : '') }] }
  }
  if (args.query) {
    const prepared = retrieval()
    const r = prepared.search(String(args.query), Date.now())
    const n = clampInt(args.limit, 1, 5, 2)
    // ⚠ 2026-12-14 审计 P0-1：这里原来直接把 `truncateByBudget(...)` 的**对象**
    // 插进模板字符串 —— 它返回 `{text, truncated, nextOffset, totalChars}`，
    // 于是所有 MCP 客户端的 `memory_recall(query=…)` 返回的都是
    //   `## xxx.md\n\n[object Object]`
    // 这是"跨 Agent 中央记忆"的主路径，坏得完全没有报错（模型会以为这篇没正文）。
    const perDoc = clampInt(args.budgetTokens, 300, 8000, 2000)
    const totalBudget = clampInt(args.totalBudgetTokens, 500, 20000, 6000)
    const parts = []
    let used = 0
    for (const h of r.hits.slice(0, n)) {
      const raw = s.rawByFile.get(h.file)
      if (!raw) continue
      const { body } = splitFrontmatter(raw)
      const remain = totalBudget - used
      if (remain <= 200) break;
      const budget = Math.min(perDoc, remain)
      const paged = truncateByBudget(body, budget)
      const text = typeof paged === "string" ? paged : paged && typeof paged.text === "string" ? paged.text : ""
      const cut = paged && typeof paged === "object" && paged.truncated
      parts.push(`## ${h.file}\n\n${text}${cut ? `\n\n[已按预算截断；完整正文用 memory_recall(file="${h.file}")]` : ""}`)
      used += estimateTokensFor(text)
    }
    if (!parts.length) {
      return {
        content: [{ type: 'text', text: r.hits.length ? `命中 ${r.hits.length} 篇，但正文读取失败` : '（无命中）' }],
      }
    }
    return { content: [{ type: 'text', text: parts.join('\n\n---\n\n') }] }
  }
  return { content: [{ type: 'text', text: '需要 file 或 query 参数' }] }
}

/** token 估算：与插件侧口径一致（CJK 约 1 字/token，ASCII 约 4 字符/token）。 */
function estimateTokensFor(text) {
  const s = String(text || "");
  const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length;
  const rest = s.length - cjk;
  return cjk + Math.ceil(rest / 4);
}

/** 整数参数归一：非法值不能"静默变成某个奇怪的语义"（负数 limit 曾是 slice(0,-5)）。 */
function clampInt(v, lo, hi, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

function toolStats() {
  const s = store()
  const total = s.docs.reduce((a, d) => a + d.body.length, 0)
  const byType = {}
  for (const m of s.metaByFile.values()) byType[m.type || '?'] = (byType[m.type || '?'] || 0) + 1
  // 库根解析结果必须报出来：多 Agent 场景里"连的是不是同一份库"只能靠这一行判断。
  const res = HUB_RESOLUTION.fallback
    ? `\n⚠ 库根为**兜底候选**（没有任何候选含 MEMORY.md）：解析尝试 ${HUB_RESOLUTION.tried.map((t) => `${t.why}=${t.path}`).join(' → ') || '(无)'}`
    : `\n读到的库根：${HUB}`
  return {
    content: [
      {
        type: 'text',
        text: `记忆库：${HUB}\n正文 ${s.docs.length} 篇 / ${(total / 1024).toFixed(1)} KB\n类型分布：${JSON.stringify(byType)}\n索引：${s.indexText.length} 字符\n触发表：${s.triggerText.length} 字符${res}`,
      },
    ],
  }
}

function toolFacts(args) {
  const s = store()
  const key = args.key ? String(args.key) : null
  const all = []
  for (const d of s.docs) {
    for (const f of extractFacts(d.body)) {
      all.push({ ...f, source_file: d.file })
    }
  }
  if (key) {
    const hit = all.filter((f) => f.kind === 'metric' && f.key === key)
    const latest = latestValue(all, key)
    return {
      content: [
        {
          type: 'text',
          text:
            hit.length === 0
              ? `库里没有「${key}」这个指标的记录`
              : `「${key}」共 ${hit.length} 条记录；最新：${latest ? latest.value : '?'}\n\n` +
                hit.slice(0, 20).map((h) => `- ${h.value}（${h.source_file}）`).join('\n'),
        },
      ],
    }
  }
  const byKind = {}
  for (const f of all) byKind[f.kind] = (byKind[f.kind] || 0) + 1
  return {
    content: [
      { type: 'text', text: `事实共 ${all.length} 条：${JSON.stringify(byKind)}\n用 key 参数查具体指标的最新值。` },
    ],
  }
}

function toolProcedures(args) {
  const s = store()
  const procs = []
  for (const d of s.docs) {
    if (!/^```procedure/m.test(d.body)) continue
    const m = /```procedure\n([\s\S]*?)```/.exec(d.body)
    if (!m) continue
    try {
      const j = JSON.parse(m[1])
      procs.push(createProcedure({ ...j, id: d.file }))
    } catch {}
  }
  if (!procs.length) {
    return {
      content: [
        {
          type: 'text',
          text: `库里暂无程序性记忆（用 memory_write_procedure 写入，或正文包含 \`\`\`procedure 代码块）。`,
        },
      ],
    }
  }
  const ranked = rankProcedures(procs, String(args.query || ''), Math.min(Number(args.limit) || 3, 10))
  return {
    content: [
      {
        type: 'text',
        text: ranked.length
          ? ranked.map((r) => `## ${r.proc.name}（score ${r.score.toFixed(2)}）\n何时用：${r.proc.when_to_use}\n步骤：\n${r.proc.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}\n成功 ${r.proc.success_count} / 失败 ${r.proc.fail_count}`).join('\n\n')
          : '（无匹配的流程）',
      },
    ],
  }
}

function toolWrite(args) {
  const name = String(args.name || '')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    return { content: [{ type: 'text', text: `name 必须是 kebab-case：${name}` }], isError: true }
  }
  // 2026-12-14 安全审查：与插件侧 planMemoryWrite 保持同一套约束。
  // 两套语义不一致是真实的缺陷来源（此前 MCP 侧连 dry-run 都没有）。
  if (name.length > 64) {
    return { content: [{ type: 'text', text: `name 太长（${name.length} > 64）` }], isError: true }
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) {
    return {
      content: [{ type: 'text', text: `name 是 Windows 保留设备名："${name}"（会与系统设备冲突，换一个）` }],
      isError: true,
    }
  }
  if (!args.description) {
    return { content: [{ type: 'text', text: 'description 必填' }], isError: true }
  }
  if (!args.body) {
    return { content: [{ type: 'text', text: 'body 必填' }], isError: true }
  }
  const file = `${name}.md`
  const full = join(HUB, file)
  // ⚠ 2026-12-14 安全修复：MCP 侧此前**没有 dry-run**，直接落盘。
  // 实测后果：官方 SDK 客户端调一次 memory_write 就写出了 e2e-should-not-exist.md
  // 并改了索引与触发表——而 DSH 插件侧的契约是「默认 dry-run，confirm:true 才写」。
  // 两套语义不一致是危险的：任何 MCP 客户端（含别的 Agent）都可能误写。
  // 现在与插件对齐：必须显式 confirm===true 才落盘，否则只返回预览。
  const confirm = args.confirm === true
  if (!confirm) {
    const exists = existsSync(full)
    const lines = [
      '## memory_write：dry-run 预览（**未写任何文件**）',
      '',
      `目标文件：\`${full}\`${exists ? '（**已存在**' + (args.overwrite ? '，将覆盖' : '，需 overwrite:true') + '）' : '（新建）'}`,
      '',
      '### 将写入的 frontmatter + 正文',
      '```markdown',
      `name: ${name}`,
      `description: ${String(args.description).replace(/\n/g, ' ')}`,
      `type: ${args.type || 'reference'} / kind: ${args.kind || 'semantic'} / tier: ${args.tier || 'on-demand'}`,
      '',
      String(args.body).slice(0, 800),
      '```',
      '',
      '---',
      '**这是 dry-run。确认无误后用同样参数再调一次并传 `confirm: true` 才会落盘。**',
    ]
    return { content: [{ type: 'text', text: lines.join('\n') }] }
  }
  // ⚠ 2026-12-14 多 Agent 压测暴露的 TOCTOU 竞态：
  // 原实现在**锁外**做 existsSync 检查、在**锁内**写入。
  // 4 个 Agent 同时写同一 name 时，它们都通过了锁外检查（此时文件都还不存在），
  // 随后依次进入锁内互相覆盖 —— 实测「同名竞争」4 个全部"成功"，无一个被拒。
  // 修法：存在性检查必须**在锁内**重做一次（这是唯一的权威检查）。
  //     锁外那个检查降级为"快速失败"（省一次加锁），不作为最终依据。
  const existsOutside = existsSync(full);
  // ⚠ 2026-12-14 审计 P1-5：`overwrite` 原来用**真值判断**（`!args.overwrite`），
  // 于是 `overwrite: "false"`（字符串）、`overwrite: 1`、`overwrite: []` 都被当成
  // "允许覆盖" —— 破坏性开关被类型错误静默翻转。与 `confirm` 一致改成严格 true。
  const canOverwrite = args.overwrite === true;
  if (existsOutside && !canOverwrite) {
    return { content: [{ type: 'text', text: `已存在 ${file}（传 overwrite: true 覆盖）` }], isError: true };
  }
  const today = new Date().toISOString().slice(0, 10);
  // ⚠ 2026-12-14 审计 P1-8：description 原来裸写进 frontmatter。
  // 值里带 `#`（`description: #说明`）会被 YAML 当注释 ⇒ description 变空，
  // 索引行摘要为空、检索的 description 字段权重整个失效；
  // 带 `: `（`a: b`）会让严格 YAML 解析器把整份 frontmatter 判坏。
  // 与插件侧的 `yamlScalar()` 同口径：能裸写就裸写，否则加双引号转义。
  const yamlScalar = (v) => {
    const s = String(v == null ? "" : v).replace(/\r?\n/g, " ").trim();
    if (s === "") return '""';
    // 裸写安全：不含 YAML 特殊起始/中间字符
    if (!/^[-?:,[\]{}#&*!|>'"%@`\s]/.test(s) && !/:\s|:$|#|\s$/.test(s) && !/\n/.test(s)) {
      if (!/^(true|false|null|yes|no|on|off|~)$/i.test(s) && !/^[-+]?[\d.]+([eE][-+]?\d+)?$/.test(s)) return s;
    }
    return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  };
  const frontmatter = [
    '---',
    `name: ${name}`,
    `description: ${yamlScalar(args.description)}`,
    'metadata:',
    `  type: ${yamlScalar(args.type || 'reference')}`,
    `  kind: ${yamlScalar(args.kind || 'semantic')}`,
    `  tier: ${yamlScalar(args.tier || 'on-demand')}`,
    `  lastVerified: ${today}`,
    `  reviewAfter: ${new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10)}`,
    // ⚠ 2026-12-14 审计 P0-3（**数据丢失级**）：原来写 `sources: [mcp]`。
    // `memory-hub-sync.mjs` 的"原生"判据是
    //   `sources.length === 0 || (sources.length === 1 && sources[0] === 'dsh')`
    // `[mcp]` 两条都不满足 ⇒ 走"上游还活着吗"的检查 ⇒ 没有 sourceFiles ⇒ 判 orphan
    // ⇒ 用户按 README 常规跑 `--apply --prune` 时**直接删掉这些记忆**。
    // 现存实例：`.memory-health.json` 里已经有 `example-onboarding.md` 被判孤儿。
    // 修法：与插件完全同构 —— sources [dsh] + sourceFiles [] + hubVersion 1。
    '  sources: [dsh]',
    '  sourceFiles: []',
    '  hubVersion: 1',
    `  contentHash: ${createHash('sha256').update(String(args.body)).digest('hex').slice(0, 16)}`,
    '---',
    '',
  ].join('\n')
  // 锁内权威检查的结果（锁外抛不出去，用对象带出来）
  const lockOutcome = { written: false, conflict: false, error: null };
  withLock(() => {
    // 锁内重查：这才是并发下的真相
    if (existsSync(full) && !canOverwrite) {
      lockOutcome.conflict = true;
      return;
    }
    lockOutcome.written = true;
    writeFileSync(full, frontmatter + String(args.body) + '\n', 'utf8')
    // 追加索引行
    const idxPath = join(HUB, 'MEMORY.md')
    const idx = existsSync(idxPath) ? readFileSync(idxPath, 'utf8') : '# 索引\n'
    const line = `- [${String(args.title || name).replace(/[[\]]/g, '')}](${file}) — ${String(args.description).replace(/\r?\n/g, ' ').slice(0, 90)}\n`
    if (!idx.includes(`](${file})`)) writeFileSync(idxPath, idx.replace(/\n*$/, '\n') + line, 'utf8')
    // 追加触发行
    const trgPath = join(HUB, '.triggers.md')
    const trg = existsSync(trgPath) ? readFileSync(trgPath, 'utf8') : '| 文件 | 什么时候必须先读 |\n| --- | --- |\n'
    const trgLine = `| \`${file}\` | ${String(args.whenToUse || args.description).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').slice(0, 60)} |\n`
    if (!trg.includes(`\`${file}\``)) writeFileSync(trgPath, trg.replace(/\n*$/, '\n') + trgLine, 'utf8')
  })
  invalidate()
  // 锁内检查发现已被别人抢先写入 ⇒ 明确拒绝（不能静默覆盖）
  if (lockOutcome.conflict) {
    return {
      content: [{ type: 'text', text: `已存在 ${file}（并发写入，传 overwrite: true 才覆盖）` }],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: 'text',
        text: `已写入 ${file}（${String(args.body).length} 字符），索引与触发表已更新。\nMCP 客户端与 DSH 读到的是同一份库。`,
      },
    ],
  }
}

function toolWriteProcedure(args) {
  const body = ['```procedure', JSON.stringify(args, null, 2), '```'].join('\n')
  // ⚠ 2026-12-14 审计 P1-4：原来有三处缺陷，导致这个工具**完全不可用**。
  //   ① 没透传 `confirm` ⇒ toolWrite 永远只返回 dry-run 预览（即使客户端传了 confirm:true）
  //   ② `type: 'procedural'` 不在插件的 ALLOWED_TYPES 里
  //      （feedback/project/reference/user/discipline/profile）⇒ 写出非法 frontmatter，
  //      `memory_stats` 里已经能见到非法的 `procedural` 类型条目
  //   ③ 程序性的语义由 `kind: procedural` 表达（这是 kind 的合法值），不是 type
  return toolWrite({
    name: args.name,
    description: args.when_to_use || args.name,
    type: 'reference',
    kind: 'procedural',
    tier: 'on-demand',
    body,
    overwrite: args.overwrite,
    whenToUse: args.when_to_use,
    confirm: args.confirm === true,
  })
}

/**
 * 自动巩固（Mem0 式情节→语义）。默认 dry-run，confirm 才写。
 * 2026-12-14 新增：把 DSH 插件里同源的 planConsolidation 暴露给所有 MCP 客户端。
 */
function toolAutoConsolidate(args) {
  const s = store()
  if (!s.docs.length) {
    return { content: [{ type: 'text', text: '记忆库为空，无可巩固内容。' }] }
  }
  let plan
  try {
    const idx = buildEntityIndex(s.docs.map((d) => ({ id: d.file, body: d.body || '' })))
    plan = planConsolidation(
      s.docs.map((d) => ({ id: d.file, body: d.body || '' })),
      {
        entityIndex: idx,
        minEvents: Number(args.minEvents) || 3,
        minDays: Number(args.minDays) || 2,
        maxProposals: Math.min(Number(args.maxProposals) || 3, 10),
      },
    )
  } catch (e) {
    return { content: [{ type: 'text', text: '构建失败：' + (e && e.message ? e.message : e) }] }
  }

  if (!plan.proposals.length) {
    return {
      content: [
        {
          type: 'text',
          text: `没有满足条件的巩固组（统计 ${JSON.stringify(plan.stats)}）。需同时满足：同一有意义实体 ≥${args.minEvents || 3} 篇事件、跨 ≥${args.minDays || 2} 天、结论句直接提到该实体。`,
        },
      ],
    }
  }

  const confirm = args.confirm === true
  const parts = [
    `## memory_auto_consolidate：${confirm ? '写入' : 'dry-run 预览（未写任何文件）'}`,
    '',
    `候选组 ${plan.stats.groups} 个，产出 ${plan.proposals.length} 条（已存在跳过 ${plan.stats.skippedExisting}）。`,
    '',
  ]
  const written = []
  const failed = []
  for (const p of plan.proposals) {
    parts.push(`### ${p.name}（实体：${p.entity}，证据 ${p.evidenceCount} 篇）`)
    parts.push('')
    parts.push(p.body)
    parts.push('')
    if (confirm) {
      try {
        // ⚠ 2026-12-14 审计 P0-2：原来**没传 confirm**，而 toolWrite 要求
        // `args.confirm === true` 才落盘 ⇒ 每次都只是 dry-run 预览；
        // 而预览结果没有 `isError`，于是 `ok = !r.isError` 恒为 true，
        // 报告里就打了「✅ 已写入 N 条」——**一条都没写**。
        // 这比不写更糟：它会给审计记录一个相反的结论。
        const r = toolWrite({
          name: p.name,
          description: p.description,
          type: p.type,
          kind: p.kind,
          tier: p.tier,
          body: p.body,
          overwrite: false,
          confirm: true,
        })
        const text = r?.content?.[0]?.text || ''
        // 成功判据必须看**实际文案**，而不是"没抛错"
        const ok = !r.isError && /^已写入/.test(text)
        if (ok) written.push(p.name)
        else failed.push({ name: p.name, why: text.slice(0, 200) || '(无返回)' })
        parts.push(ok ? `✅ 已写入 \`${p.name}.md\`` : `❌ 未写入：${text.slice(0, 200)}`)
      } catch (e) {
        const why = e && e.message ? e.message : String(e)
        failed.push({ name: p.name, why })
        parts.push('❌ 写入异常：' + why)
      }
    }
  }
  if (confirm) {
    parts.push('', `已写入 ${written.length} 条：${written.join(', ') || '无'}`)
    if (failed.length) {
      parts.push(`⚠ 失败 ${failed.length} 条：` + failed.map((f) => `${f.name}（${f.why}）`).join('；'))
    }
  }
  return { content: [{ type: 'text', text: parts.join('\n') }] }
}

// ─────────────────────────── MCP 方法分发
const TOOLS = [
  {
    name: 'memory_search',
    description: '检索记忆库，只返回命中列表（不返回正文）。四路词法召回 + 语义近似 lane + RRF 融合。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '当前任务/问题描述' },
        limit: { type: 'number', description: '最多返回几条，默认 5' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_recall',
    description: '取记忆正文：给 file 直接读那篇；给 query 先检索再返回前几篇正文。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '记忆文件名，如 xxx.md' },
        query: { type: 'string', description: '按问题检索并返回正文' },
        section: { type: 'string', description: '按小节标题取' },
        offset: { type: 'number', description: '分页偏移' },
        budgetTokens: { type: 'number', description: '单篇上限，默认 2000' },
        limit: { type: 'number', description: 'query 模式返回篇数，默认 2' },
      },
    },
  },
  {
    name: 'memory_write',
    description:
      '写一篇新记忆（追加索引行与触发行）。**默认 dry-run 只返回预览，不落盘**；' +
      '必须再调一次并传 confirm: true 才写入。默认拒绝覆盖同名（需 overwrite: true）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'kebab-case 名称' },
        description: { type: 'string', description: '一句话摘要' },
        body: { type: 'string', description: '正文 Markdown' },
        title: { type: 'string', description: '索引里显示的标题' },
        type: { type: 'string', description: 'project/reference/feedback/user/discipline' },
        whenToUse: { type: 'string', description: '什么时候必须先读' },
        overwrite: { type: 'boolean', description: '同名已存在时允许覆盖' },
        confirm: { type: 'boolean', description: 'true 才真正落盘；否则只返回预览' },
      },
      required: ['name', 'description', 'body'],
    },
  },
  {
    name: 'memory_stats',
    description: '记忆库规模与类型分布。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memory_facts',
    description: '双时态事实查询：给 key 返回该指标的所有历史值与最新值；不给 key 返回事实统计。',
    inputSchema: {
      type: 'object',
      properties: { key: { type: 'string', description: '指标名，如「测试基线 passed」' } },
    },
  },
  {
    name: 'memory_procedures',
    description: '程序性记忆检索：按当前任务找可复用的流程（步骤/前置条件/坑）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '当前任务描述' },
        limit: { type: 'number', description: '默认 3' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_write_procedure',
    description: '写一条程序性记忆（可复用流程）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        when_to_use: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
        preconditions: { type: 'array', items: { type: 'string' } },
        pitfalls: { type: 'array', items: { type: 'string' } },
        overwrite: { type: 'boolean' },
      },
      required: ['name', 'when_to_use', 'steps'],
    },
  },
  {
    name: 'memory_auto_consolidate',
    description:
      '自动巩固：从成组事件记忆提炼可复用语义结论（Mem0 式情节→语义），保留证据链。默认 dry-run。',
    inputSchema: {
      type: 'object',
      properties: {
        minEvents: { type: 'number', description: '组内最少事件数，默认 3' },
        minDays: { type: 'number', description: '组内最少跨天数，默认 2' },
        maxProposals: { type: 'number', description: '最多几条提案，默认 3' },
        confirm: { type: 'boolean', description: 'true 才写入' },
      },
    },
  },
]

async function dispatch(method, params) {
  switch (method) {
    case 'initialize': {
      // ⚠ 2026-12-14 审计 P2-4：版本号原来写死 '4.0.0'，而 package.json 是 5.x ——
      // 出问题时无法判断线上跑的是哪份代码。改成从 package.json 读。
      // protocolVersion 保留客户端请求的值（不认识的版本回落到 2024-11-05）。
      const requested = params && typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      const KNOWN = new Set(['2024-11-05', '2025-03-26', '2025-06-18'])
      return {
        protocolVersion: KNOWN.has(requested) ? requested : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'dsh-memory-hub', version: PKG_VERSION },
        instructions:
          `中央记忆大脑（DSH Memory Hub v${PKG_VERSION}）。DSH 与任何 MCP 客户端共享同一份记忆库（${HUB}）。` +
          (HUB_RESOLUTION.fallback
            ? ' ⚠ 当前库根为兜底候选（未找到 MEMORY.md），读写可能不可用；用 memory_stats 查看解析过程。'
            : '') +
          ' 先 memory_search 再 memory_recall 取正文；要写用 memory_write（默认 dry-run，需 confirm:true）；' +
          '流程类用 memory_procedures；指标历史值用 memory_facts。',
      }
    }
    case 'notifications/initialized':
      return {}
    case 'tools/list':
      return { tools: TOOLS }
    case 'tools/call': {
      const name = params.name
      // JSON-RPC/MCP：参数不合法应回 -32602，未知工具应回 -32601（原来一律 -32000）
      if (typeof name !== 'string' || !name) {
        return { __protoError: { code: -32602, message: 'tools/call 缺少 name' } }
      }
      const known = new Set(TOOLS.map((t) => t.name))
      if (!known.has(name)) {
        return { __protoError: { code: -32601, message: `未知工具：${name}（可用：${[...known].join(', ')}）` } }
      }
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      switch (name) {
        case 'memory_search':
          return toolSearch(args)
        case 'memory_recall':
          return toolRecall(args)
        case 'memory_write':
          return toolWrite(args)
        case 'memory_stats':
          return toolStats()
        case 'memory_facts':
          return toolFacts(args)
        case 'memory_procedures':
          return toolProcedures(args)
        case 'memory_write_procedure':
          return toolWriteProcedure(args)
        case 'memory_auto_consolidate':
          return toolAutoConsolidate(args)
        default:
          return { __protoError: { code: -32601, message: `未知工具：${name}` } }
      }
    }
    case 'ping':
      return {}
    case 'resources/list':
      return { resources: [] }
    case 'prompts/list':
      return { prompts: [] }
    default:
      return { __protoError: { code: -32601, message: `不支持的方法：${method}` } }
  }
}

/** 包版本（从 package.json 读，避免写死后与代码漂移）。 */
const PKG_VERSION = (() => {
  try {
    const raw = readFileSync(join(HERE, '..', 'package.json'), 'utf8')
    const o = JSON.parse(raw)
    return typeof o.version === 'string' ? o.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

// 启动日志走 stderr（stdout 只放协议）
process.stderr.write(
  `[dsh-memory-hub] MCP server ready v${PKG_VERSION}, hub=${HUB}${HUB_RESOLUTION.fallback ? ' (⚠ fallback: 未找到 MEMORY.md)' : ''}\n`,
)
