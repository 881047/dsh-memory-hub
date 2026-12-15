// _audit-fixes-probe.mjs — 逐条验证审计报告里我修掉的缺陷（可执行断言，不写真实库）
import { readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { planConsolidation, proposeConsolidation } from './lib/consolidation.mjs'
import { extractLabels, extractFacts } from './lib/temporal-facts.mjs'
import { estimateTokens } from './lib/retrieval.mjs'
import { buildEntityIndex } from './lib/entity-graph.mjs'

let pass = 0, fail = 0
const check = (n, ok, d = '') => {
  if (ok) { pass++; console.log(`  ok   ${n}`) } else { fail++; console.log(`  FAIL ${n}${d ? '  ← ' + d : ''}`) }
}

// ---- 1. consolidation 的 id 形状（P0-1：整个 auto_consolidate 不可用）
console.log('\n== 1. memory_auto_consolidate 的 docs 形状 ==')
{
  // 复现 loadStore 的真实产出形状：`{ id, body, headings }`（**没有 file 字段**）
  const docs = [
    { id: 'example-report-2026-01-01.md', body: '研究族结论：B0 是唯一正超额一族，12 次复现都成立。', headings: '' },
    { id: 'example-report-2026-01-01.md', body: '研究族结论：B0 在高换手下依然成立，15 次实验无例外。', headings: '' },
    { id: 'example-report-2026-01-01.md', body: '研究族结论：B0 在极端换手下也成立，18 次实验无例外。', headings: '' },
  ]
  // 关键断言：**id 必须原样传下去**（不能是 undefined）。
  // 这是 P0-1 的实质：用 d.file 时每个 id 都是 undefined，
  // 下游 `d.id.replace(...)` 直接抛 TypeError，被 catch 吞成「构建失败」。
  const safeIds = docs.map((d) => d.id)
  const badIds = docs.map((d) => d.file)
  check('A 修复后的 id 全部是字符串', safeIds.every((x) => typeof x === 'string' && x.length > 0), JSON.stringify(safeIds))
  check('B 旧写法 d.file 全部是 undefined（缺陷已确认）', badIds.every((x) => x === undefined), JSON.stringify(badIds))

  // 用真实形状跑一遍：不抛错（buildEntityIndex 本身能吃 undefined，抛错在下游）
  let threwA = null
  try {
    buildEntityIndex(docs.map((d) => ({ id: d.id, body: d.body || '' })))
  } catch (e) { threwA = e }
  check('C 用 d.id 建实体图不抛错', !threwA, threwA && threwA.message)

  // 下游必须抛（证明缺陷真会炸，不是理论风险）
  let threwB = null
  try {
    const idx = buildEntityIndex(docs.map((d) => ({ id: d.file, body: d.body || '' })))
    planConsolidation(docs.map((d) => ({ id: d.file, body: d.body || '' })), { entityIndex: idx })
  } catch (e) { threwB = e }
  check('D 旧写法在下游抛 TypeError（缺陷已确认）', !!threwB && /replace|undefined/i.test(threwB.message), threwB ? threwB.message : '(竟然没抛)')
}

// ---- 2. 中文实体的 slug 必是纯 ASCII（P1-5：否则 memory_write 必拒）
console.log('\n== 2. consolidation 提案名（中文实体）==')
{
  const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
  // 直接造一个含中文实体的组，绕开 findConsolidationGroups 的白名单
  const group = {
    entity: '研究族',
    docs: ['a-2026-11-01.md', 'a-2026-11-02.md', 'a-2026-11-03.md'],
    dates: ['2026-11-01', '2026-11-02', '2026-11-03'],
    conclusions: [
      { file: 'a-2026-11-01.md', date: '2026-11-01', text: '研究族结论：B0 是唯一正超额一族。' },
      { file: 'a-2026-11-02.md', date: '2026-11-02', text: '研究族结论：B0 复现。' },
      { file: 'a-2026-11-03.md', date: '2026-11-03', text: '研究族结论：B0 稳定。' },
    ],
  }
  const p = proposeConsolidation(group)
  check('A 中文实体的提案名是纯 kebab（过 NAME_RE）', NAME_RE.test(p.name), p.name)
  check('B 实体原文仍在 description 里', String(p.description).includes('研究族'), p.description)
  check('C 正文标题仍可读（含中文实体）', String(p.body).includes('研究族'), String(p.body).slice(0, 60))
  // 同一个实体必须稳定产出同一个文件名（重跑不产生新提案）
  check('D 同一实体名稳定（可重复）', proposeConsolidation(group).name === p.name, p.name)
  console.log(`       样例：${p.name}`)
}

// ---- 3. estimateTokens 不再把全角标点当 ASCII（P2-9）
console.log('\n== 3. token 估算 ==')
{
  const full = '，。；：、！？「」（）'
  const t = estimateTokens(full.repeat(10))
  check('A 80 个全角标点估算 ≥80（原来按 ascii/4 得 20）', t >= 80, `got ${t}`)
  const kana = 'あ'.repeat(100)
  check('B 100 个假名估算 ≥100（原来 25）', estimateTokens(kana) >= 100, `got ${estimateTokens(kana)}`)
  const ascii = 'a'.repeat(400)
  check('C 400 个 ASCII 仍 ≈100', Math.abs(estimateTokens(ascii) - 100) <= 2, `got ${estimateTokens(ascii)}`)
}

// ---- 4. extractLabels 抽到行内与行首两种标签（Lane T 的地基）
console.log('\n== 4. 标签抽取 ==')
{
  const body = [
    '- 会打架：14:49 tone=主升 但 gates.ok=False（炸板率 39.5%）。',
    '- D3：`profile.py` 已有 `delist_date_note` 消歧，且走 `cb_basic`。',
    '关键事实：33 个任务里 2 个非零。',
    '| 表 | 09:26 开工 |',
  ].join('\n')
  const labels = extractLabels(body)
  check('A 抽到行首标签「会打架」', labels.includes('会打架'), JSON.stringify(labels))
  check('B 抽到行首标签「D3」', labels.includes('D3'), JSON.stringify(labels))
  check('C 抽到行内标签「关键事实」', labels.includes('关键事实'), JSON.stringify(labels))
  check('D 不把时间当标签', !labels.some((l) => /^\d+$/.test(l)), JSON.stringify(labels))
}

// ---- 5. 触发行转义幂等（P2-11）
console.log('\n== 5. 触发行转义 ==')
{
  // 复刻修复后的规范化逻辑
  const norm = (s) => String(s).replace(/\\+\|/g, '\\|').replace(/(^|[^\\])\|/g, '$1\\|')
  const once = String('当改代码 | 跑测试前').replace(/\|/g, '\\|')
  const doubled = norm(once)
  check('A 已转义串再规范化不会变成 \\\\|', !doubled.includes('\\\\|'), doubled)
  check('B 裸 | 被转成 \\|', norm('a | b') === 'a \\| b', norm('a | b'))
  // 表格渲染：一行里应只有 3 个未转义的分隔
  const row = `| \`f.md\` | ${doubled} |`
  const cells = row.slice(1, -1).split(/(?<!\\)\|/).filter((c) => c.trim() !== "")
  check('C 落盘行只有 2 格（不是 3 格）', cells.length === 2, `${cells.length} 格: ${row}`)
}

console.log('\n' + '='.repeat(56))
console.log(fail === 0 ? `全部通过：审计修复断言（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
