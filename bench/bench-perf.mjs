#!/usr/bin/env node
/**
 * bench-perf.mjs — 检索性能基线（多轮取中位数，避免单次抖动误判）。
 *
 * 为什么要多轮：本机单次测量波动 ±25%（18.3 / 13.8 / 18.7 ms 都出现过），
 * 而"优化前后差 1 ms"这种结论在单次测量里完全不可信。
 *
 * 用法：
 *   node bench/bench-perf.mjs                 # 5 轮取中位数
 *   node bench/bench-perf.mjs --rounds 9
 *   node bench/bench-perf.mjs --json
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { prepareRetrieval } from '../lib/retrieval.mjs'
import { loadHub } from './hub-loader.mjs'

const HUB = process.env.MEMORY_HUB || fileURLToPath(new URL('../examples/demo-hub', import.meta.url))
const AS_JSON = process.argv.includes('--json')
const rIdx = process.argv.indexOf('--rounds')
const ROUNDS = rIdx > 0 ? Math.max(1, parseInt(process.argv[rIdx + 1], 10) || 5) : 5

// 2026-12-15 收尾：读库统一走 hub-loader（原来自己复制了一份 splitFrontmatter，
// 且没排除点文件 ⇒ 多读一篇 .triggers.md，与 score-bench 口径不一致）。
const loaded = loadHub(HUB)
const { docs, triggers, indexRows, metaByFile } = loaded
const bench = JSON.parse(readFileSync(new URL('./bench-longmemeval.json', import.meta.url), 'utf8'))
const queries = bench.items.map((i) => i.query)

const median = (a) => {
  const s = a.slice().sort((x, y) => x - y)
  return s[Math.floor(s.length / 2)]
}

// ---- 建索引：冷启动（首次）与热缓存（同样的入参再调）
const cold = []
for (let r = 0; r < ROUNDS; r++) {
  // 用不同的 docs 数组引用强制重建（缓存按引用指纹命中）
  const docsN = docs.map((d) => ({ ...d }))
  const t0 = process.hrtime.bigint()
  prepareRetrieval({ docs: docsN, triggers, indexRows, metaByFile, retrieval: {} })
  cold.push(Number(process.hrtime.bigint() - t0) / 1e6)
}

const prepared = prepareRetrieval({ docs, triggers, indexRows, metaByFile, retrieval: {} })
// 预热 JIT（不计入）
for (let i = 0; i < 2; i++) for (const q of queries) prepared.search(q, Date.now())

const perRound = []
for (let r = 0; r < ROUNDS; r++) {
  const t0 = process.hrtime.bigint()
  for (const q of queries) prepared.search(q, Date.now())
  perRound.push(Number(process.hrtime.bigint() - t0) / 1e6 / queries.length)
}

// 单条最慢（取中位轮次的分布，避免挑到最差那轮）
const single = queries
  .map((q) => {
    const t = process.hrtime.bigint()
    prepared.search(q, Date.now())
    return [q, Number(process.hrtime.bigint() - t) / 1e6]
  })
  .sort((a, b) => b[1] - a[1])

const out = {
  hub: HUB,
  docs: docs.length,
  queries: queries.length,
  rounds: ROUNDS,
  prepareColdMs: { median: +median(cold).toFixed(1), min: +Math.min(...cold).toFixed(1), max: +Math.max(...cold).toFixed(1) },
  queryMs: { median: +median(perRound).toFixed(2), min: +Math.min(...perRound).toFixed(2), max: +Math.max(...perRound).toFixed(2) },
  slowest: single.slice(0, 5).map(([q, ms]) => ({ ms: +ms.toFixed(2), q: q.slice(0, 50) })),
}

if (AS_JSON) {
  console.log(JSON.stringify(out, null, 2))
} else {
  console.log(`\n=== 检索性能（hub=${out.hub}，${out.docs} 篇 / ${out.queries} 条查询，${ROUNDS} 轮）===`)
  console.log(`建索引（冷）  中位 ${out.prepareColdMs.median} ms   [${out.prepareColdMs.min}–${out.prepareColdMs.max}]`)
  console.log(`单查询        中位 ${out.queryMs.median} ms   [${out.queryMs.min}–${out.queryMs.max}]`)
  console.log('\n最慢 5 条：')
  for (const s of out.slowest) console.log(`  ${String(s.ms).padStart(6)} ms  ${s.q}`)
}
