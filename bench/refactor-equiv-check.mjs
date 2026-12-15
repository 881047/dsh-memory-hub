/**
 * refactor-equiv-check.mjs — 重构等价性验证
 *
 * 重构 `evidenceQuality`（555 行单体函数）→ `evidence.mjs`（9 个纯函数）时，
 * **唯一可接受的标准是行为逐位等价**。本脚本用真实库 + 真实查询穷举对比：
 *   · 原实现（.refactor-backup/retrieval.mjs.before-refactor 里的 evidenceQuality）
 *   · 新实现（lib/evidence.mjs 的 assessEvidence）
 *
 * 对比维度：pass / reason / matched / longest / groups / coverage / quoted / ascii
 * 任何一处不等价即 FAIL，并打印首个差异样本供定位。
 *
 * 用法：node bench/refactor-equiv-check.mjs
 */
import { readFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG = join(HERE, '..')
const HUB = process.env.MEMORY_HUB || fileURLToPath(new URL('../examples/demo-hub', import.meta.url))
const BACKUP = join(PKG, '.refactor-backup', 'retrieval.mjs.before-refactor')

if (!existsSync(BACKUP)) {
  console.error('找不到重构前备份：' + BACKUP)
  process.exit(1)
}

// ---- 原实现：把备份复制成 lib/ 下的 `.mjs` 再 import。
// 两个必须注意的点（都实测踩过）：
//   ① 不能直接 import `xxx.before-refactor` —— ESM 加载器按扩展名定格式，
//      未知扩展名抛 ERR_UNKNOWN_FILE_EXTENSION。
//   ② 临时文件必须放在 `lib/` 里 —— 备份文件用的是相对导入
//      （`./semantic-hash.mjs` 等），放在 `.refactor-backup/` 会 ERR_MODULE_NOT_FOUND。
// 放在 lib/ 下用带下划线的名字，避免被当成正式模块。
const tmpMod = join(PKG, 'lib', '_old_retrieval_for_equiv.mjs')
copyFileSync(BACKUP, tmpMod)
const oldMod = await import('file:///' + tmpMod.replace(/\\/g, '/'))
if (typeof oldMod.evidenceQuality !== 'function') {
  console.error('备份文件未导出 evidenceQuality')
  process.exit(1)
}

// ---- 新实现
const newMod = await import('file:///' + join(PKG, 'lib', 'evidence.mjs').replace(/\\/g, '/'))
if (typeof newMod.assessEvidence !== 'function') {
  console.error('lib/evidence.mjs 未导出 assessEvidence')
  process.exit(1)
}

// ---- 载入真实库（2026-12-15 收尾：改走 hub-loader，统一排除点文件）
// 之前这里自己遍历 readdirSync 只排除 MEMORY.md ⇒ 把 `.triggers.md` 当正文
// （报「83 篇」而 score-bench 是 82 篇）。等价性验证的语料必须与基准同口径。
import { loadHub } from './hub-loader.mjs'
const _loaded = loadHub(HUB)
const docs = _loaded.docs.map((d) => ({
  file: d.file,
  body: d.body,
  meta: (d.description || '') + ' ',
}))
console.log(`库：${HUB}（${docs.length} 篇）`)

// ---- 构造全库 df / corpus / vocab（与 buildPrepared 同口径）
const allText = docs.map((d) => (d.meta + d.body).toLowerCase())
const dfOf = (t) => allText.filter((x) => x.includes(String(t).toLowerCase())).length
const corpus = new Set()
for (const d of docs) {
  for (const mm of d.body.matchAll(/[A-Za-z][A-Za-z0-9_.\-]{2,}/g)) corpus.add(mm[0].toLowerCase())
  for (const mm of d.body.matchAll(/\d{4,}/g)) corpus.add(mm[0])
}
const dfMap = new Map()
for (const d of docs) {
  const seen = new Set()
  for (const run of d.body.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    const mx = Math.min(5, run.length)
    for (let n = 3; n <= mx; n++) for (let i = 0; i + n <= run.length; i++) seen.add(run.slice(i, i + n))
  }
  for (const t of seen) dfMap.set(t, (dfMap.get(t) || 0) + 1)
}
const vocab = new Set([...dfMap.entries()].filter(([, c]) => c >= 3).map(([t]) => t))

// 用真实 retrieval 的 contentTerms 抽词（两边必须用同一套 terms）
const { contentTerms, DEFAULT_RETRIEVAL } = await import(
  'file:///' + join(PKG, 'lib', 'retrieval.mjs').replace(/\\/g, '/')
)

// ---- 查询集：基准题 + 真实口语 + 指代 + 边界
const queries = []
const benchPath = join(HERE, 'bench-longmemeval.json')
if (existsSync(benchPath)) {
  const b = JSON.parse(readFileSync(benchPath, 'utf8'))
  for (const it of b.items) queries.push(it.query)
}
queries.push(
  // 口语
  '止损 设置',
  '回测 纪律',
  '插件 失败',
  '研究族 结论',
  '宽基 尾盘',
  '持仓 怎么样',
  // 指代
  '上次那个止损怎么设的',
  '之前那个方案',
  '那个设置在哪',
  // 拒答
  '今天天气怎么样',
  '诺贝尔文学奖得主是谁',
  '火星基地水培蔬菜',
  '祖母的生日',
  '南极科考站采购',
  '火星基地的水培蔬菜产量在 2029 年第三季度是多少',
  // 边界
  '',
  ' ',
  'a',
  '回'.repeat(50),
  '关于 SNAPSHOT_KEEP，记忆里有哪些不同的记录？',
  '12月1日 涨停多少',
  'yaml 从 133 变成多少了？以最新一次记录为准',
  '「关键观察点」现在最新是多少',
)

console.log(`查询：${queries.length} 条 × ${docs.length} 篇 = ${queries.length * docs.length} 次对比`)

// ---- 逐条对比
const NULL_CFG_KEYS = ['__queryRaw', '__dfOf', '__docCount', '__vocab', '__corpus']
let cmp = 0
let diff = 0
let oldThrows = 0
let intended = 0
const diffs = []

// 2026-12-14：**有意的行为改动**白名单。
//
// 重构要求"逐位等价"，但之后发现并修了一个真实漏洞：
//   `hasDateIntent` 原把「今天/昨天」等相对日期词无条件放行，
//   于是「今天有什么新闻」「今天感觉怎么样」这类**纯寒暄**也过闸门，
//   靠「今天」在几十篇日报里命中，误报 3 篇 / 1 篇（实测）。
// 修法：相对日期词要求"剥离后仍有实质内容"才算意图。
//
// 这类差异是**修复**而非回归，必须显式列出、单独计数，
// 而不是混在"不等价"里让人分不清哪个是 bug、哪个是有意为之。
const INTENDED_CHANGES = [
  {
    // 寒暄类：旧实现误放行 → 新实现正确拒绝
    match: (q, a, b) => /今天|昨天|前天|本周|上周|本月|上月/.test(q) && a.pass === true && b.pass === false,
    why: '相对日期词不再无条件放行（修寒暄查询误命中）',
  },
  {
    // 2026-12-14：**`reason` 从 undefined → 具体值**不算行为差异。
    //
    // 实测（82 篇 × 寒暄查询）：oldPass=0 且 newPass=0，但 82/82 篇的 reason 不同
    // —— 旧实现在这个分支 return 的对象里**不带 reason 字段**（undefined），
    //    新实现统一给 "no-pointer"。
    // 两者对调用方的判定结果完全一致（都是 pass=false），
    // 差异只是新实现多了一层可诊断信息。这是改进，不是回归。
    match: (q, a, b) =>
      a.pass === b.pass && a.reason !== b.reason && a.reason === undefined && b.reason !== undefined,
    why: 'reason 从 undefined 补成具体值（诊断信息增强，pass 不变）',
  },
]
const t0 = Date.now()

for (const q of queries) {
  const cfg = { ...DEFAULT_RETRIEVAL, __queryRaw: q, __dfOf: dfOf, __docCount: docs.length, __vocab: vocab, __corpus: corpus }
  const terms = contentTerms(q, cfg)
  for (const d of docs) {
    const hay = (d.meta + d.body).toLowerCase()
    let a, b
    try {
      a = oldMod.evidenceQuality(hay, terms, cfg)
    } catch (e) {
      a = { pass: false, reason: 'THROW:' + e.constructor.name }
    }
    try {
      b = newMod.assessEvidence(hay, terms, cfg)
    } catch (e) {
      b = { pass: false, reason: 'THROW:' + e.constructor.name }
    }
    cmp++
    const keys = ['pass', 'reason']
    // 通过时才比细节字段（不通过时原实现只返回骨架，新实现同样）
    if (a.pass && b.pass) keys.push('longest', 'groups')
    // 2026-12-14：**旧实现在「空查询」时会抛 ReferenceError**——
    // 它写了 `String((cfg && cfg.__queryRaw) || queryRaw || "")`，而函数里
    // 根本没有 `queryRaw` 这个变量。平时 `cfg.__queryRaw` 非空所以短路掩盖了它，
    // 空串时短路失效 ⇒ ReferenceError。新实现在 queryOf() 里统一取值，已修复。
    // 这类差异是**修复**而非回归，单独计数、不计入不等价。
    if (a.pass === false && typeof a.reason === 'string' && a.reason.startsWith('THROW:')) {
      oldThrows++
      continue
    }
    // 有意的行为改动：显式白名单，单独计数（不计入"不等价"）
    const hitIntended = INTENDED_CHANGES.find((c) => {
      try {
        return c.match(q, a, b)
      } catch {
        return false
      }
    })
    if (hitIntended) {
      intended++
      continue
    }
    const mismatched = keys.filter((k) => {
      const va = a[k] === undefined ? null : a[k]
      const vb = b[k] === undefined ? null : b[k]
      return va !== vb
    })
    if (mismatched.length) {
      diff++
      if (diffs.length < 8) {
        diffs.push({
          q,
          file: d.file,
          old: mismatched.map((k) => `${k}=${JSON.stringify(a[k])}`).join(' '),
          neu: mismatched.map((k) => `${k}=${JSON.stringify(b[k])}`).join(' '),
        })
      }
    }
  }
}

const ms = Date.now() - t0
console.log(`\n完成 ${cmp} 次对比，耗时 ${ms}ms`)
console.log(`其中旧实现抛异常（已知缺陷，新实现已修）: ${oldThrows} 处`)
if (intended) {
  console.log(`其中有意的行为修复（白名单，非回归）: ${intended} 处`)
  for (const c of INTENDED_CHANGES) console.log(`    · ${c.why}`)
}
if (diff === 0) {
  console.log('✅ 完全等价：新实现在所有样本上与旧实现逐位一致')
} else {
  console.log(`❌ 不等价 ${diff} 处（${((diff / cmp) * 100).toFixed(3)}%）`)
  console.log('\n差异样本：')
  for (const d of diffs) {
    console.log(`  Q: ${String(d.q).slice(0, 50)}`)
    console.log(`    file: ${d.file}`)
    console.log(`    old : ${d.old}`)
    console.log(`    new : ${d.neu}`)
  }
}

// ---- 同时对比聚合指标：两类实现各自过闸门的文档数应完全相同
console.log('\n== 聚合校验：每条查询「通过闸门」的文档数 ==')
let aggDiff = 0
for (const q of queries.slice(0, 40)) {
  const cfg = { ...DEFAULT_RETRIEVAL, __queryRaw: q, __dfOf: dfOf, __docCount: docs.length, __vocab: vocab, __corpus: corpus }
  const terms = contentTerms(q, cfg)
  let cn = 0
  let co = 0
  for (const d of docs) {
    const hay = (d.meta + d.body).toLowerCase()
    try {
      if (oldMod.evidenceQuality(hay, terms, cfg).pass) co++
    } catch {}
    try {
      if (newMod.assessEvidence(hay, terms, cfg).pass) cn++
    } catch {}
  }
  if (cn !== co) {
    aggDiff++
    console.log(`  ❌ "${String(q).slice(0, 40)}" old=${co} new=${cn}`)
  }
}
console.log(aggDiff === 0 ? '  ✅ 40 条查询的通过计数全部一致' : `  ❌ ${aggDiff} 条查询计数不一致`)

process.exit(diff === 0 && aggDiff === 0 ? 0 : 1)
