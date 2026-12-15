#!/usr/bin/env node
/**
 * score-bench.mjs — 按 LongMemEval 口径给记忆库检索打分。
 *
 * 与 build-bench.py 配套：读取 bench-longmemeval.json，对每题调检索，
 * 按三类指标报告：
 *   Recall@k      gold_files 里有多少被召回（单/多跳/时间/更新题）
 *   Prec@1        第一名是否命中 gold（更严格）
 *   Abstain-Acc   拒答题是否被正确判为"无命中"
 * 并按类别分别报告——单一总分最容易掩盖短板。
 *
 * 用法：
 *   node score-bench.mjs                    # 用当前库（默认 <memoryDir>）
 *   node score-bench.mjs --hub <dir> --k 5
 *   node score-bench.mjs --json             # 机器可读
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const HUB = process.env.MEMORY_HUB || fileURLToPath(new URL('../examples/demo-hub', import.meta.url))

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt
}
const asJson = process.argv.includes('--json')
const K = parseInt(arg('k', '5'), 10)
const hub = arg('hub', HUB)
const benchPath = arg('bench', join(HERE, 'bench-longmemeval.json'))
// 2026-12-14：多跳/更新题的 gold 常是同一事实的两份上游副本。
// 默认口径（折叠）只返回原件；--expand-duplicates 模拟 memory_search 的
// includeDuplicates: true（把副本补回）。两个口径都报告，才反映真实能力。
const expandDuplicates = process.argv.includes('--expand-duplicates')
// 2026-12-15：`--dump <file>` 把每题 top3 落成 JSON，供 A/B 对比定位"哪一题掉了"
// （只改分数看不出来；本轮 description 修复后 KU Top1 掉 1 道，就是靠它定位的）。
const dumpIdx = process.argv.indexOf('--dump')
const DUMP = dumpIdx > 0 ? process.argv[dumpIdx + 1] : null

// ---- 载入检索实现：优先用插件模块（保证测的是线上真实逻辑）----
let retrieve, prepareRetrieval, parseIndex, parseTriggers, buildEntityAliases
try {
  const mod = await import('../lib/retrieval.mjs')
  ;({ retrieve, prepareRetrieval, parseIndex, parseTriggers, buildEntityAliases } = mod)
} catch (e) {
  console.error('无法加载 ../lib/retrieval.mjs:', e.message)
  process.exit(2)
}

// ---- 读库：统一走 hub-loader（2026-12-15 收尾：4 个 bench 脚本各自实现的
// splitFrontmatter 已经互相不一致，bench-ablate 曾因漏 metadata 块而算出另一套数字）----
let loaded
try {
  const { loadHub } = await import('./hub-loader.mjs')
  loaded = loadHub(hub)
} catch (e) {
  console.error('无法加载 hub-loader:', e.message)
  process.exit(2)
}
const { docs, metaByFile, indexRows, triggers, indexText, triggerText, manualAliases } = loaded
const prepared = prepareRetrieval({ docs, triggers, indexRows, metaByFile, manualAliases, retrieval: {} })

// ---- 打分 ----
const bench = JSON.parse(readFileSync(benchPath, 'utf8'))
const byClass = {}
const failures = []

for (const item of bench.items) {
  const nowMs = Date.now()
  let hits = []
  try {
    const r = prepared.search(item.query, nowMs)
    hits = (r.hits || []).map((h) => (h && typeof h === "object" ? h.file : h)).filter((x) => typeof x === "string")
    // 2026-12-14：--expand-duplicates 时把 folded 副本补回，等价于
    // memory_search(includeDuplicates: true)（多跳题需要"列出所有记录"）。
    // ⚠ 但**拒答题不展开**：副本仍是同一事实，多加一条会让"库里没有"这个判断
    // 被重复命中掩盖（多口径对比时实测把 abstention 从 100% 拉下来）。
    if (expandDuplicates && item.class !== 'abstention') {
      const expanded = []
      for (const h of r.hits || []) {
        if (!h || typeof h !== "object") continue
        expanded.push(h.file)
        for (const d of h.duplicates || []) expanded.push(d)
      }
      if (expanded.length) hits = expanded
    }
  } catch (e) {
    hits = []
  }
  const cls = item.class
  byClass[cls] ||= { n: 0, recallSum: 0, prec1: 0, abstainOk: 0, total: 0 }
  const b = byClass[cls]
  b.n++; b.total++

  if (cls === 'abstention') {
    if (hits.length === 0) { b.abstainOk++; b.recallSum += 1 } else {
      b.recallSum += 0
      if (failures.length < 30) failures.push({ id: item.id, cls, q: item.query, got: hits.slice(0, K), want: '无命中' })
    }
  } else {
    const gold = new Set(item.gold_files)
    const top = hits.slice(0, K)
    const found = top.filter((f) => gold.has(f)).length
    // 2026-12-14：knowledge-update / multi-hop 的 gold 是「同一事实的多个副本」
    // （example-project-X.md 与 d-example-project-workbuddy-daily-X.md 内容相同）。
    // 要求召回**全部副本**会让"返回了正确内容"被判错；这些类别按
    // 「命中任一 gold 即算召回」计（LongMemEval 的 answer-level 口径也是命中即可）。
    // single-hop / temporal 仍按 gold 覆盖率计（通常只有 1 个 gold，两者等价）。
    const anyOfGold = cls === 'knowledge-update' || cls === 'multi-hop'
    const recall = gold.size ? (anyOfGold ? (found > 0 ? 1 : 0) : found / gold.size) : 0
    b.recallSum += recall
    if (top[0] && gold.has(top[0])) b.prec1++
    // 2026-12-14：multi-hop 的 gold 天然是 2 篇（需要跨篇），Top1 只能命中其一，
    // 用 Top1 衡量它对这类题不公平。补充 Top-K 覆盖指标：前 gold.size 名里
    // 是否召回全部 gold（这才是"多跳检索成功"的正确定义）。
    if (cls === 'multi-hop' && gold.size > 1) {
      const cover = top.slice(0, gold.size).filter((f) => gold.has(f)).length
      b.coverSum = (b.coverSum || 0) + (cover / gold.size)
    }
    if (recall < 1 && failures.length < 30) {
      failures.push({ id: item.id, cls, q: item.query, got: top, want: [...gold] })
    }
  }
}

// 2026-12-15：--dump 把每题 top3 + 是否 Top1 写出去（A/B 定位用）
if (DUMP) {
  const detail = bench.items.map((item) => {
    let top = []
    try {
      const r = prepared.search(item.query, Date.now())
      top = (r.hits || []).slice(0, 3).map((h) => ({ file: h.file, lanes: h.lanes, score: h.score }))
    } catch {}
    const gold = new Set(item.gold_files || [])
    return {
      id: item.id,
      class: item.class,
      q: item.query,
      gold: [...gold],
      top1Hit: item.class !== 'abstention' && !!top[0] && gold.has(top[0].file),
      top,
    }
  })
  writeFileSync(DUMP, JSON.stringify({ at: new Date().toISOString(), detail }, null, 1), 'utf8')
  console.log(`--dump → ${DUMP}`)
}

const rows = []
let allN = 0, allRecall = 0, allPrec1 = 0
for (const [cls, b] of Object.entries(byClass)) {
  const recall = b.recallSum / b.n
  allN += b.n; allRecall += b.recallSum
  const isAbstain = cls === 'abstention'
  const p1 = isAbstain ? b.abstainOk / b.n : b.prec1 / b.n
  if (!isAbstain) allPrec1 += b.prec1
  // multi-hop 用「Top-gold.size 覆盖」作为它自己的准确率指标
  const p1Reported = cls === 'multi-hop' && b.coverSum != null ? b.coverSum / b.n : p1
  rows.push({
    class: cls,
    n: b.n,
    recall: +(recall * 100).toFixed(1),
    prec1: +(p1Reported * 100).toFixed(1),
    note: isAbstain ? '拒答正确率' : cls === 'multi-hop' ? 'Top-2 覆盖' : 'Top1 命中率',
  })
}

const result = {
  hub,
  docs: docs.length,
  bench: benchPath,
  k: K,
  overall: {
    n: allN,
    recall: +((allRecall / allN) * 100).toFixed(1),
  },
  byClass: rows,
  failures: failures.slice(0, 20),
}

if (asJson) {
  console.log(JSON.stringify(result, null, 2))
} else {
  console.log(`\n=== LongMemEval 口径评分（hub=${hub}，${docs.length} 篇，k=${K}）===`)
  console.log(`总题数: ${allN}   总体 Recall@${K}: ${result.overall.recall}%\n`)
  const pad = (s, n) => String(s).padEnd(n)
  console.log(pad('类别', 20) + pad('题数', 6) + pad('Recall', 10) + 'Top1/拒答')
  console.log('-'.repeat(52))
  for (const r of rows.sort((a, b) => a.class.localeCompare(b.class))) {
    console.log(pad(r.class, 20) + pad(r.n, 6) + pad(r.recall + '%', 10) + r.prec1 + '% (' + r.note + ')')
  }
  if (failures.length) {
    console.log(`\n--- 失败样例（前 ${Math.min(failures.length, 8)} 条）---`)
    for (const f of failures.slice(0, 8)) {
      console.log(`[${f.cls}] ${f.q}`)
      console.log(`   期望: ${JSON.stringify(f.want)}`)
      console.log(`   实得: ${JSON.stringify(f.got)}`)
    }
  }
}
