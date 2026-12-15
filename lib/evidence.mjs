/**
 * evidence.mjs — 证据质量判定（从 retrieval.mjs 抽出的独立模块）
 *
 * ## 为什么单独成文件
 *
 * 2026-12-14 审查发现：原来的 `evidenceQuality` 是一个 **555 行**的函数，
 * 内部塞了 9 个互不相关的判据，且多个 if 块各自声明同名局部变量
 * （`runs` / `totalDocs` / `cap` ...）。
 *
 * 这直接导致在同一天内**三次改坏自己**：
 *   ① 清理调试代码时误删 `gated.push`（不在本文件，但同源）→ 基准 94.3% → 71%
 *   ② 指代通道里用了另一个块的 `totalDocs` → ReferenceError → 基准 54.4%
 *   ③ 同一处又用了另一个块的 `runs` → 同样的异常
 * 三次都是靠"基准掉了"才发现，不是靠读代码。
 *
 * ## 现在的结构
 *
 * ```
 * assessEvidence(haystackLower, terms, cfg)     ← 唯一的对外入口，只做编排
 *   ├─ computeMatchedTerms()        命中了哪些词、最长多长、几组证据、覆盖率
 *   ├─ judgeEntityGate()            查询本身有没有"指向性"（拒答题的核心判据）
 *       ├─ hasDateIntent()          日期意图 → 直接放行
 *       ├─ collectQueryTokens()     英文标识符 / 6 位代码 / 数字
 *       ├─ cjkVocabCoverage()       中文实词覆盖率
 *       ├─ hasLongCjkEntity()       ≥4 字且库里真实存在
 *       ├─ hasRareCjkEntity()       变更类查询 + df≤3 的短词
 *       ├─ hasDiscriminativeTerm()  idf 式判别力判据
 *       ├─ hasQuotedEntity()        引号里的短语
 *       ├─ hasVocabTerm()           命中库词汇表
 *       └─ hasDeicticTerm()         指代类口语（「上次那个阈值」）
 *   ├─ detectSelfQuote()            自指陷阱（查询被正文整句引用）
 *   ├─ computeEvidenceStrength()    strong / rareMatched / proximate / enough
 *   ├─ requireStrongTokenCoverage() 查询点名实体时，文档必须覆盖
 *   └─ 汇总 pass
 * ```
 *
 * **每个判据都是独立纯函数**：只接收自己需要的参数，不依赖外部块的局部变量。
 * 这正是消除前三次事故根因的方式。
 *
 * ## 语义等价性
 *
 * 行为必须与原实现**逐位等价**（基准 193 题 94.3% 必须完全复现）。
 * 任何一处不等价都视为重构失败，见 `bench/refactor-equiv-check.mjs`。
 */

// ---------------------------------------------------------------- 小工具

/** 查询原文（统一取值，消除 "'cfg.__queryRaw' 与未声明的 queryRaw 混用" 问题）。 */
export function queryOf(cfg) {
  return String((cfg && cfg.__queryRaw) || "").trim();
}

/** 库规模（多处判据需要，统一取值 + 统一默认值）。 */
export function docCountOf(cfg) {
  return (cfg && cfg.__docCount) || 0;
}

/** df 查询器（cfg 未注入时返回 0，而非抛错）。 */
export function dfLookup(cfg) {
  return (t) => (typeof cfg.__dfOf === "function" ? cfg.__dfOf(t) : 0);
}

/**
 * 证据按「查询位置」分组：同一段连续文字切出来的词只算一条。
 * （原 `countEvidenceGroups`，逻辑未变，仅移到这里供本模块使用。）
 */
export function countEvidenceGroups(queryText, matched) {
  if (!matched.length) return 0;
  const q = String(queryText || "")
    .toLowerCase()
    .replace(/\s+/g, "");
  const spans = new Array(matched.length);
  for (let i = 0; i < matched.length; i++) {
    const at = q.indexOf(matched[i]);
    spans[i] = at < 0 ? null : { s: at, e: at + matched[i].length };
  }
  const parent = spans.map((_, i) => i);
  const find = (x) => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (let a = 0; a < spans.length; a++) {
    if (!spans[a]) continue;
    for (let b = a + 1; b < spans.length; b++) {
      if (!spans[b]) continue;
      if (spans[a].s < spans[b].e && spans[b].s < spans[a].e) {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent[rb] = ra;
      }
    }
  }
  const roots = new Set();
  for (let i = 0; i < spans.length; i++) roots.add(find(i));
  return roots.size;
}

/** 疑问词表（原 QUESTION_WORDS，逐字保留）。 */
const QUESTION_WORDS = new Set([
  "怎么",
  "什么",
  "如何",
  "为何",
  "哪里",
  "哪儿",
  "哪些",
  "哪个",
  "多少",
  "是否",
  "能否",
  "可否",
  "为啥",
  "为什么",
  "怎么样",
  "怎样",
  "什么样",
]);

// ---------------------------------------------------------------- 1. 命中统计

/**
 * 命中了哪些词、互不包含的独立证据有多长、几组、覆盖率。
 *
 * @returns {{matched:string[], independent:string[], longest:number, ascii:number,
 *            groups:number, coverage:number, coverageOk:boolean, totalGroups:number}}
 */
export function computeMatchedTerms(haystackLower, terms, cfg) {
  const q = queryOf(cfg);
  const matched = terms.filter((t) => haystackLower.includes(t));

  // 去掉被更长命中词包含的短词（「记忆库」命中时「记忆」「忆库」不算独立证据）。
  // 短查询（≤6 字）还要去掉「只匹配到查询词一部分」的短词 ——
  // 查询「记忆插件 部署」时，文档里只有「记忆」和「部署」，不能算两组证据。
  // 长查询保持旧口径：切片本来就会跨词，收紧会误伤正常命中。
  const shortQuery = q.replace(/\s+/g, "").length <= 6;
  const independent = matched.filter((t) => {
    if (matched.some((o) => o !== t && o.includes(t))) return false;
    if (!shortQuery) return true;
    const coveredByQuery = terms.some((u) => u !== t && u.includes(t));
    return !coveredByQuery;
  });

  let longest = 0;
  for (const t of independent) longest = Math.max(longest, t.length);
  const ascii = independent.filter((t) => /^[a-z0-9]/.test(t)).length;
  const groups = countEvidenceGroups(q, independent);

  // 查询覆盖率：命中必须覆盖查询里的大部分内容词组。
  // 「请讲讲赑屃的历史典故与化学成分」这种查询，通用词「历史」「成分」会在几十篇里
  // 各命中一组，旧闸门只看「有没有两组」就会整库误报（实测 30–34 篇）。
  const qNorm = q.toLowerCase().replace(/\s+/g, "");
  const queryTerms = terms.filter((t) => qNorm.includes(t));
  const totalGroups = countEvidenceGroups(q, queryTerms);
  const coverage = totalGroups > 0 ? Math.min(1, groups / totalGroups) : 1;
  const coverageOk =
    totalGroups < 3 || coverage >= (cfg.minQueryCoverage == null ? 0.6 : cfg.minQueryCoverage);

  return { matched, independent, longest, ascii, groups, coverage, coverageOk, totalGroups };
}

// ---------------------------------------------------------------- 2. 实体闸门（各判据）

/**
 * 日期意图：查询的指向性来自日期本身，直接放行。
 *
 * 「12月1日 异动多少」的日期会被归一化成 ISO 与正文匹配，
 * 原始形态当然不在 corpus 里 —— 不豁免的话 v3.11 的日期归一化能力会整个失效。
 * 注意 qRaw 可能已被 normalizeChineseDates 改写，所以要同时认中文形态与 `MM-DD`。
 */
export function hasDateIntent(qRaw) {
  // 2026-12-14 契约测试暴露的漏洞：**相对日期词不能无条件放行**。
  //
  // 原实现把「今天/昨天/本周」等词直接当日期意图 ⇒ 闸门无条件放行。
  // 于是「今天有什么新闻」「今天感觉怎么样」这类**纯寒暄**也过了闸门，
  // 靠「今天」在几十篇日报里命中，误报 3 篇 / 1 篇（实测）。
  //
  // 区分两类：
  //   · **具体日期**（12月1日 / 2026-11-02）—— 日期本身就是可检索的锚点，
  //     会被归一化成 ISO 与正文匹配 ⇒ 直接放行
  //   · **相对日期**（今天/昨天/上周）—— 本身不是锚点，必须**另有实质内容**才算意图。
  //     判据：去掉相对日期词后，查询里还得剩下 ≥2 个汉字或 ≥3 字符标识符。
  const RELATIVE = /昨天|今天|前天|本周|上周|本月|上月/g;
  const ABSOLUTE =
    /(?:\d{1,2}月\d{1,2}日|\d{4}[-/年]\d{1,2}[-/月]|\d{4}-\d{2}-\d{2}|\b\d{1,2}-\d{1,2}\b)/;
  if (ABSOLUTE.test(qRaw)) return true;
  if (!RELATIVE.test(qRaw)) return false;
  // 有相对日期词：要求剥离后仍有实质内容
  // ⚠ 剥离时要把**疑问/语气/寒暄词**一并去掉，否则「今天有什么新闻」的
  // 「有什么新闻」会凑够 3 个汉字被当成实质内容（实测仍误报 3 篇）。
  // 真正有意义的相对日期查询长这样：「昨天的报告」「今天的成交额」——
  // 剥掉日期与疑问词后还剩下一个**具体名词**。
  const FILLER =
    /怎么|怎样|如何|什么|哪些|哪个|多少|是否|可以|应该|一下|一个|那个|这个|有么|有什么|感觉|觉得|天气|心情|味道|样子|情况|新闻|消息|吃的|喝的/g;
  const rest = qRaw.replace(RELATIVE, " ").replace(FILLER, " ");
  const cjkRest = (rest.match(/[\u4e00-\u9fff]/g) || []).length;
  const asciiRest = (rest.match(/[A-Za-z0-9]/g) || []).length;
  return cjkRest >= 2 || asciiRest >= 3;
}

/**
 * 查询里的「可验证 token」：英文标识符 + 6 位代码 + 4 位以上数字。
 *
 * ⚠ 关键：数字/英文词**本身**不算指向性——拒答题恰恰常含数字与英文
 * （「2029 年」「D-Wave」「A 股」「2026 年诺贝尔奖」）。
 * 判据必须是「这个 token 在本库出现过」。
 */
export function collectQueryTokens(qRaw, cfg) {
  const corpus = cfg.__corpus || null;
  const inCorpus = (tok) => (corpus ? corpus.has(String(tok).toLowerCase()) : true);
  const idTokens = (qRaw.match(/[A-Za-z][A-Za-z0-9_.\-]{2,}/g) || []).filter(inCorpus);
  const numTokens = (qRaw.match(/\d{4,}/g) || []).filter(inCorpus);
  return { idTokens, numTokens };
}

/**
 * 中文实词覆盖率：把查询按「疑问/语气词」切开后取 3 字切片，
 * 统计多少能落进库词汇表。
 *
 * ⚠ 必须先剥离疑问词再切：「宽基 ETF 尾盘怎么处理」若整段切，
 * 会得到「尾盘怎」「怎么处」——实词与疑问词黏在一起，永远匹配不到 vocab，
 * coverage=0 ⇒ 整个查询被拒。而这类问句恰恰是最常见的真实用法。
 */
export function cjkVocabCoverage(qRaw, cfg) {
  const QPART =
    /(?:怎么|如何|什么|哪些|哪个|为什么|是否|多少|怎样|能不能|可不可以|有没有|要不要|该不该|是不是|对不对|怎么办|的话|那个|这个|一下|请问|帮我|我想|我记得|记不记得|上次|之前|后来|现在|到底|究竟)/g;
  const runs = qRaw.replace(QPART, " ").match(/[\u4e00-\u9fff]{3,}/g) || [];
  const v = cfg.__vocab;
  let probes = 0;
  let hit = 0;
  if (v && v.size && runs.length) {
    for (const run of runs) {
      for (let i = 0; i + 3 <= run.length; i += 2) {
        probes++;
        if (v.has(run.slice(i, i + 3))) hit++;
      }
    }
  }
  return { coverage: probes > 0 ? hit / probes : 1, probes };
}

/**
 * 长中文实词（≥4 字）且库里真实存在 —— 本身就是指向性。
 *
 * 反例根因：「关键观察点」这种 5 字词是明确实体，但 df 只有 2，
 * 进不了 vocab（要求 df≥3），于是 KU 查询被判 no-pointer 而全部 0 命中。
 */
export function hasLongCjkEntity(qRaw, df) {
  const runs = qRaw.match(/[\u4e00-\u9fff]{4,}/g) || [];
  for (const run of runs) {
    for (let n = Math.min(8, run.length); n >= 4; n--) {
      for (let i = 0; i + n <= run.length; i++) {
        if (df(run.slice(i, i + n)) > 0) return true;
      }
    }
  }
  return false;
}

/**
 * 变更类查询 + 低 df 短词（2–4 字，df ≤ rareEntityMaxDf）。
 *
 * KU 的 key 常是 2–3 字实词（「待验收」「反面」「待定」），只出现在 2 篇里，
 * df 极低、指向性极强，却因为不到 4 字被长实体判据漏掉。
 *
 * ⚠ 只在「变更/更新类」查询启用。无条件启用会把拒答题重新放行
 * （实测拒答正确率 100% → 0%，因为拒答题里也有「祖母生日」这类 2 字低 df 片段）。
 */
export function hasRareCjkEntity(qRaw, cfg, df, changeIntent) {
  if (!changeIntent) return false;
  const rareMax = cfg.rareEntityMaxDf ?? 3;
  const runs = qRaw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of runs) {
    for (let n = Math.min(4, run.length); n >= 2; n--) {
      for (let i = 0; i + n <= run.length; i++) {
        const d = df(run.slice(i, i + n));
        if (d > 0 && d <= rareMax) return true;
      }
    }
  }
  return false;
}

/** 变更意图（「X 从 A 变成多少」）。 */
export function hasChangeIntentOf(qRaw) {
  return /变成|改为|改成|更新为|最新|从.*(?:到|变成)|哪一个更|哪个新/.test(qRaw);
}

/**
 * 判别性实词（idf 式）：查询主体在库里出现、且不过度通用。
 *
 * 三轮实测教训：
 *   ① df ≤ 30% 库（24 篇）太松：口语 1/5→4/5，但拒答 100%→35%。
 *   ② 收紧到 df ≤ 5：拒答仍 35%——「祖母的生日」里 `的生日` 这种零散切片 df 低。
 *   ③ 再加「片段须占查询中文 50%」：拒答回 100%，但「校验 纪律」这类正常两词
 *      查询仍 0 命中——因为「校验」df=15、「纪律」df=16，都超过 capDf=5。
 *
 * 结论：**绝对 df 阈值是错的方向**，该看的是"比背景词有多少区分力"。
 * 判据：片段 df>0（库里真的存在）且 ≤ max(5, 总篇数×0.35)，
 *      且片段长度 ≥ 查询中文总长 × 0.5（是"查询主体"而非边角切片）。
 */
export function hasDiscriminativeTerm(qRaw, cfg, df) {
  const totalDocs = docCountOf(cfg) || 80;
  const capDf = Math.max(
    cfg.discriminativeMaxDf ?? 5,
    Math.floor(totalDocs * (cfg.discriminativeMaxDfRatio ?? 0.35)),
  );
  // ⚠ 必须从 **2 字**起：中文最常用的实词就是 2 字（校验/纪律/插件/基线/阈值/条目）。
  // 原来用 {3,} 会把它们全部漏掉 ⇒「校验 纪律」的 runs 为空 ⇒ no-pointer ⇒ 0 命中，
  // 而单查「校验」能命中 11 篇。这是真实使用里最容易踩的坑。
  const runs = qRaw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  const totalCjk = runs.reduce((a, r) => a + r.length, 0);
  // 分母用原文长度：曾试过剥离指代词缩小分母，把 KU 从 66.7% 打到 6.7%（真 key 多为 2 字，
  // 永远够不到被改小的 needLen），已回滚。指代类另走独立通道。
  const needLen = Math.max(2, Math.ceil(totalCjk * (cfg.discriminativeMinCoverage ?? 0.5)));
  for (const run of runs) {
    for (let n = Math.min(12, run.length); n >= 2; n--) {
      if (n < needLen) break; // 太短的切片不算"查询主体"
      for (let i = 0; i + n <= run.length; i++) {
        const d = df(run.slice(i, i + n));
        if (d > 0 && d <= capDf) return true;
      }
    }
  }
  return false;
}

/** 引号内的短语在库中出现过 ⇒ 强指向性（KU 的实体名常写在引号里）。 */
export function hasQuotedEntity(qRaw, cfg) {
  const quotedTerms = qRaw.match(/[「『"“]([^」』"”]{2,40})[」』"”]/g) || [];
  if (!quotedTerms.length || !(cfg.__corpus || cfg.__vocab)) return false;
  for (const qt of quotedTerms) {
    const inner = qt.slice(1, -1).trim();
    if (!inner) continue;
    if (cfg.__corpus && cfg.__corpus.has(inner.toLowerCase())) return true;
    if (cfg.__vocab && cfg.__vocab.has(inner)) return true;
    // 不做全 corpus 遍历：上百万 token 的线性扫描既慢又容易误判
    // （实测加上它 single-hop 从 71% 掉到 11%）。
  }
  return false;
}

/** 查询 3–6 字切片落进库词汇表（同样先剥疑问词）。 */
export function hasVocabTerm(qRaw, cfg) {
  const vocab = cfg.__vocab;
  if (!vocab || !vocab.size) return false;
  const QPART2 =
    /(?:怎么|如何|什么|哪些|哪个|为什么|是否|多少|怎样|能不能|可不可以|有没有|要不要|该不该|是不是|对不对|怎么办|的话|那个|这个|一下|请问|帮我|我想|我记得|记不记得|上次|之前|后来|现在|到底|究竟|是啥|的吗|了呢)/g;
  const cjkRuns = qRaw.replace(QPART2, " ").match(/[\u4e00-\u9fff]{3,}/g) || [];
  for (const run of cjkRuns) {
    for (let n = Math.min(6, run.length); n >= 3; n--) {
      for (let i = 0; i + n <= run.length; i++) {
        if (vocab.has(run.slice(i, i + n))) return true;
      }
    }
  }
  return false;
}

/**
 * 指代类口语查询：「上次那个阈值怎么设的」。
 *
 * 它们是**一整段连续中文**，切出的片段 df=0，任何"片段在库里存在"的判据都会否决。
 * 曾试过两条错路（都回滚）：
 *   ① 用剥离指代词后的结果当候选 → 「阈值设」这种假词（df=0）
 *   ② 2 字稀有词整体放行 → 基准 88% → 68.5%（KU 66.7% → 6.7%）
 *
 * 判据：含**回指词**且能在原串里找到「2–4 字、库里真实存在、df ≤ 40%」的窗口。
 * ⚠ 回指词表**不能收**「多少/什么/哪些」——那是疑问词不是回指。
 * 实测把「多少」算进来后，拒答题「火星基地…是多少」误命中，
 * abstention 100% → 80%。
 */
export function hasDeicticTerm(qRaw, cfg, df) {
  const hasDeictic = /上次|这次|那次|之前说的|刚才|那个|这个|那件事|那样|怎么设|怎么办/.test(qRaw);
  if (!hasDeictic) return false;
  const cap = Math.floor((docCountOf(cfg) || 80) * (cfg.deicticTermMaxDfRatio ?? 0.4));
  const runs = qRaw.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of runs) {
    for (let n = 4; n >= 2; n--) {
      for (let i = 0; i + n <= run.length; i++) {
        const d = df(run.slice(i, i + n));
        if (d >= 1 && d <= Math.max(2, cap)) return true;
      }
    }
  }
  return false;
}

/**
 * 实体闸门总判定：查询有没有「指向性」。
 *
 * @returns {{ok:boolean, reason?:string}}
 */
export function judgeEntityGate(qRaw, cfg) {
  return judgeEntityGateCached(qRaw, cfg);
}

/**
 * 实体闸门的结果**只取决于查询与语料**，与候选文档无关。
 *
 * ⚠ 但 `assessEvidence` 是按**候选文档**逐篇调用的，所以原实现把同一个闸门
 * 对每条候选重算了一遍。而闸门内部要对查询里的每个 n-gram 问 df
 * （`hasLongCjkEntity` 8×n 个、`hasRareCjkEntity` 4×n 个、`hasDiscriminativeTerm`
 * 12×n 个），每次 df 又是一次 O(篇数×4) 的扫描。
 * 实测：80 条候选 × 60 字查询 ⇒ 上万次 df 调用，全是同一批词的重复。
 *
 * 这里按 **cfg 对象身份**做缓存（WeakMap）。安全性来自调用约定：
 * `retrieval.mjs` 的 `search()` 每次查询都新建一个 cfgWithQuery 对象并挂
 * `__queryRaw`，所以「同一个 cfg 对象」⇔「同一次查询的同一个查询串」。
 * 用 WeakMap 而不是普通 Map：cfg 随查询结束即不可达，缓存自动回收，
 * 不会让长跑的 Host 进程内存随查询数线性增长。
 *
 * 语义等价：纯函数 + 确定性输入 ⇒ 缓存与重算逐位相同。
 */
const GATE_CACHE = new WeakMap();

function judgeEntityGateCached(qRaw, cfg) {
  if (!cfg || typeof cfg !== "object") return judgeEntityGateUncached(qRaw, cfg);
  const hit = GATE_CACHE.get(cfg);
  if (hit !== undefined) return hit;
  const res = judgeEntityGateUncached(qRaw, cfg);
  GATE_CACHE.set(cfg, res);
  return res;
}

function judgeEntityGateUncached(qRaw, cfg) {
  // 语料指纹缺失时**不启用**闸门：调用方若没注入 __vocab/__corpus
  // （单元测试的假 ctx、或只传 docs 的精简调用），任何查询都会被判 no-pointer
  // ⇒ L1 注入直接变空。宁可退回旧行为，也不要让"配置缺失"变成"检索永久失效"。
  const gateReady = cfg.__corpus instanceof Set && cfg.__corpus.size > 0;
  if (cfg.enableEntityGate === false || !gateReady || qRaw.length < 4) return { ok: true };

  // 日期意图直接放行（否则日期归一化能力整个失效）
  if (hasDateIntent(qRaw)) return { ok: true };

  const df = dfLookup(cfg);
  const { idTokens, numTokens } = collectQueryTokens(qRaw, cfg);
  const cjk = cjkVocabCoverage(qRaw, cfg);
  const hasIdentifier = idTokens.length > 0;
  const hasNumber = numTokens.length > 0;
  const cjkOk = cjk.probes === 0 || cjk.coverage >= (cfg.minEntityCjkCoverage ?? 0.12);

  const changeIntent = hasChangeIntentOf(qRaw);

  const ok =
    hasQuotedEntity(qRaw, cfg) ||
    (changeIntent && hasNumber) ||
    hasLongCjkEntity(qRaw, df) ||
    hasRareCjkEntity(qRaw, cfg, df, changeIntent) ||
    hasDiscriminativeTerm(qRaw, cfg, df) ||
    hasDeicticTerm(qRaw, cfg, df) ||
    ((hasIdentifier || hasNumber || hasVocabTerm(qRaw, cfg)) && cjkOk);

  return ok ? { ok: true } : { ok: false, reason: "no-pointer" };
}

// ---------------------------------------------------------------- 3. 自指陷阱

/**
 * 查询是否被正文整句引用（自指陷阱）。
 *
 * 一篇讲检索算法的记忆，正文里会引用「今天天气怎么样」作为**反例**，
 * 于是这条查询真的命中了它——字面正确、语义无关。
 *
 * ⚠ 但**只对疑问句生效**：「验收标准」这种名词短语如果整句出现在正文里，
 * 那恰恰说明这篇就是讲验收标准的。旧实现一律降级，把字面最相关的两篇整个排除。
 */
export function detectSelfQuote(haystackLower, cfg) {
  const raw = queryOf(cfg);
  const smooth = raw
    .toLowerCase()
    .replace(/[\s`*_#>|]+/g, "")
    .replace(/[，。；：、？！,.;:?!]+/g, "");
  if (!smooth || smooth.length < 3) return false;
  const haySmooth = String(haystackLower || "")
    .replace(/[\s`*_#>|]+/g, "")
    .replace(/[，。；：、？！,.;:?!]+/g, "");
  const isQuote = haySmooth.includes(smooth);
  if (!isQuote) return false;
  // 只有疑问句才适用引用降级
  const tokens = raw.toLowerCase().split(/\s+/);
  return tokens.some((t) => QUESTION_WORDS.has(t) || [...QUESTION_WORDS].some((w) => t.includes(w)));
}

// ---------------------------------------------------------------- 4. 证据强度

/**
 * 证据强度：strong / 稀有词 / 邻近 / 单判别词就够。
 *
 * @returns {{strong:boolean, rareMatched:string[], proximate:boolean,
 *            enough:boolean, singleDiscriminative:boolean}}
 */
export function computeEvidenceStrength(haystackLower, terms, cfg, m, quoted) {
  const df = dfLookup(cfg);
  const strong = !quoted && (m.longest >= (cfg.minStrongTermLength || 4) || m.ascii > 0);

  // 证据条数 = 查询位置分组数，不用「命中词个数」——
  // 否则「秋天 / 天的 / 的诗」这种同一段文字切出的三个词会被算成三条证据。
  const dfMax = cfg.maxGenericDf == null ? 4 : cfg.maxGenericDf;
  const rareMatched = m.independent.filter((t) => df(t) <= dfMax);

  // 邻近证据：两个通用词如果**挨在一起**（同一句话里），仍然构成强相关。
  // 「盘点 47 个数据集」里的「数据集」+「盘点」相距 6 个字符，是同一件事；
  // 而无关文档里的「历史」和「成分」通常隔了半篇。
  let proximate = false;
  if (!strong && rareMatched.length === 0 && m.independent.length >= 2) {
    const positions = [];
    for (const t of m.independent) {
      const p = haystackLower.indexOf(t);
      if (p >= 0) positions.push(p);
    }
    positions.sort((a, b) => a - b);
    const window = cfg.proximityWindow == null ? 40 : cfg.proximityWindow;
    for (let i = 1; i < positions.length; i++) {
      if (positions[i] - positions[i - 1] <= window) {
        proximate = true;
        break;
      }
    }
  }

  const enough =
    (m.groups >= (cfg.minContentTerms || 2) && (rareMatched.length > 0 || proximate)) ||
    // 单个**稀有**词也算证据：「阈值」这种 2 字关键词在量化库里 df 很低，
    // 查它却返回 0 篇是明显召回漏洞。两个限定：
    // ① 必须是查询里的「完整词」（「天的」这种内部切片不算）；
    // ② 查询本身只能有 1 组内容词（「记忆插件 部署」匹配到「部署」时不能蒙混）。
    (countEvidenceGroups(queryOf(cfg), terms) === 1 &&
      rareMatched.some((t) => !terms.some((u) => u !== t && u.includes(t))));

  // 单个判别性实词就够（多词查询的关键可用性修复）。
  // 「校验 纪律」曾因 groups=1 < minContentTerms=2 而整查询 0 命中，
  // 但单查「校验」能命中 14 篇——多打一个词反而全灭，与用户直觉相反。
  const singleDiscriminative =
    m.independent.length > 0 &&
    m.independent.some((t) => isSingleTermSufficient(t, cfg));

  return { strong, rareMatched, proximate, enough, singleDiscriminative };
}

/**
 * 单个词能否独立支撑证据。
 *
 * 两条必须同时满足（否则会击穿「噪声文档不进结果」的老契约，
 * 实测 test-v35 里只含「今天的/写一条」的文档被放行）：
 *   ① df 占库比例 ≤ singleTermDfRatio（随库规模放宽，封顶 0.6）
 *   ② 词长 ≥2 且不是停用词/虚词
 */
function isSingleTermSufficient(t, cfg) {
  const docCount = docCountOf(cfg);
  // 小库整体禁用：2 篇库时 ratioCap = floor(2×0.35)=0，若再 max(1,0) 就变成
  // "df ≤1 放行"，而小库里每个词 df 都是 1 ⇒ 噪声文档全放行。
  if (docCount < 20) return false;
  const df = dfLookup(cfg);
  const d = df(t);
  // 比例上限随库规模放宽：「阈值」在量化库 df=35/82（43%），超过 35% 就被判
  // "不够判别"——但它是这个库的核心主题词，出现得多恰恰说明库就是讲这个的。
  // 封顶 0.6：只有超过 60% 文档都有的词（「记录」「今天」）才算背景词。
  const baseRatio = cfg.singleTermDfRatio ?? 0.35;
  const grownRatio = Math.min(0.6, baseRatio + Math.max(0, (docCount - 30) / 200));
  const ratioCap = Math.floor(docCount * grownRatio);
  if (d <= 0 || d > ratioCap) return false;
  const s = String(t);
  if (s.length < 2) return false;
  const stops = cfg.stopwords || [];
  if (stops.some((w) => w && (s === w || s.includes(w)))) return false;
  if (/^(今天|明天|昨天|现在|可以|应该|一个|这个|那个|什么|怎么|如何|哪些|多少|一条|写一|一下)$/.test(s))
    return false;
  return true;
}

// ---------------------------------------------------------------- 5. 强实体覆盖

/**
 * 查询点名了明确实体时，文档必须覆盖它。
 *
 * 反例根因：查询「关于 SNAPSHOT_KEEP，记忆里有哪些不同的记录？」里真正的实体是
 * SNAPSHOT_KEEP；但 48 KB 的 `example-session-sediment.md` 根本不含它，
 * 只匹配到「记忆」「不同的」「记录」三个通用词，于是通过闸门并靠词频霸榜——
 * 45 道 multi-hop 题里全排第一。
 *
 * ⚠ 2026-12-14 第二个根因（**大小写**）：判据原来把查询 token 与 haystack 都
 * 降成小写再比，于是 `COM` 命中 `communication`、`Script` 命中 `description`、
 * `Line` 命中 `pipeline`、`SUM` 命中 `summary`。
 * 实测（82 篇库 / 45 道 multi-hop）：
 *   小写子串匹配 ⇒ 每个实体平均命中 **8.3** 篇（COM 37 篇、Script 43 篇、Line 40 篇）
 *   原样子串匹配 ⇒ 平均 **2.7** 篇，且 gold 覆盖仍是 45/45（召回一点没丢）
 * 也就是说：**降小写不是"宽松"，是纯噪声**——英文标识符的大小写本身就是词边界。
 *
 * 兜底：若这个 token 在全库**任何**文档里都没有原样出现（`__rawDfOf` = 0），
 * 说明库里的写法与查询大小写不一致，退回小写匹配（不能把"写法不同"当"没有"）。
 *
 * @returns {{ok:boolean, strongTokens:string[], covered:number}}
 */
export function checkStrongTokenCoverage(haystackLower, cfg, haystackRaw) {
  const qr = queryOf(cfg);
  const df = dfLookup(cfg);
  const rawDf = typeof (cfg && cfg.__rawDfOf) === "function" ? cfg.__rawDfOf : null;
  const raw = typeof haystackRaw === "string" && haystackRaw ? haystackRaw : null;
  const strongTokens = [];

  // ASCII 标识符：SNAPSHOT_KEEP / StrEnum / OSError
  for (const mm of qr.matchAll(/[A-Za-z][A-Za-z0-9_.\-]{4,}/g)) {
    const t = mm[0].toLowerCase();
    if (/(?:memory|record|about|which|what|there)/.test(t)) continue; // 英文问句套话
    strongTokens.push({ tok: mm[0], lower: t, caseSensitive: false });
  }
  // 6 位代码
  for (const mm of qr.matchAll(/\b\d{6}\b/g)) strongTokens.push({ tok: mm[0], lower: mm[0], caseSensitive: false });
  // ≥4 字中文实词（去掉通用问句片段），且 df 低（稀有）
  const generic = /^(关于|记忆|记录|不同|哪些|什么|怎么|如何|部分|内容|这个|那个)$/;
  for (const mm of qr.matchAll(/[\u4e00-\u9fff]{4,}/g)) {
    const t = mm[0];
    if (generic.test(t)) continue;
    const d = df(t);
    if (d > 0 && d <= (cfg.strongTokenMaxDf ?? 8)) strongTokens.push({ tok: t, lower: t, caseSensitive: false });
  }

  // ---- 判定每个 token 是否要大小写敏感 ----
  // 只有「带大写、且库里确实存在原样写法」的 token 才敏感。
  for (const s of strongTokens) {
    if (!/[A-Z]/.test(s.tok)) continue;
    if (!rawDf) continue; // 调用方没注入语料统计 ⇒ 保持旧行为（宽松）
    if (rawDf(s.tok) > 0) s.caseSensitive = true;
  }

  if (!strongTokens.length) return { ok: true, strongTokens: [], covered: 0 };
  const hay = String(haystackLower || "");
  const hayCase = raw || hay;
  let covered = 0;
  for (const s of strongTokens) {
    if (s.caseSensitive && hayCase.includes(s.tok)) covered++;
    else if (hay.includes(s.lower)) covered++;
  }
  const need = cfg.strongTokenCoverage ?? 0.5;
  return {
    ok: covered / strongTokens.length >= need,
    strongTokens: strongTokens.map((s) => (s.caseSensitive ? s.tok : s.lower)),
    covered,
  };
}

// ---------------------------------------------------------------- 6. 对外入口

/**
 * 证据质量总评估。**只做编排**，每个判据都在上面的独立函数里。
 *
 * @param {string} haystackLower 文档的可检索小写文本（meta + trigger + body）
 * @param {string[]} terms       查询的内容词
 * @param {object} cfg           检索配置（含 __queryRaw / __dfOf / __vocab / __corpus）
 * @param {string} [haystackRaw] 同一文本的**原始大小写**版本。
 *        只被 `checkStrongTokenCoverage` 用来做大小写敏感的实体匹配（见该函数注释）。
 *        不传则退回小写匹配（旧行为），所以现有调用点不会静默改变语义。
 * @returns {{matched:string[], longest:number, ascii:number, quoted:boolean,
 *            groups:number, coverage:number, pass:boolean, reason?:string}}
 */
export function assessEvidence(haystackLower, terms, cfg, haystackRaw) {
  const qRaw = queryOf(cfg);
  const m = computeMatchedTerms(haystackLower, terms, cfg);

  // ---- 1) 实体闸门：查询本身没有指向性 ⇒ 任何词面命中都不算证据
  const gate = judgeEntityGate(qRaw, cfg);
  if (!gate.ok) {
    return {
      matched: [],
      longest: 0,
      ascii: 0,
      quoted: false,
      groups: 0,
      coverage: 0,
      pass: false,
      reason: gate.reason,
    };
  }

  // ---- 2) 自指陷阱：查询被正文整句引用时，引用本身只算一条证据
  const quoted = detectSelfQuote(haystackLower, cfg);

  // ---- 3) 证据强度
  const s = computeEvidenceStrength(haystackLower, terms, cfg, m, quoted);

  // ---- 4) 强实体覆盖：点名了具体实体就必须覆盖
  const cov = checkStrongTokenCoverage(haystackLower, cfg, haystackRaw);
  if (!cov.ok) {
    return {
      matched: m.independent,
      longest: m.longest,
      ascii: m.ascii,
      quoted,
      groups: m.groups,
      coverage: m.coverage,
      pass: false,
      reason: "missing-strong-token",
      strongTokens: cov.strongTokens,
      strongCovered: cov.covered,
    };
  }

  // ---- 5) 汇总
  // 整句被正文引用时，引用本身只能算一条证据；引用之外还要有 ≥N 条独立证据。
  const extraGroups = m.groups - 1;
  const enoughDespiteQuote =
    quoted && extraGroups >= (cfg.quotedMinExtraTerms == null ? 2 : cfg.quotedMinExtraTerms);

  const baseOk = s.strong || s.enough || s.singleDiscriminative;
  return {
    matched: m.independent,
    longest: m.longest,
    ascii: m.ascii,
    quoted,
    groups: m.groups,
    coverage: m.coverage,
    pass: (baseOk ? (quoted ? enoughDespiteQuote : true) : enoughDespiteQuote) && m.coverageOk,
  };
}
