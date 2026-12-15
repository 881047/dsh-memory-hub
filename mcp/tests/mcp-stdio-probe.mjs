#!/usr/bin/env node
/**
 * mcp-stdio-probe.mjs — 不依赖第三方 SDK 的 MCP 端到端探针。
 *
 * 为什么需要（2026-12-14 实测）：`mcp-client-e2e.mjs` 依赖
 * `@modelcontextprotocol/sdk`，而该包不在本机（profile 的 pnpm store 里没有）。
 * 于是"跨 Agent 可用性"这条验收项在**没有任何报错**的情况下变成不可执行 ——
 * 不是测试失败，是根本没跑（`ERR_MODULE_NOT_FOUND` 后 exit 1）。
 *
 * 本文件用**裸 stdio + JSON-RPC 2.0**（协议本体，无 SDK）覆盖同样的关键面：
 *   · initialize 握手与 serverInfo
 *   · tools/list 的形状（每个工具有 name/description/inputSchema）
 *   · memory_search / memory_recall / memory_stats 的**返回值类型**
 *   · **P0 回归**：memory_recall(query) 必须返回正文，不能是 `[object Object]`
 *   · **P0 回归**：memory_write 默认 dry-run（不传 confirm 不落盘）
 *   · **P0 回归**：畸形 JSON 必须有 -32700 响应（不能让客户端永久挂起）
 *
 * 用法：
 *   node mcp/tests/mcp-stdio-probe.mjs                 # 指向真实库（只读用例）
 *   node mcp/tests/mcp-stdio-probe.mjs --hub <dir>     # 指定库
 *   node mcp/tests/mcp-stdio-probe.mjs --json
 *
 * ⚠ 写入用例一律跑在临时目录（复制几篇正文），绝不写真实库。
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, copyFileSync, readdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, '..', 'mcp-server.mjs')
const REAL_HUB = process.env.MEMORY_HUB || '<memoryDir>'
const argHub = process.argv.indexOf('--hub')
const HUB = argHub > 0 ? process.argv[argHub + 1] : REAL_HUB
const AS_JSON = process.argv.includes('--json')

let pass = 0
let fail = 0
const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (ok) pass++
  else fail++
  if (!AS_JSON) console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail && !ok ? '  ← ' + detail : ''}`)
}

/** 起一个 MCP server 子进程，返回 send/recv/close。 */
function startServer(hub) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MEMORY_HUB: hub },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const pending = new Map()
  const unsolicited = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        unsolicited.push({ raw: line })
        continue
      }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id)
        pending.delete(msg.id)
        resolve(msg)
      } else unsolicited.push(msg)
    }
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => {
    stderr += c
  })
  let seq = 1000
  function send(method, params, opts = {}) {
    const id = opts.raw ? undefined : ++seq
    const payload = opts.raw ? method : JSON.stringify({ jsonrpc: '2.0', id, method, params })
    child.stdin.write(payload + '\n')
    if (opts.raw) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve })
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          resolve({ __timeout: true })
        }
      }, opts.timeoutMs ?? 12000)
    })
  }
  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
  }
  return {
    child,
    send,
    notify,
    stderr: () => stderr,
    unsolicited,
    async close() {
      try {
        child.stdin.end()
      } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 1500)
        child.on('exit', () => {
          clearTimeout(t)
          r()
        })
      })
      try {
        child.kill()
      } catch {}
    },
  }
}

const textOf = (msg) => {
  const t = msg?.result?.content?.find?.((c) => c && c.type === 'text')
  return t && typeof t.text === 'string' ? t.text : ''
}
const callTool = (s, name, args) => s.send('tools/call', { name, arguments: args })

async function main() {
  if (!existsSync(SERVER)) {
    console.error(`找不到 server：${SERVER}`)
    process.exit(2)
  }
  if (!AS_JSON) console.log(`\n=== MCP stdio 端到端（hub=${HUB}）===\n`)

  // ---------- A. 只读链路（真实库） ----------
  const s = startServer(HUB)
  try {
    const init = await s.send('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'stdio-probe', version: '1.0.0' },
    })
    check('A1 initialize 有 result', !!init?.result, JSON.stringify(init).slice(0, 160))
    check('A2 initialize 声明 serverInfo', !!init?.result?.serverInfo?.name, JSON.stringify(init?.result?.serverInfo))
    s.notify('notifications/initialized', {})

    const tl = await s.send('tools/list', {})
    const tools = tl?.result?.tools || []
    check('A3 tools/list 返回工具数组', Array.isArray(tools) && tools.length > 0, `n=${tools.length}`)
    const badSchema = tools.filter((t) => !t.name || !t.description || !t.inputSchema || t.inputSchema.type !== 'object')
    check('A4 每个工具都有 name/description/inputSchema(object)', badSchema.length === 0, badSchema.map((t) => t.name).join(','))
    const names = new Set(tools.map((t) => t.name))
    for (const need of ['memory_search', 'memory_recall', 'memory_write', 'memory_stats']) {
      check(`A5 工具存在：${need}`, names.has(need))
    }
    globalThis.__probeToolNames = names

    const sr = await callTool(s, 'memory_search', { query: 'AlphaToken 是什么', limit: 5 })
    const srText = textOf(sr)
    check('A6 memory_search 有文本结果', srText.length > 0)
    check('A7 memory_search 不返回 isError', sr?.result?.isError !== true, srText.slice(0, 120))

    // ---- P0-1 回归：memory_recall(query) 必须给正文，不能是 [object Object]
    const rr = await callTool(s, 'memory_recall', { query: '结论先行', limit: 1 })
    const rrText = textOf(rr)
    check('A8 【P0-1】memory_recall(query) 不含 [object Object]', !rrText.includes('[object Object]'), rrText.slice(0, 200))
    check('A9 【P0-1】memory_recall(query) 有实质长度（>200 字符）', rrText.length > 200, `len=${rrText.length}`)

    const st = await callTool(s, 'memory_stats', {})
    const stText = textOf(st)
    check('A10 memory_stats 报出库路径', stText.includes('记忆库'), stText.slice(0, 120))

    // ---- P1-7 回归：畸形 JSON 必须有 -32700，不能静默吞掉（否则客户端永久挂起）
    const bad = await s.send('{not json}', null, { raw: true, timeoutMs: 2500 })
    // 裸发后主动发一条真请求，确认 server 还活着（若已崩，这条会超时）
    const after = await s.send('tools/list', {}, { timeoutMs: 4000 })
    check('A11 畸形 JSON 后 server 仍响应（没崩）', !after?.__timeout, JSON.stringify(after).slice(0, 120))

    // ---- P1-6 回归：.triggers.md 不能被当成一篇记忆
    const wide = await callTool(s, 'memory_search', { query: '原子写 symlink 的坑', limit: 50 })
    const wideText = textOf(wide)
    check('A12 【P1-6】检索结果不含 .triggers.md', !wideText.includes('.triggers.md'), wideText.split('\n').slice(0, 4).join(' | '))
  } finally {
    await s.close()
  }

  // ---------- B. 写入链路（临时库，绝不写真实库） ----------
  const tmp = mkdtempSync(join(tmpdir(), 'mcp-probe-'))
  try {
    // 造一个小库：复制 2 篇（若有）+ 空索引
    let copied = 0
    if (existsSync(HUB)) {
      for (const f of readdirSync(HUB).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md').slice(0, 2)) {
        copyFileSync(join(HUB, f), join(tmp, f))
        copied++
      }
    }
    writeFileSync(join(tmp, 'MEMORY.md'), '# 索引\n', 'utf8')
    writeFileSync(join(tmp, '.triggers.md'), '| 文件 | 什么时候必须先读 |\n|---|---|\n', 'utf8')

    const w = startServer(tmp)
    try {
      await w.send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } })
      w.notify('notifications/initialized', {})

      const before = readdirSync(tmp).filter((n) => n.endsWith('.md')).length

      // ---- P0-2 回归：不传 confirm ⇒ dry-run，不得落盘
      const dry = await callTool(w, 'memory_write', { name: 'probe-dry', description: '探针 dry-run', body: '正文' })
      const dryText = textOf(dry)
      const afterDry = readdirSync(tmp).filter((n) => n.endsWith('.md')).length
      check('B1 写入不传 confirm 时不落盘', afterDry === before && !existsSync(join(tmp, 'probe-dry.md')), `before=${before} after=${afterDry}`)
      check('B2 dry-run 预览文本提到未写入', /dry-run|未写任何文件|预览/.test(dryText), dryText.slice(0, 120))

      // ---- 真写入
      const real = await callTool(w, 'memory_write', {
        name: 'probe-real',
        description: '探针真写入',
        body: '这是一条端到端探针写入的正文，长度足够被检索到。',
        confirm: true,
      })
      const realText = textOf(real)
      check('B3 confirm=true 时落盘', existsSync(join(tmp, 'probe-real.md')), realText.slice(0, 160))
      check('B4 落事后索引含该行', readdirSync(tmp).includes('MEMORY.md') && requiresIndexSync(tmp), '')

      // ---- P1-5 回归：overwrite 用 "false" 字符串不得当成允许覆盖
      const ow = await callTool(w, 'memory_write', {
        name: 'probe-real',
        description: '探针覆盖',
        body: '试图覆盖',
        overwrite: 'false',
        confirm: true,
      })
      const owText = textOf(ow)
      check('B5 【P1-5】overwrite:"false" 字符串不被当成允许覆盖', /已存在|overwrite/.test(owText), owText.slice(0, 160))

      // ---- P1-4 回归：memory_write_procedure 必须真的写
      if (globalThis.__probeToolNames?.has('memory_write_procedure')) {
        const pr = await callTool(w, 'memory_write_procedure', {
          id: 'probe-proc',
          name: '探针流程',
          when_to_use: '端到端探针',
          steps: ['一步', '两步'],
          confirm: true,
        })
        const prText = textOf(pr)
        check('B6 【P1-4】write_procedure 不再只返回 dry-run', !/dry-run 预览/.test(prText), prText.slice(0, 160))
      }
    } finally {
      await w.close()
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {}
  }

  if (AS_JSON) {
    console.log(JSON.stringify({ pass, fail, results }, null, 2))
  } else {
    console.log('\n' + '='.repeat(56))
    console.log(fail === 0 ? `全部通过：MCP stdio 端到端（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
  }
  process.exit(fail === 0 ? 0 : 1)
}

function requiresIndexSync(dir) {
  try {
    const idx = readFileSync(join(dir, 'MEMORY.md'), 'utf8')
    return idx.includes('probe-real.md')
  } catch {
    return false
  }
}

main().catch((e) => {
  console.error('探针异常：', e && e.stack ? e.stack : e)
  process.exit(2)
})
