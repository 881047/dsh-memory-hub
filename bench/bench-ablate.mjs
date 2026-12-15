#!/usr/bin/env node
/**
 * bench-ablate.mjs — 逐个关闭通道，看各项指标的真实贡献（诚实归因）
 *
 * 2026-12-15 收尾修正：本文件原来自己复制了一份读库逻辑，**已经与 score-bench 不一致**：
 *   · 没排除点文件 ⇒ 把 `.triggers.md` 当正文（多 1 篇）
 *   · splitFrontmatter 不解析 metadata 子块 ⇒ type 恒空 ⇒ 类型权重全走默认
 * 所以它报出来的数字（KU 68.4% / multi-hop 91.1%）跟 score-bench 的（65.8% / 92.2%）
 * 对不上。现在统一走 `hub-loader.mjs`，口径与 score-bench 完全一致。
 *
 * 另外 multi-hop 的「准确率」按与 score-bench 相同的口径报 Top-gold.size 覆盖
 * （不是 Top1）——之前这里报 Top1，会让 multi-hop 看起来很差，与分数表不一致。
 *
 * 用法：
 *   node bench/bench-ablate.mjs            # 用当前库
 *   node bench/bench-ablate.mjs <hub>
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { prepareRetrieval } from '../lib/retrieval.mjs'
import { loadHub } from './hub-loader.mjs'

const hub = process.argv[2] || fileURLToPath(new URL('../examples/demo-hub', import.meta.url))
const loaded = loadHub(hub)
const bench = JSON.parse(readFileSync(new URL('./bench-longmemeval.json', import.meta.url), 'utf8'))

const median = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)]

function run(label, retrieval) {
  const p = prepareRetrieval({ ...loaded, retrieval })
  const by = {}
  let allN = 0
  let allSum = 0
  for (const it of bench.items) {
    const r = p.search(it.query, Date.now())
    const hits = r.hits.map((h) => h.file)
    by[it.class] ||= { n: 0, sum: 0, top1: 0, cover: 0 }
    const b = by[it.class]
    b.n++
    allN++
    if (it.class === 'abstention') {
      const ok = hits.length === 0 ? 1 : 0
      b.sum += ok
      allSum += ok
    } else {
      const gold = new Set(it.gold_files)
      const top = hits.slice(0, 5)
      const found = top.filter((f) => gold.has(f)).length
      const anyOf = it.class === 'knowledge-update' || it.class === 'multi-hop'
      const rec = gold.size ? (anyOf ? (found > 0 ? 1 : 0) : found / gold.size) : 0
      b.sum += rec
      allSum += rec
      if (top[0] && gold.has(top[0])) b.top1++
      if (it.class === 'multi-hop' && gold.size > 1) {
        b.cover += top.slice(0, gold.size).filter((f) => gold.has(f)).length / gold.size
      }
    }
  }
  const fmt = Object.entries(by)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, b]) => {
      const acc = k === 'multi-hop' ? b.cover / b.n : b.top1 / b.n
      if (k === 'abstention') return `abstention=${((b.sum / b.n) * 100).toFixed(1)}`
      return `${k.slice(0, 8)}=${((b.sum / b.n) * 100).toFixed(1)}/${(acc * 100).toFixed(1)}`
    })
  const total = (allSum / allN) * 100
  console.log(`${label.padEnd(28)} 总=${total.toFixed(1)}  ${fmt.join(' ')}`)
  return total
}

console.log('\n（recall/acc：multi-hop 的 acc=Top-2 覆盖，其它=Top1；与 score-bench 同口径）\n')
run('全部开启（当前）', {})
run('关 Lane H（语义近似）', { enableSemanticLane: false })
run('关 Lane U（穷举）', { enableEnumerationLane: false })
run('关 Lane T（最新标签）', { enableTemporalLane: false })
run('关 Lane S（强实体）', { enableStrongEntityLane: false })
run('关 T 闸门豁免', { gateBypassTemporal: false })
run('关 U 闸门豁免', { gateBypassEnumeration: false })
run('关 实体闸门整个', { enableEntityGate: false })
run('关 MMR', { enableMmr: false })
run('关 去重', { enableDedup: false })
