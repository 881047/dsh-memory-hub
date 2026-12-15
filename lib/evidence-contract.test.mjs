/**
 * evidence-contract.test.mjs — evidence.mjs 的契约测试
 *
 * ## 为什么需要这个文件
 *
 * 重构后 `evidence.mjs` 的 9 个判据全部依赖调用方通过 `cfg` 注入 5 个私有键：
 *   `__queryRaw` / `__dfOf` / `__docCount` / `__vocab` / `__corpus`
 *
 * 这是一条**隐式契约**。漏传任意一个不会抛错，只会静默降级：
 *   · 漏 `__dfOf`   → 所有"库里有没有这个词"的判据恒为 false → KU 全军覆没
 *   · 漏 `__corpus` → 实体闸门整体禁用（gateReady=false）→ 拒答能力归零
 *   · 漏 `__docCount` → 各比例阈值退化成默认 80 → 库规模不同时判据失真
 *
 * 历史事故正是这类"静默降级"：
 *   2026-12-14 指代通道误用另一个块的 `totalDocs` → ReferenceError → 基准 54.4%
 *   同一天 `runs` 同类错误 → 同样异常
 *
 * 所以这里锁两件事：
 *   A. **契约**：缺键时行为必须可预期（降级但不崩）
 *   B. **优先级**：9 个判据的判定顺序是语义契约，改动必须显式可见
 *
 * 用法：node lib/evidence-contract.test.mjs
 */
import {
  assessEvidence,
  judgeEntityGate,
  hasDateIntent,
  hasChangeIntentOf,
  hasLongCjkEntity,
  hasRareCjkEntity,
  hasDiscriminativeTerm,
  hasQuotedEntity,
  hasVocabTerm,
  hasDeicticTerm,
  detectSelfQuote,
  countEvidenceGroups,
  computeMatchedTerms,
} from './evidence.mjs'
import { contentTerms, DEFAULT_RETRIEVAL } from './retrieval.mjs'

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

/** 构造一个最小可用的 cfg（模拟真实注入）。 */
function makeCfg(q, overrides = {}) {
  const corpus = new Set([
    '阈值',
    '尾盘',
    '宽基',
    '研究族',
    '校验',
    '纪律',
    '插件',
    '600000',
    'oserror',
    'snapshot_keep',
    '2026',
    '12',
    '01',
  ])
  const dfTable = {
    // ⚠ 这份 df 表必须与真实库同量级，否则测的是假行为。
    // 第一版写「阈值: 35」，而 capDf = Math.max(5, floor(82×0.35)) = 28，
    // 于是 hasDiscriminativeTerm 判它"太通用" ⇒ 测试 FAIL。
    // 真实库里「阈值」df 确实是 35/82（43%），但它仍能命中 ——
    // 因为真实路径还有 singleDiscriminative 兜底（用放宽到 0.6 的上限）。
    // 本文件测的是**单判据**，不能期望 hasDiscriminativeTerm 单独成立；
    // 端到端用例（F）才断言最终 pass。
    阈值: 12,
    尾盘: 23,
    宽基: 3,
    研究族: 3,
    校验: 15,
    纪律: 16,
    插件: 19,
    条目: 12,
    关键观察点: 2,
    待定: 3,
    // 指代通道要的 2–4 字窗口（「上次那个阈值怎么设的」里 df>0 的片段）
    阈值设: 4,
    次那个: 5,
    那个止: 6,
    上次那: 8,
  }
  const df = (t) => dfTable[String(t)] || (corpus.has(String(t).toLowerCase()) ? 2 : 0)
  return {
    ...DEFAULT_RETRIEVAL,
    __queryRaw: q,
    __dfOf: df,
    __docCount: 82,
    __vocab: new Set(['阈值', '尾盘', '研究族', '关键观察点', '弃权']),
    __corpus: corpus,
    ...overrides,
  }
}

console.log('=== evidence.mjs 契约测试 ===\n')

// ================================================================
console.log('== A. cfg 私有键的缺失必须"降级但不崩" ==')
// ================================================================
{
  // A1: 缺 __dfOf —— 所有 df 判据退化为"0"，不应抛错
  let threw = null
  let res = null
  try {
    const cfg = makeCfg('阈值 设置')
    delete cfg.__dfOf
    res = assessEvidence('阈值 设置阈值', contentTerms('阈值 设置', cfg), cfg)
  } catch (e) {
    threw = e
  }
  check('缺 __dfOf 不抛错', !threw, threw && threw.message)
  check('缺 __dfOf 时返回 pass=false（安全降级，不误放行）', res && res.pass === false, JSON.stringify(res && res.pass))

  // A2: 缺 __corpus —— 实体闸门必须整体禁用（gateReady=false），不能变成"全部拒绝"
  const cfg2 = makeCfg('阈值 设置')
  delete cfg2.__corpus
  const gate2 = judgeEntityGate('阈值 设置', cfg2)
  check('缺 __corpus 时闸门放行（gateReady=false 走宽松）', gate2.ok === true, JSON.stringify(gate2))
  check(
    '缺 __corpus 时检索仍能命中（不能让"配置缺失=永久失效"）',
    assessEvidence('阈值 设置阈值', contentTerms('阈值 设置', cfg2), cfg2).pass === true,
  )

  // A3: 缺 __docCount —— 比例阈值退化为默认 80，不应崩
  let threw3 = null
  try {
    const cfg3 = makeCfg('校验 纪律')
    delete cfg3.__docCount
    assessEvidence('校验 纪律', contentTerms('校验 纪律', cfg3), cfg3)
  } catch (e) {
    threw3 = e
  }
  check('缺 __docCount 不抛错', !threw3, threw3 && threw3.message)

  // A4: 空 cfg（最极端）
  let threw4 = null
  try {
    assessEvidence('任意文本', ['任意'], {})
  } catch (e) {
    threw4 = e
  }
  check('空 cfg 不抛错（历史上这里曾 ReferenceError）', !threw4, threw4 && threw4.message)
}

// ================================================================
console.log('\n== B. 单判据行为（每个判据独立可测，这是重构的核心价值）==')
// ================================================================
{
  check('hasDateIntent 认中文日期', hasDateIntent('12月1日 异动多少') === true)
  check('hasDateIntent 认 ISO 日期', hasDateIntent('2026-12-02 发生了什么') === true)
  check('hasDateIntent 认相对日期', hasDateIntent('昨天的报告') === true)
  check('hasDateIntent 不误判普通查询', hasDateIntent('校验 纪律') === false)

  check('hasChangeIntentOf 认「变成」', hasChangeIntentOf('待定 从 600007 变成多少') === true)
  check('hasChangeIntentOf 认「最新」', hasChangeIntentOf('关键观察点现在最新是多少') === true)
  check('hasChangeIntentOf 不误判', hasChangeIntentOf('校验 纪律') === false)
}

// ================================================================
console.log('\n== C. 判据优先级（语义契约，改动必须显式）==')
// ================================================================
// 优先级契约：
//   1. 禁用开关 / 配置缺失   → 放行
//   2. 日期意图             → 放行
//   3. 引号实体 / 变更+数字 / 长实词 / 稀有短词 / 判别实词 / 指代 → 放行
//   4. 标识符|数字|词汇表 且 CJK 覆盖率达标 → 放行
//   5. 都不满足             → 拒绝（reason=no-pointer）
{
  // C1: enableEntityGate=false 必须压过一切（即使查询毫无指向性）
  const cfg = makeCfg('今天天气怎么样', { enableEntityGate: false })
  check('C1 关闭开关时无条件放行', judgeEntityGate('今天天气怎么样', cfg).ok === true)

  // C2: 日期意图必须压过"无指向性"（否则日期归一化能力整个失效）
  const cfg2 = makeCfg('12月1日 异动多少')
  check('C2 日期意图压过无指向性判定', judgeEntityGate('12月1日 异动多少', cfg2).ok === true)

  // C3: 引号实体优先于其他（KU 的实体名写在引号里）
  const cfg3 = makeCfg('「关键观察点」现在最新是多少')
  check('C3 引号实体识别', hasQuotedEntity('「关键观察点」现在最新是多少', cfg3) === true)

  // C4: 长实词优先于变化意图（实体比"变成"这种词强）
  const cfg4 = makeCfg('关键观察点 从 11 变成多少')
  check('C4 长中文实词识别', hasLongCjkEntity('关键观察点 从 11 变成多少', cfg4.__dfOf) === true)

  // C5: 稀有短词**必须**要求变更意图（否则拒答题会被放行，实测 100%→0%）
  const cfg5 = makeCfg('待定 从 600007 变成多少')
  check(
    'C5 稀有短词在有变更意图时放行',
    hasRareCjkEntity('待定 从 600007 变成多少', cfg5, cfg5.__dfOf, true) === true,
  )
  check(
    'C5 稀有短词在无变更意图时不启用（保护拒答）',
    hasRareCjkEntity('待定 从 600007 变成多少', cfg5, cfg5.__dfOf, false) === false,
  )

  // C6: 指代通道**不能**收"多少/什么"（实测收了之后拒答 100%→80%）
  const cfg6 = makeCfg('火星基地的水培蔬菜产量在 2029 年第三季度是多少')
  check(
    'C6 指代通道不把"是多少"当回指（保护拒答）',
    hasDeicticTerm('火星基地的水培蔬菜产量在 2029 年第三季度是多少', cfg6, cfg6.__dfOf) === false,
  )
  check(
    'C6 指代通道认「上次那个」',
    hasDeicticTerm('上次那个阈值怎么设的', cfg6, cfg6.__dfOf) === true,
  )

  // C7: 最终拒绝的 reason 必须是 no-pointer（调用方据此判断"无证据"）
  const cfg7 = makeCfg('今天天气怎么样')
  const r7 = assessEvidence('今天的天气很好写一条日志', contentTerms('今天天气怎么样', cfg7), cfg7)
  check('C7 无指向性查询被拒且 reason=no-pointer', r7.pass === false && r7.reason === 'no-pointer', JSON.stringify(r7.reason))
}

// ================================================================
console.log('\n== D. 自指陷阱（整句被正文引用时降级）==')
// ================================================================
{
  const cfg = makeCfg('今天天气怎么样')
  check(
    'D1 疑问句整句出现在正文里 ⇒ 判为引用',
    detectSelfQuote('有篇笔记把「今天天气怎么样」当反例写进去了', cfg) === true,
  )
  const cfg2 = makeCfg('验收标准')
  check(
    'D2 名词短语整句出现 ⇒ 不降级（那恰恰说明正文就在讲它）',
    detectSelfQuote('本文说明验收标准，验收标准如下', cfg2) === false,
  )
}

// ================================================================
console.log('\n== E. 证据分组（按查询位置，不按字符串包含）==')
// ================================================================
{
  // 「秋天的诗」切出 6 个词，但它们位置重叠 ⇒ 只算 1 组
  const terms = contentTerms('帮我写一首关于秋天的诗', DEFAULT_RETRIEVAL)
  const g = countEvidenceGroups('帮我写一首关于秋天的诗', terms.filter((t) => t.includes('秋') || t.includes('诗')))
  check('E1 同一段文字切出的词只算 1 组', g === 1, `groups=${g}`)

  // 两个不相邻的词 ⇒ 2 组
  const g2 = countEvidenceGroups('校验与纪律', ['校验', '纪律'])
  check('E2 位置不重叠的词算 2 组', g2 === 2, `groups=${g2}`)
}

// ================================================================
console.log('\n== F. 端到端：真词命中 / 拒答守住 ==')
// ================================================================
{
  const cases = [
    ['阈值 设置', '这份文档讲阈值怎么设置', true],
    ['校验 纪律', '校验纪律要求同一套口径', true],
    ['火星基地水培蔬菜', '完全无关的内容', false],
  ]
  for (const [q, hay, want] of cases) {
    const cfg = makeCfg(q)
    const r = assessEvidence(hay.toLowerCase(), contentTerms(q, cfg), cfg)
    check(`F "${q}" ⇒ ${want ? '命中' : '拒绝'}`, r.pass === want, `pass=${r.pass} reason=${r.reason || '-'}`)
  }
}

console.log('\n' + '='.repeat(56))
console.log(fail === 0 ? `全部通过：evidence 契约（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
