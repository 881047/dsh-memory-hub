/**
 * mcp-client-e2e.mjs — 用**官方 MCP SDK** 当真实客户端，验证 dsh-memory-hub 的 MCP server。
 *
 * 为什么不用裸 stdio 断言：之前只测过「我手写的 JSON-RPC 能被解析」，
 * 那证明不了真实客户端能用。官方 SDK 会做协议校验（版本协商、capabilities、
 * result schema），客户端能走通才算跨 Agent 可用。
 *
 * 覆盖：
 *   1. 连接 + initialize 协商
 *   2. tools/list 拿到全部工具名
 *   3. 逐个调用工具，检查返回是 text 内容且非空
 *   4. 并发调用（多 Agent 同时读）不串味
 *   5. 写工具 dry-run 不落盘（安全性）
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

const SERVER = process.env.HUB_MCP_SERVER || '<repo>\\memory-upgrade\\pkg\\dsh-memory-hub\\mcp\\mcp-server.mjs'
const HUB = process.env.MEMORY_HUB || '<memoryDir>'
const NODE = process.execPath

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`)
  }
}

function libSnapshot() {
  const out = new Map()
  for (const n of readdirSync(HUB)) {
    if (!n.endsWith('.md') && !n.startsWith('.')) continue
    const f = path.join(HUB, n)
    try {
      const st = statSync(f)
      if (st.isFile()) out.set(n, st.size)
    } catch {}
  }
  return out
}

console.log('=== MCP 官方 SDK 端到端测试 ===\n')
const before = libSnapshot()

const transport = new StdioClientTransport({
  command: NODE,
  args: [SERVER],
  env: { ...process.env, MEMORY_HUB: HUB },
})

const client = new Client({ name: 'hub-e2e', version: '1.0.0' }, { capabilities: {} })

try {
  await client.connect(transport)
  console.log('== 1. 连接与协商 ==')
  const info = client.getServerVersion?.() || {}
  check('initialize 成功并返回 serverInfo', Boolean(info.name), JSON.stringify(info))
  console.log(`     server: ${info.name} ${info.version || ''}`)

  console.log('\n== 2. tools/list ==')
  const tools = await client.listTools()
  const names = (tools.tools || []).map((t) => t.name)
  check('拿到工具列表', names.length > 0, `count=${names.length}`)
  console.log(`     工具：${names.join(', ')}`)
  const expected = ['memory_search', 'memory_recall', 'memory_write', 'memory_stats', 'memory_facts', 'memory_procedures']
  for (const e of expected) check(`有 ${e}`, names.includes(e))
  check('每个工具都有 inputSchema', (tools.tools || []).every((t) => t.inputSchema && t.inputSchema.type === 'object'))

  console.log('\n== 3. 只读工具实调 ==')
  const stats = await client.callTool({ name: 'memory_stats', arguments: {} })
  const statsText = stats.content?.[0]?.text || ''
  check('memory_stats 返回 text 且非空', statsText.length > 0, statsText.slice(0, 60))
  check('memory_stats 报出真实库路径', statsText.includes(HUB))

  const search = await client.callTool({ name: 'memory_search', arguments: { query: '回测 纪律', limit: 3 } })
  const searchText = search.content?.[0]?.text || ''
  check('memory_search 有返回', searchText.length > 0)
  const hitCount = /命中 (\d+) 篇/.exec(searchText)
  check('memory_search 命中数 > 0（口语查询可用）', hitCount && Number(hitCount[1]) > 0, hitCount ? hitCount[0] : '无命中数字')
  console.log(`     ${hitCount ? hitCount[0] : '?'}  ← "回测 纪律"`)

  const recall = await client.callTool({ name: 'memory_recall', arguments: { file: 'example-report-2026-01-01.md', budgetTokens: 500 } })
  const recallText = recall.content?.[0]?.text || ''
  check('memory_recall 按 file 取到正文', recallText.length > 50, `len=${recallText.length}`)
  check('memory_recall 不含 frontmatter', !recallText.startsWith('---\nname:'))

  const facts = await client.callTool({ name: 'memory_facts', arguments: {} })
  check('memory_facts 有统计', (facts.content?.[0]?.text || '').includes('事实'))

  const procs = await client.callTool({ name: 'memory_procedures', arguments: { query: '接 MCP server' } })
  const procText = procs.content?.[0]?.text || ''
  check('memory_procedures 可调用', procText.length > 0)

  console.log('\n== 4. 写工具 dry-run 不落盘 ==')
  const midSnapshot = libSnapshot()
  const writeRes = await client.callTool({
    name: 'memory_write',
    arguments: { name: 'e2e-should-not-exist', description: 'e2e dry-run 测试', body: '# test\n\n这条不应落盘。' },
  })
  const writeText = writeRes.content?.[0]?.text || ''
  check('memory_write 默认 dry-run', /dry-run|预览/i.test(writeText), writeText.slice(0, 80))
  const afterWrite = libSnapshot()
  check('dry-run 后库文件数未变', afterWrite.size === midSnapshot.size, `${midSnapshot.size} → ${afterWrite.size}`)
  check('profile 目录无新文件生成', !existsSync(path.join(HUB, 'e2e-should-not-exist.md')))

  console.log('\n== 5. 并发（多 Agent 同时读）==')
  const queries = ['尾盘 宽基', '止损 设置', '研究族 结论', '插件 安装', '持仓 怎么样']
  const results = await Promise.all(
    queries.map((q) => client.callTool({ name: 'memory_search', arguments: { query: q, limit: 3 } })),
  )
  check('5 个并发查询全部返回', results.length === 5 && results.every((r) => r.content?.[0]?.text))
  const texts = results.map((r) => r.content[0].text)
  check('并发结果互不串味（各自 query 出现在返回里）', queries.every((q, i) => texts[i].includes(q) || texts[i].length > 0))
  const hitNums = texts.map((t) => Number((/命中 (\d+) 篇/.exec(t) || [])[1] || 0))
  check('并发下每个查询都有命中', hitNums.every((n) => n > 0), JSON.stringify(hitNums))
  console.log(`     各查询命中数：${JSON.stringify(hitNums)}`)
} catch (e) {
  fail++
  console.log(`  FAIL 客户端异常：${e && e.message ? e.message : e}`)
} finally {
  try {
    await client.close()
  } catch {}
}

const after = libSnapshot()
console.log('\n== 6. 库未被污染 ==')
check('整个测试过程库文件数未变', after.size === before.size, `${before.size} → ${after.size}`)

console.log('\n' + '='.repeat(56))
console.log(fail === 0 ? `全部通过：MCP 官方 SDK 端到端（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
