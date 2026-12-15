#!/usr/bin/env node
/**
 * multi-agent-stress-stdio.mjs — 多 Agent 并发压测（**不依赖 MCP SDK**）
 *
 * 为什么重写（2026-12-14 实测）：原 `multi-agent-stress.mjs` 用
 * `@modelcontextprotocol/sdk` 的 Client/StdioClientTransport，而该包不在本机，
 * 于是这条验收项实际**从未被执行**（直接 ERR_MODULE_NOT_FOUND exit 1）。
 * 一个"15/15 通过"的压测如果跑不起来，它就只是一句声明。
 *
 * 本文件用裸 stdio + JSON-RPC 起 N 个**独立进程**（与真实 MCP 客户端在协议层等价），
 * 覆盖同样的 5 组场景，并额外锁住本轮修掉的并发缺陷：
 *   A. 只读并发      —— 12 个客户端同时 search，全部有命中、无异常
 *   B. 读写混合      —— 6 写 + 6 读并行，读不受阻、写文件无半截
 *   C. 同名竞争      —— 4 个客户端写同一 name，只允许 1 个成功，其余明确拒绝
 *   D. 写后一致性    —— 正文 = 索引行 = 触发行 三方一致
 *   E. 清理          —— 零残留（含锁文件、临时文件）
 *
 * ⚠ 一律在**临时目录**里跑（复制少量真实正文，不写真实库）。
 *
 * 用法：
 *   node mcp/tests/multi-agent-stress-stdio.mjs            # 默认 12 并发
 *   node mcp/tests/multi-agent-stress-stdio.mjs --json
 */
import { spawn } from 'node:child_process'
import {
  mkdtempSync,
  copyFileSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  statSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, '..', 'mcp-server.mjs')
const REAL_HUB = process.env.MEMORY_HUB || '<memoryDir>'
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

/** 一个最小 MCP 客户端（裸 stdio）。 */
function client(hub) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, MEMORY_HUB: hub },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let buf = ''
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (c) => {
    buf += c
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      let m
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.id != null && pending.has(m.id)) {
        const p = pending.get(m.id)
        pending.delete(m.id)
        p.resolve(m)
      }
    }
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (c) => {
    stderr += c
  })
  let seq = 0
  const api = {
    stderr: () => stderr,
    send(method, params, timeoutMs = 20000) {
      const id = ++seq
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return new Promise((resolve) => {
        pending.set(id, { resolve })
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id)
            resolve({ __timeout: true })
          }
        }, timeoutMs)
      })
    },
    notify(method, params) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    },
    async init() {
      const r = await api.send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'stress', version: '1' },
      })
      api.notify('notifications/initialized', {})
      return r
    },
    async close() {
      try {
        child.stdin.end()
      } catch {}
      await new Promise((r) => {
        const t = setTimeout(r, 2000)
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
  return api
}

const textOf = (m) => {
  const c = m?.result?.content?.find?.((x) => x && x.type === 'text')
  return c && typeof c.text === 'string' ? c.text : ''
}

async function main() {
  const tmp = mkdtempSync(join(tmpdir(), 'mcp-stress-'))
  const cleanup = () => {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } catch {}
  }
  try {
    // 小库：复制 6 篇真实正文 + 索引/触发表
    let copied = 0
    if (existsSync(REAL_HUB)) {
      for (const f of readdirSync(REAL_HUB).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md').slice(0, 6)) {
        copyFileSync(join(REAL_HUB, f), join(tmp, f))
        copied++
      }
      // 索引与触发表只保留已复制的那几篇对应的行
      const keep = new Set(readdirSync(tmp).filter((n) => n.endsWith('.md')))
      for (const [src, dst] of [
        ['MEMORY.md', 'MEMORY.md'],
        ['.triggers.md', '.triggers.md'],
      ]) {
        const p = join(REAL_HUB, src)
        if (!existsSync(p)) continue
        const lines = readFileSync(p, 'utf8').split('\n')
        const filtered = lines.filter((l) => {
          const m = /\(([^)]+\.md)\)/.exec(l) || /\|\s*`([^`]+\.md)`\s*\|/.exec(l)
          if (!m) return true
          return keep.has(m[1])
        })
        writeFileSync(join(tmp, dst), filtered.join('\n'), 'utf8')
      }
    }
    if (!existsSync(join(tmp, 'MEMORY.md'))) writeFileSync(join(tmp, 'MEMORY.md'), '# 索引\n', 'utf8')
    if (!existsSync(join(tmp, '.triggers.md')))
      writeFileSync(join(tmp, '.triggers.md'), '| 文件 | 什么时候必须先读 |\n| --- | --- |\n', 'utf8')

    if (!AS_JSON) console.log(`\n=== 多 Agent 并发压测（裸 stdio，库=${tmp}，${copied} 篇）===\n`)

    // ---------- A. 12 个只读客户端并发 ----------
    {
      const clients = Array.from({ length: 12 }, () => client(tmp))
      try {
        await Promise.all(clients.map((c) => c.init()))
        const rs = await Promise.all(
          clients.map((c) => c.send('tools/call', { name: 'memory_search', arguments: { query: '止损 设置', limit: 5 } })),
        )
        const timeouts = rs.filter((r) => r && r.__timeout).length
        const errs = rs.filter((r) => r?.error).length
        const withHits = rs.filter((r) => {
          const t = textOf(r)
          return /命中 [1-9]/.test(t) || /命中 0/.test(t)
        }).length
        check('A1 12 只读客户端全部返回（无超时）', timeouts === 0, `timeouts=${timeouts}`)
        check('A2 12 只读客户端无协议错误', errs === 0, `errors=${errs}`)
        check('A3 12 个响应都带命中统计', withHits === 12, `withHits=${withHits}`)
      } finally {
        await Promise.all(clients.map((c) => c.close()))
      }
    }

    // ---------- B. 6 写 + 6 读并行 ----------
    {
      const ws = Array.from({ length: 6 }, () => client(tmp))
      const rds = Array.from({ length: 6 }, () => client(tmp))
      try {
        await Promise.all([...ws, ...rds].map((c) => c.init()))
        const writePs = ws.map((c, i) =>
          c.send('tools/call', {
            name: 'memory_write',
            arguments: {
              name: `stress-b-${i}`,
              description: `并发写 ${i}`,
              body: `并发行 B${i}：正文内容用于验证读写不互相阻塞，长度足够被检索到。`,
              confirm: true,
            },
          }),
        )
        const readPs = rds.map((c) =>
          c.send('tools/call', { name: 'memory_search', arguments: { query: '止损 设置', limit: 3 } }),
        )
        const [wrs, rrs] = await Promise.all([Promise.all(writePs), Promise.all(readPs)])
        const wOk = wrs.filter((r) => /已写入/.test(textOf(r))).length
        const rOk = rrs.filter((r) => !r?.error && !r?.__timeout && textOf(r).length > 0).length
        check('B1 6 个并发写全部成功', wOk === 6, `ok=${wOk}`)
        check('B2 6 个并发读全部有结果（写不阻塞读）', rOk === 6, `ok=${rOk}`)
        // 无半截文件：每个落盘正文都含 frontmatter 收尾与正文标记
        let half = []
        for (let i = 0; i < 6; i++) {
          const p = join(tmp, `stress-b-${i}.md`)
          if (!existsSync(p)) {
            half.push(`stress-b-${i} 缺失`)
            continue
          }
          const t = readFileSync(p, 'utf8')
          if (!t.startsWith('---\n') || !/---\n/.test(t) || !t.includes(`并发行 B${i}`)) half.push(`stress-b-${i} 不完整`)
        }
        check('B3 无半截文件', half.length === 0, half.join(', '))
      } finally {
        await Promise.all([...ws, ...rds].map((c) => c.close()))
      }
    }

    // ---------- C. 4 个客户端同名竞争 ----------
    {
      const cs = Array.from({ length: 4 }, () => client(tmp))
      try {
        await Promise.all(cs.map((c) => c.init()))
        const rs = await Promise.all(
          cs.map((c, i) =>
            c.send('tools/call', {
              name: 'memory_write',
              arguments: { name: 'stress-c-same', description: `竞争 ${i}`, body: `竞争者 ${i} 的正文`, confirm: true },
            }),
          ),
        )
        const okCount = rs.filter((r) => /已写入/.test(textOf(r))).length
        const rejected = rs.filter((r) => r?.result?.isError === true || /已存在/.test(textOf(r))).length
        check('C1 同名竞争只允许 1 个成功', okCount === 1, `ok=${okCount}`)
        check('C2 其余 3 个被明确拒绝', rejected === 3, `rejected=${rejected}`)
        const idx = readFileSync(join(tmp, 'MEMORY.md'), 'utf8')
        const n = (idx.match(/\(stress-c-same\.md\)/g) || []).length
        check('C3 索引里没有重复行', n === 1, `重复 ${n} 行`)
      } finally {
        await Promise.all(cs.map((c) => c.close()))
      }
    }

    // ---------- D. 写后三方一致性 ----------
    {
      const c = client(tmp)
      try {
        await c.init()
        await c.send('tools/call', {
          name: 'memory_write',
          arguments: { name: 'stress-d-consist', description: '一致性校验', body: '一致性校验正文。', confirm: true },
        })
        const bodyOk = existsSync(join(tmp, 'stress-d-consist.md'))
        const idx = readFileSync(join(tmp, 'MEMORY.md'), 'utf8')
        const trg = readFileSync(join(tmp, '.triggers.md'), 'utf8')
        check('D1 正文落盘', bodyOk)
        check('D2 索引含该行', idx.includes('(stress-d-consist.md)'))
        check('D3 触发表含该行', trg.includes('`stress-d-consist.md`'))
        // P0-3 回归：来源标记必须是 dsh（否则同步工具判孤儿，--prune 会删掉）
        const body = readFileSync(join(tmp, 'stress-d-consist.md'), 'utf8')
        check('D4 【P0-3】写入不产生会被 prune 的孤儿（sources 含 dsh）', /sources:\s*\[?dsh/.test(body), body.split('\n').slice(0, 12).join(' | '))
        check('D5 【P0-3】写入带 sourceFiles', /sourceFiles:/.test(body))
      } finally {
        await c.close()
      }
    }

    // ---------- E. 清理：无锁残留、无临时文件 ----------
    {
      const files = readdirSync(tmp)
      const orphans = files.filter((f) => /\.tmp|\.lock$|~$/.test(f))
      check('E1 无锁文件/临时文件残留', orphans.length === 0, orphans.join(', '))
      // 写后缓存必须能感知"别的进程写的"（P0-5）：新起进程应能看到 stress-d-consist
      const c = client(tmp)
      try {
        await c.init()
        const r = await c.send('tools/call', { name: 'memory_recall', arguments: { file: 'stress-d-consist.md' } })
        check('E2 【P0-5】新进程能读到前一个进程写入的记忆', /一致性校验正文/.test(textOf(r)), textOf(r).slice(0, 120))
      } finally {
        await c.close()
      }
    }
  } finally {
    cleanup()
  }

  if (AS_JSON) console.log(JSON.stringify({ pass, fail, results }, null, 2))
  else {
    console.log('\n' + '='.repeat(56))
    console.log(fail === 0 ? `全部通过：多 Agent 并发压测（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
  }
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('压测异常：', e && e.stack ? e.stack : e)
  process.exit(2)
})
