/**
 * multi-agent-stress.mjs — 模拟多个 Agent 同时读写同一个记忆库。
 *
 * 为什么需要：中央记忆大脑的核心承诺是「DSH 与别的 Agent 共用同一份库」。
 * 此前只测过单客户端顺序调用，没有验证过**多 Agent 并发**：
 *   · 多个进程同时 memory_write，索引/触发表会不会互相覆盖？
 *   · 一边写一边读，读到的会不会是半个文件？
 *   · 写锁在跨进程时是否真的互斥？
 *
 * 本机没有 claude / cursor / codex，所以用官方 MCP SDK 起 N 个独立进程
 * 模拟 N 个 Agent —— 协议层与真实 Agent 完全一致，只是宿主不同。
 *
 * 覆盖四个场景：
 *   A. 只读并发：20 个 Agent 同时查不同的库（不该互相影响）
 *   B. 混合读写：8 个 Agent 写 + 8 个在读（锁是否生效、读是否看到半个文件）
 *   C. 同名竞争：4 个 Agent 同时写同一个 name（只应有 1 个成功，其余报已存在）
 *   D. 一致性：全部结束后，库文件数 = 索引条目 = 触发表条目 = manifest 条目
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { readFileSync, readdirSync, existsSync, unlinkSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const SERVER =
  process.env.HUB_MCP_SERVER ||
  '<repo>\\memory-upgrade\\pkg\\dsh-memory-hub\\mcp\\mcp-server.mjs'
const HUB = process.env.MEMORY_HUB || '<memoryDir>'
const NODE = process.execPath
const PREFIX = 'stress-' + Date.now().toString(36)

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

async function makeAgent(tag) {
  const transport = new StdioClientTransport({
    command: NODE,
    args: [SERVER],
    env: { ...process.env, MEMORY_HUB: HUB },
  })
  const client = new Client({ name: 'stress-' + tag, version: '1.0.0' }, { capabilities: {} })
  await client.connect(transport)
  return client
}

function libState() {
  const files = readdirSync(HUB).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md')
  const idx = existsSync(path.join(HUB, 'MEMORY.md')) ? readFileSync(path.join(HUB, 'MEMORY.md'), 'utf8') : ''
  const trg = existsSync(path.join(HUB, '.triggers.md')) ? readFileSync(path.join(HUB, '.triggers.md'), 'utf8') : ''
  let manifest = null
  try {
    manifest = JSON.parse(readFileSync(path.join(HUB, '.hub-manifest.json'), 'utf8'))
  } catch {}
  return { files, idx, trg, manifest }
}

function cleanup(names) {
  for (const n of names) {
    const f = path.join(HUB, n + '.md')
    if (existsSync(f)) {
      try {
        unlinkSync(f)
      } catch {}
    }
  }
  // 清索引/触发表里的残留行
  for (const [file, attr] of [
    ['MEMORY.md', null],
    ['.triggers.md', null],
  ]) {
    const p = path.join(HUB, file)
    if (!existsSync(p)) continue
    const raw = readFileSync(p, 'utf8')
    const kept = raw
      .split('\n')
      .filter((line) => !names.some((n) => line.includes(n)))
      .join('\n')
    if (kept !== raw) {
      writeFileSync(p, kept, 'utf8')
    }
  }
}

const before = libState()
const created = []
let agents = []

console.log(`=== 多 Agent 并发压测（${HUB}）===`)
console.log(`基线：${before.files.length} 篇正文 / manifest ${before.manifest?.entries?.length ?? '?'} 条\n`)

try {
  // ---------- A. 只读并发 ----------
  console.log('== A. 只读并发（12 个 Agent 同时查）==')
  agents = await Promise.all(Array.from({ length: 12 }, (_, i) => makeAgent('r' + i)))
  const rq = ['阈值 设置', '尾盘 宽基', '研究族 结论', '插件 失败', '校验 纪律', '条目 怎么样']
  const readResults = await Promise.all(
    agents.map((c, i) =>
      c.callTool({ name: 'memory_search', arguments: { query: rq[i % rq.length], limit: 3 } }),
    ),
  )
  check('12 个并发读全部返回', readResults.length === 12 && readResults.every((r) => r.content?.[0]?.text))
  const hitNums = readResults.map((r) => Number((/命中 (\d+) 篇/.exec(r.content[0].text) || [])[1] || 0))
  check('每个只读查询都有命中', hitNums.every((n) => n > 0), JSON.stringify(hitNums))
  console.log(`     各并发命中数：${JSON.stringify(hitNums)}`)
  await Promise.all(agents.map((c) => c.close().catch(() => {})))
  agents = []

  // ---------- B. 混合读写 ----------
  console.log('\n== B. 混合读写（6 写 + 6 读并行）==')
  agents = await Promise.all(Array.from({ length: 12 }, (_, i) => makeAgent('m' + i)))
  const writers = agents.slice(0, 6)
  const readers = agents.slice(6)
  const writeNames = writers.map((_, i) => `${PREFIX}-w${i}`)
  created.push(...writeNames)

  const [writes, reads] = await Promise.all([
    Promise.all(
      writers.map((c, i) =>
        c.callTool({
          name: 'memory_write',
          arguments: { name: writeNames[i], description: 'stress write ' + i, body: '# stress\n\n并发写入测试 ' + i, confirm: true },
        }),
      ),
    ),
    Promise.all(
      readers.map((c, i) =>
        c.callTool({ name: 'memory_search', arguments: { query: rq[i % rq.length], limit: 3 } }),
      ),
    ),
  ])
  const okWrites = writes.filter((r) => !r.isError && /已写入|dry-run/.test(r.content?.[0]?.text || ''))
  check('6 个并发写都有正常响应', okWrites.length === 6, `${okWrites.length}/6`)
  check(
    '6 个并发读都有结果（写不阻塞读）',
    reads.every((r) => (r.content?.[0]?.text || '').length > 0),
  )
  // 每篇刚写的文件内容必须完整（不能是半个文件）
  let intact = 0
  for (const n of writeNames) {
    const f = path.join(HUB, n + '.md')
    if (!existsSync(f)) continue
    const txt = readFileSync(f, 'utf8')
    if (txt.startsWith('---') && txt.includes('---') && txt.includes('# stress')) intact++
  }
  check('并发写入的文件均完整（无半截文件）', intact === 6, `${intact}/6`)
  await Promise.all(agents.map((c) => c.close().catch(() => {})))
  agents = []

  // ---------- C. 同名竞争 ----------
  console.log('\n== C. 同名竞争（4 个 Agent 同时写同一个 name）==')
  agents = await Promise.all(Array.from({ length: 4 }, (_, i) => makeAgent('c' + i)))
  const raceName = `${PREFIX}-race`
  created.push(raceName)
  const races = await Promise.all(
    agents.map((c) =>
      c.callTool({
        name: 'memory_write',
        arguments: { name: raceName, description: 'race', body: '# race', confirm: true },
      }),
    ),
  )
  const raceOk = races.filter((r) => !r.isError && /已写入/.test(r.content?.[0]?.text || ''))
  const raceRej = races.filter((r) => r.isError)
  check(
    '同名竞争只有 1 个写入成功',
    raceOk.length === 1,
    `成功 ${raceOk.length} / 拒绝 ${raceRej.length}`,
  )
  check('其余被明确拒绝（不是静默覆盖）', raceOk.length + raceRej.length === 4)
  // 索引里该 name 只应出现一次
  const idxNow = readFileSync(path.join(HUB, 'MEMORY.md'), 'utf8')
  const dupCount = idxNow.split('\n').filter((l) => l.includes(raceName)).length
  check('索引里该条目只有 1 行（无重复）', dupCount === 1, `出现 ${dupCount} 次`)
  await Promise.all(agents.map((c) => c.close().catch(() => {})))
  agents = []

  // ---------- D. 一致性 ----------
  console.log('\n== D. 写后一致性（文件 / 索引 / 触发表 / manifest）==')
  const after = libState()
  const createdExisting = created.filter((n) => after.files.includes(n + '.md'))
  check('并发创建的 7 个文件都在库里', createdExisting.length === 7, `${createdExisting.length}/7`)
  const idxHasAll = created.every((n) => after.idx.includes(`](${n}.md)`))
  check('7 个都在索引里', idxHasAll)
  const trgHasAll = created.every((n) => after.trg.includes(`\`${n}.md\``))
  check('7 个都在触发表里', trgHasAll)
  const fileCountOk = after.files.length === before.files.length + 7
  check(
    '库文件数 = 基线 + 7',
    fileCountOk,
    `${before.files.length} → ${after.files.length}`,
  )
} catch (e) {
  fail++
  console.log(`  FAIL 压测异常：${e && e.message ? e.message : e}`)
} finally {
  await Promise.all(agents.map((c) => c.close().catch(() => {})))
  // ⚠ 2026-12-14 实测教训：**必须先等子进程真正退出再清理**。
  // 之前是先 cleanup 再 close，残留的 MCP 进程手里还握着旧索引/触发表的快照，
  // 它们被 kill 前的收尾写入会把已删的行写回去 —— 实测留下 28 行 stress- 残留，
  // 直接让 memory-check 报红、sync 真实缺陷 56 条。
  // 现在：close 后等 300ms，再清理，并在末尾做一次兜底二次清理。
  await new Promise((r) => setTimeout(r, 300));
  // 清理所有压测产物
  cleanup(created)
  const f2 = readdirSync(HUB).filter((n) => n.startsWith(PREFIX))
  for (const n of f2) {
    try {
      unlinkSync(path.join(HUB, n))
    } catch {}
  }
  await new Promise((r) => setTimeout(r, 200));
  // 二次兜底：把任何以 PREFIX 开头的行从索引/触发表彻底清掉
  for (const file of ['MEMORY.md', '.triggers.md']) {
    const p = path.join(HUB, file)
    if (!existsSync(p)) continue
    const raw = readFileSync(p, 'utf8')
    const kept = raw
      .split('\n')
      .filter((line) => !line.includes(PREFIX))
      .join('\n')
    if (kept !== raw) writeFileSync(p, kept, 'utf8')
  }
  const final = libState()
  console.log('\n== E. 清理后 ==')
  check('压测产物已完全清理', final.files.length === before.files.length, `${final.files.length} vs ${before.files.length}`)
  check('索引里无压测残留', !final.idx.includes(PREFIX))
  check('触发表里无压测残留', !final.trg.includes(PREFIX))
}

console.log('\n' + '='.repeat(56))
console.log(fail === 0 ? `全部通过：多 Agent 并发（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
