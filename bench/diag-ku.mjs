// diag-ku.mjs — 诊断 knowledge-update 类查询为什么召回低
//
// 2026-12-15 收尾：读库改走共享的 `hub-loader.mjs`（原来自己复制了一份 splitFrontmatter，
// 且没排除点文件 ⇒ 与 score-bench 口径不一致；bench 数字必须只有一套口径）。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadHub } from './hub-loader.mjs'
import { prepareRetrieval } from '../lib/retrieval.mjs'

const hub = process.argv[2] || fileURLToPath(new URL('../examples/demo-hub', import.meta.url))
const loaded = loadHub(hub)
const prepared = prepareRetrieval({ ...loaded, retrieval: {} })

const benchPath = new URL('./bench-longmemeval.json', import.meta.url)
const bench = JSON.parse(readFileSync(benchPath, 'utf8'))
const ku = bench.items.filter((i) => i.class === 'knowledge-update')

let ok = 0
let top1 = 0
const details = []
for (const it of ku) {
  const r = prepared.search(it.query, Date.now())
  const gold = new Set(it.gold_files)
  const found = r.hits.filter((h) => gold.has(h.file))
  if (found.length) ok++
  if (r.hits[0] && gold.has(r.hits[0].file)) top1++
  if (r.hits[0] && !gold.has(r.hits[0].file) && details.length < 8) {
    details.push({
      q: it.query,
      want: it.gold_files,
      got: r.hits.slice(0, 3).map((h) => `${h.file}(${h.score.toFixed(2)}) [${h.lanes.join('+')}]`),
      hits: r.hits.length,
      lanes: r.laneCounts,
    })
  }
}
console.log(`KU recall ${ok}/${ku.length} = ${((ok / ku.length) * 100).toFixed(1)}%  Top1 ${top1}/${ku.length} = ${((top1 / ku.length) * 100).toFixed(1)}%`)
for (const d of details) {
  console.log(`\nQ: ${d.q}`)
  console.log(`  want: ${d.want.join(',')}`)
  console.log(`  got(${d.hits}): ${d.got.join(', ')}`)
  console.log(`  lanes: ${JSON.stringify(d.lanes)}`)
}
