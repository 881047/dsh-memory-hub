/**
 * retrieval.mjs — 多路召回 + RRF 融合（纯函数，无 I/O，可单测）
 *
 * 依据：research/github-memory-systems.md §4 P1/P2/P7
 *   Lane A 触发表规则   —— CJK 2–4 字切片 + ASCII 词对「什么时候必须先读」打分
 *   Lane B 索引行 BM25F —— MEMORY.md 的 title(3.0) + summary(1.5)
 *   Lane C 正文 BM25    —— headings(2.0) + body(1.0)，单篇词命中封顶防长文霸榜
 *   Lane D 图邻接       —— top-3 种子沿 [[wiki-link]] 出/入边扩 1 跳，系数 0.5
 *   融合                —— score = Σ 1/(rank + k)，k = 1（Graphiti rank_const=1）
 *
 * 为什么不引入真 embedding：本机 79 篇 / 1.2 MB，BM25 全内存遍历是毫秒级；
 * 而 2.2 GB 模型在本机下载会触发配额限制（2026-12-14 实测），DeepSeek API 也无
 * /embeddings 端点。因此 **Lane H 用字符 n-gram 哈希向量**（semantic-hash.mjs）：
 * 零下载、确定性可复现，能在同义改写/字序变化上补 BM25 的盲区。
 * 接口与 hybrid-vectors.mjs 一致，将来模型可用时直接替换索引即可升级为稠密向量。
 */

import {
  buildSemanticIndex,
  semanticSearch,
} from "./semantic-hash.mjs";

// 2026-12-14 代码审查：去掉 3 个未被调用的导入
// （semanticNgrams / semanticHashEmbed / extractEntities）——它们只在
// 早期实验里用过，检索主路径走的是 buildSemanticIndex + semanticSearch
// 与 buildEntityIndex + docPageRank。死 import 会让人误判模块边界。
import { buildEntityIndex, docPageRank } from "./entity-graph.mjs";

import { extractFacts as extractTemporalFacts, extractLabels } from "./temporal-facts.mjs";

export const DEFAULT_RETRIEVAL = {
  rrfK: 1,
  bm25: { k1: 1.2, b: 0.75 },
  fieldWeights: { title: 3.0, description: 1.5, headings: 2.0, body: 1.0 },
  graphHopDecay: 0.5,
  graphSeeds: 3,
  /** 2026-12-14：语义近似 lane（字符 n-gram 哈希向量）的开关与权重。 */
  enableSemanticLane: true,
  semanticLaneWeight: 0.8,
  semanticMinScore: 0.1,
  /** v3：文件名精确命中的 RRF 加成（用户/模型点名文件时应当排第一）。 */
  exactIntentBoost: 2.0,
  /**
   * v3.11 短语/邻近加成：查询里的多个词在同一篇里靠得很近（或整句出现）时加分。
   * BM25 把词当独立信号，`declined id=41` 会被「只含 declined」的文档挤下去；
   * 这个加成让「词确实在一起」的文档排上来。
   */
  phraseBoost: 0.6,
  phraseWindow: 30,
  /** v3.11 整句连续出现时的独立 RRF 加成（Lane F）。 */
  exactPhraseBoost: 2.0,
  bodyTermCap: 20,
  topN: 3,
  /**
   * 查询词长度权重。**这是中文检索的关键修正**：
   * 2 字切片（「今天」「怎么」「么样」）在 37 篇库里 df 常常是 1–2，
   * 纯 BM25 的 idf 会把它当成极稀有信号 ⇒ 无关查询也能命中。
   * 但 2 字切片的中文歧义极高，不能当强证据。按长度降权后，
   * 「今天天气怎么样」这种查询不再误命中（实测从 9 条降到 0 条）。
   */
  termLengthWeight: { 2: 0.3, 3: 0.7, 4: 1.0, 5: 1.0, 6: 1.0 },
  /** 诚实闸门：A+B+C 融合分的绝对下限。低于此值判定「库里没有」。 */
  minScore: 0.12,
  /**
   * 中文虚词/疑问词停用表。这些词在 37 篇的小库里 df 常常是 0–2，
   * 纯 BM25 会把它们当成「极稀有强信号」——但它们零区分度。
   * 不剔除就会让「今天天气怎么样」命中 9 篇（实测）。
   */
  stopwords: [
    "怎么", "怎么样", "怎样", "如何", "什么", "为什", "为什么", "么样", "应该", "可以", "是否",
    "哪些", "哪个", "哪里", "多少", "这个", "那个", "这些", "那些", "一下", "一个", "还是",
    "以及", "并且", "但是", "因为", "所以", "如果", "然后", "现在", "目前", "之前", "之后",
    "今天", "昨天", "明天", "最近", "上次", "这次", "时候", "问题", "东西", "事情",
    // v3.8：「最新」只用于触发时间意图排序，本身不作为内容证据。
    "最新",
    // v3.5：实测负例补漏。「帮我写一首关于秋天的诗」里的「关于」「一首」「帮我」
    // 在库里 df 很高却零区分度，靠它们凑够两个「独立证据」就会整篇误报。
    "关于", "一首", "帮我", "请问", "一下",
    // v3.8：否定词本身不是证据。「不要用云盘同步」里的「不要」会让所有
    // 写着「不要另立容器表」的文档被命中，而它们和云盘毫无关系。
    "不要", "无需", "不许", "禁止",
    // 2026-12-14：**指代/疑问尾巴**不是内容。
    // 实测反例：「上次那个止损怎么设的」→ 0 命中，而「止损」单查 8 篇。
    // contentTerms 抽出的词是 ["止损","设的"] —— 「止损」是正确的，
    // 但「设的」被当第二个内容词，它既不在库里也不是主题，把查询稀释到证据不足。
    // 同类还有「在哪」「改成啥了」「后来怎么样」——这些是**问法**不是**内容**。
    // 剥掉它们后，真词（止损/设置/方案）就能独立支撑证据。
    "设的", "怎么设", "在哪", "在那里", "改成啥", "怎么样", "变成啥",
    "说的", "那个数", "刚才", "上次说", "后来", "然后呢", "接着",
    "是多少", "是什么", "有啥", "有什么", "怎么办", "咋办",
  ],
  /**
   * 证据质量闸门：一篇要算「命中」，必须至少匹配
   *   - 2 个互不包含的内容词，或
   *   - 1 个长度 ≥4 的内容词（4 字中文短语 / ASCII 标识符）
   * 只匹配到一个 2 字切片不算命中——那是巧合，不是相关。
   */
  minContentTerms: 2,
  minStrongTermLength: 4,
  /** v3.5：查询有 ≥3 组内容词时，命中至少覆盖多少比例（防通用词拼凑误报）。 */
  minQueryCoverage: 0.6,
  /** v3.6：短关键词查询的最大字符数；超过则按普通多词查询走证据闸门。 */
  keywordQueryMaxChars: 6,
  /**
   * v3.5：证据词的文档频率上限。两个「通用词」同时出现不构成相关：
   * 「请讲讲赑屃的历史典故与化学成分」靠「历史」+「成分」命中 30+ 篇，
   * 而这两个词在库里到处都是。要求至少一个命中词是稀有词（df ≤ 此值），
   * 或者命中一个 ≥4 字的强词。
   */
  maxGenericDf: 4,
  /**
   * 模板套话判定阈值：某 2 字切片覆盖 ≥50% 的触发行，就当作模板前缀剔除。
   * `memory-hub-sync.mjs` 给每行都写了「当任务命中该项目 / 仓库 / 路径时；典型场景：」，
   * 不剔除的话「任务/命中/场景」会命中全部 37 行（实测旧 router 的误报全源于此）。
   */
  boilerplateDf: 0.5,
  typeWeight: {
    discipline: 1.5,
    feedback: 1.3,
    user: 1.1,
    project: 1.0,
    reference: 0.9,
    profile: 0.8,
  },
  recencyMaxBoost: 0.15,
  recencyHalfLifeDays: { project: 90, reference: 180, feedback: 365, discipline: 365, user: 365, profile: 365 },
  noDecayTypes: ["feedback", "discipline"],

  // ================= v3.0：检索质量 =================
  /**
   * 显式别名扩展：记忆 frontmatter 里写 `aliases: [A股, example-project]`，
   * 查询命中别名时把**该篇文件名 stem** 注入查询，让 B/C/E 三路都能命中。
   * 只对显式别名做（自动猜测同义词会引入噪声）；中文名与英文缩写靠它桥接。
   */
  enableAliasExpansion: true,
  /** v3.12：自动抽取「代码 + 公司名」并做双向查询扩展。 */
  enableEntityAliases: true,
  /** 别名最短长度：ASCII ≥3，CJK ≥2（再短会误伤）。 */
  aliasMinLength: { ascii: 3, cjk: 2 },
  /**
   * 近似副本折叠：统一库从多个上游同步，同一天同一件事可能有两份
   * （`example-report-2026-01-01.md` 与 `dup-example-report-2026-01-01.md`
   * 的摘要逐字相同）。它们会占满 top-k，把真正不同的记忆挤出去。
   * 按「标题 + 摘要 + 小标题」的 token 签名做 Jaccard，≥阈值即视为副本：
   * 保留分高的一篇，其余折叠并标注，不删文件。
   */
  enableDedup: true,
  dedupSim: 0.82,
  /**
   * MMR 多样性重排：在去重后的候选里，按 λ·相关度 − (1−λ)·与已选集合的最大相似度
   * 迭代挑选，避免 top-k 全是同一主题的近邻。λ=1 退化为纯相关度排序。
   */
  enableMmr: true,
  mmrLambda: 0.8,
  mmrPool: 24,
  /** 被更新记忆取代的旧篇：降权系数（不是删除，仍可 recall）。 */
  supersededPenalty: 0.35,
  /** 周记（digest-*）是派生摘要：降权系数，避免二手事实压过原始日志。 */
  digestPenalty: 0.75,

  // ================= v3.5：鲁棒性 / 时效 / 一致性 =================
  /**
   * 模糊召回兜底：正常检索 0 命中时，用编辑距离把拼写错误的查询词对回库里的词。
   * 只在**没有精确命中**时启用，因此不会污染正常查询的准确率。
   */
  enableFuzzy: true,
  /** 允许的编辑次数（中文 4–6 字词 / ASCII ≥4 字词）。 */
  fuzzyMaxEdits: 1,
  /** 编辑距离 / 词长 的上限；0.34 表示 4 字词允许错 1 个字。 */
  fuzzyMaxRatio: 0.34,
  /**
   * 参与模糊匹配的最短词长。中文必须 ≥4：3 字切片（「历史典」）本身不是词，
   * 拿它做编辑距离会匹配到大量「历史的」这类同前缀切片 —— 实测一条无关查询
   * 因此误报 34 篇。4 字词才具备「一个词」的稳定性。
   */
  fuzzyMinTerm: { cjk: 4, ascii: 4 },
  /**
   * 触发模糊兜底的候选上限。精确检索已经有大量词面候选（说明查询本身很「通用」），
   * 却全被证据闸门拒掉时，再 fuzzy 只会制造噪声；只有候选很少（像拼写错误）
   * 才值得用编辑距离再找一次。
   */
  fuzzyMaxCandidates: 3,
  /** 日期意图：查询里出现完整日期（2026-11-02 / 20261102）时，同日记忆加权。 */
  enableDateIntent: true,
  /**
   * v3.8 时间意图：查询说「最新 / 最近 / 当前」但没有点名具体日期时，
   * 给日期更新的命中加一点排序权重。只影响排序，不过滤。
   */
  enableRecencyIntent: true,
  recencyBoost: 0.18,
  dateMatchBoost: 1.6,
  /** 取值冲突扫描：命中的几篇里同一个 key 写了不同数值时，提示模型核对。 */
  enableConflictScan: true,
  conflictScanLimit: 8,
};

/** 单个查询词的权重：短切片弱、长切片强；ASCII 标识符最强。 */
export function termWeight(token, cfg) {
  const t = String(token);
  if (/^[a-z0-9]/.test(t)) return 1.0; // ASCII 词/路径/标识符，歧义低
  const w = cfg.termLengthWeight[Math.min(t.length, 6)];
  return w == null ? 1.0 : w;
}

/**
 * 内容词：先把停用词从查询里**整段挖掉**，再对剩余片段切片。
 *
 * v3.5 改法（2026-12-10 基准实测）：旧实现是「先切片、再逐片判断是不是停用词」。
 * 问题在于「帮我写一首关于秋天的诗」会切出「写一」「一首关于」「于秋天」这类
 * 跨停用词边界的碎片 —— 它们不含任何完整停用词，却全是套话，照样被当成证据。
 * 一篇只写了「今天的」和「写一条 warning」的文档因此凑够两条证据，误报进结果。
 *
 * 正确做法：先按停用词出现的位置把查询切成若干段，**只对段内切片**。
 * 「帮我写一首关于秋天的诗」→「\0写\0\0秋天的诗」→ 只剩「秋天的诗」及其切片。
 */
export function contentTerms(queryText, cfg) {
  const stops = cfg.stopwords || [];
  let masked = String(queryText == null ? "" : queryText);
  if (stops.length) {
    // 长停用词先替换：否则「怎么样」会先被「怎么」切掉，留下「样」
    const sorted = stops.slice().sort((a, b) => b.length - a.length);
    for (const s of sorted) masked = masked.split(s).join("\u0000");
  }
  const out = new Set();
  for (const seg of masked.split(/\u0000+/)) {
    if (!seg) continue;
    for (const t of tokenize(seg)) out.add(t);
  }
  return [...out];
}


// ================================================================
// 证据质量判定 —— 2026-12-14 从本文件抽出为独立模块 lib/evidence.mjs
//
// 原实现在这里是一个 **555 行**的单体函数（L232–L826），内部塞了 9 个互不
// 相关的判据，且多个 if 块各自声明同名局部变量（runs / totalDocs / cap）。
// 那一天之内我因此**三次改坏自己**：
//   ① 误删 gated.push（同源）→ 基准 94.3% → 71%
//   ② 指代通道用了另一块的 totalDocs → ReferenceError → 基准 54.4%
//   ③ 同一处又用了另一块的 runs → 同样的异常
// 三次都是靠"基准掉了"才发现。
//
// 现在拆成 lib/evidence.mjs 里的 9 个纯函数，每个只回答一个问题；
// 本文件只做 re-export 以保持对外 API 与调用点完全不变。
//
// **等价性已逐位验证**：bench/refactor-equiv-check.mjs 用 216 条查询 × 82 篇
// = 17,712 次对比，pass/reason/longest/groups 全部一致（0 处不等价）。
// 顺带修掉一个隐藏缺陷：旧实现在空查询时因引用未声明的 `queryRaw` 抛
// ReferenceError（平时被 cfg.__queryRaw 的真值短路掩盖），新实现在 queryOf()
// 里统一取值，不再抛。
// ================================================================

// ⚠ 必须**先 import 成局部绑定再 export**，不能只写 `export {…} from`。
// 原因：`export {X} from './m'` 只重导出、**不创建本模块内的局部变量**，
// 而本文件内部（L~1880 的 countEvidenceGroups、L~1952 的 evidenceQuality）
// 还要直接调用它们 —— 只写 export-from 会让这两个调用变成 ReferenceError，
// 整个检索抛异常、基准从 94.3% 掉到 12.4%（这一步实测踩到了）。
import {
  assessEvidence,
  countEvidenceGroups,
  computeMatchedTerms,
  judgeEntityGate,
  computeEvidenceStrength,
  checkStrongTokenCoverage,
  detectSelfQuote,
} from "./evidence.mjs";

const evidenceQuality = assessEvidence;

export {
  evidenceQuality,
  countEvidenceGroups,
  computeMatchedTerms,
  judgeEntityGate,
  computeEvidenceStrength,
  checkStrongTokenCoverage,
  detectSelfQuote,
};


/**
 * 查询里是否出现**疑问词**（「怎么 / 什么 / 如何…」）。
 * 用来区分两种「整句出现在正文里」：
 *   · 问句（含疑问词）⇒ 更像被正文引用的反例，适用引用降级；
 *   · 名词短语 / 否定句（无疑问词）⇒ 更像正文主题本身，不应降级。
 *
 * v3.8 修正：旧实现拿整张停用词表判断，把「不要用云盘同步文件」也当成问句，
 * 于是正文里恰好有这句话的文档反被降级——最相关的目标篇被自己的原文排除。
 */
const QUESTION_WORDS = new Set([
  "怎么", "怎么样", "怎样", "如何", "什么", "为什么", "为何", "是否",
  "哪些", "哪个", "哪里", "多少", "吗", "呢",
]);
function queryHasStopword(cfg) {
  const raw = cfg && cfg.__queryRaw ? String(cfg.__queryRaw) : "";
  if (!raw) return false;
  const extra = (cfg && cfg.questionWords) || [];
  const set = extra.length ? new Set([...QUESTION_WORDS, ...extra]) : QUESTION_WORDS;
  for (const t of tokenize(raw)) {
    if (set.has(t)) return true;
  }
  return false;
}

/** 整条查询是否作为连续子串出现在正文里（归一化空白与标点后比对）。 */
function isVerbatimQuote(haystackLower, cfg) {
  const raw = cfg.__queryRaw;
  if (!raw) return false;
  const norm = (s) =>
    String(s)
      .toLowerCase()
      .replace(/[\s\u3000]+/g, "")
      .replace(/[，。！？；：、,.!?;:"'`（）()\[\]【】《》<>]/g, "");
  const q = norm(raw);
  if (q.length < 4) return false; // 太短的查询不判定为引用
  return norm(haystackLower).includes(q);
}

// ---------------------------------------------------------------- tokenization

/**
 * CJK 没有词边界，`split(' ')` 在中文上什么都匹配不到。
 * 对每段 CJK 取 2–4 字的全部连续切片；ASCII 取 ≥2 字符的词（含路径分隔符，
 * 因为记忆库里大量出现 `D:\Final`、`example-project`、`EXAMPLE-W2` 这类标识符）。
 */
export function tokenize(text) {
  const out = [];
  const src = String(text == null ? "" : text);
  const cjkRuns = src.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    const maxLen = Math.min(4, run.length);
    for (let len = maxLen; len >= 2; len--) {
      for (let s = 0; s + len <= run.length; s++) out.push(run.slice(s, s + len));
    }
  }
  const ascii = src.toLowerCase().match(/[a-z0-9_][a-z0-9_.\\/-]{1,}/g) || [];
  for (const w of ascii) out.push(w);
  return out;
}

/**
 * v3.11 中文日期归一化：`12月1日` / `2026年12月1日` → `12-01` / `2026-12-01`。
 * 记忆里的日期几乎都写成 ISO（`12-01→今日 72→89`），而用户口语常写「12月1日」；
 * 不归一化时两者在 BM25 里是两个完全不同的 token，日期题必漏。
 */
export function normalizeChineseDates(text) {
  const pad = (n) => (String(n).length < 2 ? "0" + n : String(n));
  return String(text == null ? "" : text)
    .replace(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, (m, y, mo, d) => y + "-" + pad(mo) + "-" + pad(d))
    .replace(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g, (m, mo, d) => pad(mo) + "-" + pad(d));
}

/**
 * 数词频，同时给出字段长度（= 总词数）。
 * 长度边数边加，比再遍历一遍 tf 的键去求和快（大字段上键数可达 3 万+）。
 */
function countTerms(tokens) {
  const tf = Object.create(null);
  let len = 0;
  for (const t of tokens) {
    tf[t] = (tf[t] || 0) + 1;
    len++;
  }
  return { tf, len };
}

// ---------------------------------------------------------------- BM25

/**
 * 建一个 BM25 索引。`docs` 是 `[{ id, fields: { title: "...", body: "..." } }]`。
 * 每个字段独立算分再按 fieldWeights 加权（BM25F 的简化形态）。
 *
 * ⚠ 性能（2026-12-10 重构）：df（文档频率）**不预建**，改成打分时按需统计。
 *   证据：3.3 MB / 209 篇语料上建索引 553 ms，其中 df 预建约 180 ms、逐键求字段长度约 30 ms。
 *   df 在打分里只被 query 里出现的那几十个词用到，所以预建全量 df 是纯浪费。
 *   改成 lazy-df 后建索引 ~218 ms（2.5×），打分每次多 ~0.2 ms（只统计 query 词的 df），
 *   且打分结果**逐位一致**（df 只进 idf，取值完全相同）。
 */
export function buildBm25(docs, fieldNames, weights, cfg) {
  const k1 = cfg.bm25.k1;
  const b = cfg.bm25.b;
  const N = docs.length || 1;

  const perField = {};
  for (const f of fieldNames) perField[f] = { len: [], tf: [] };

  for (const doc of docs) {
    for (const f of fieldNames) {
      const counted = countTerms(tokenize(doc.fields[f]));
      perField[f].tf.push(counted.tf);
      perField[f].len.push(counted.len);
    }
  }

  const avgLen = {};
  for (const f of fieldNames) {
    const lens = perField[f].len;
    let total = 0;
    for (let i = 0; i < lens.length; i++) total += lens[i];
    avgLen[f] = total / N || 1;
  }

  /** @returns {number[]} 每篇文档的 BM25F 分数，与 docs 顺序对齐 */
  function score(queryText) {
    const qTokens = Array.from(new Set(tokenize(queryText)));
    const scores = new Array(docs.length).fill(0);
    if (!qTokens.length) return scores;

    // 只为「参与打分的字段」统计 query 词的 df（w === 0 的字段原逻辑本来就跳过）。
    const dfByField = {};
    for (const f of fieldNames) {
      const w = weights[f] == null ? 1 : weights[f];
      if (w === 0) continue;
      const tfs = perField[f].tf;
      const df = new Array(qTokens.length);
      for (let qi = 0; qi < qTokens.length; qi++) {
        const q = qTokens[qi];
        let n = 0;
        for (let i = 0; i < tfs.length; i++) if (tfs[i][q] != null) n++;
        df[qi] = n;
      }
      dfByField[f] = df;
    }

    for (let i = 0; i < docs.length; i++) {
      let total = 0;
      for (const f of fieldNames) {
        const w = weights[f] == null ? 1 : weights[f];
        if (w === 0) continue;
        const tf = perField[f].tf[i];
        const dl = perField[f].len[i];
        const av = avgLen[f];
        const df = dfByField[f];
        let fieldScore = 0;
        for (let qi = 0; qi < qTokens.length; qi++) {
          const q = qTokens[qi];
          const freq = tf[q];
          if (!freq) continue;
          const idf = Math.log(1 + (N - df[qi] + 0.5) / (df[qi] + 0.5));
          const sat = (idf * freq * (k1 + 1)) / (freq + k1 * (1 - b + (b * dl) / av));
          // 词长降权：2 字中文切片歧义高，不能当强证据
          fieldScore += sat * termWeight(q, cfg);
        }
        total += w * fieldScore;
      }
      scores[i] = total;
    }
    return scores;
  }

  return { score, docs, N, perField };
}

// ---------------------------------------------------------------- lane A

/** `| \`file.md\` | 什么时候必须先读 |` 行 */
export function parseTriggers(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\|\s*`([A-Za-z0-9._-]+\.md)`\s*\|\s*(.+?)\s*\|\s*$/);
    if (m) out.push({ file: m[1], trigger: m[2] });
  }
  return out;
}

/** `- [title](file.md) — summary（何时读：...）` 行 */
export function parseIndex(text) {
  const out = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*-\s*\[([^\]]+)\]\(([^)]+\.md)\)\s*(?:—|-)\s*(.*)$/);
    if (m) out.push({ title: m[1], file: m[2], summary: m[3] });
  }
  return out;
}

/**
 * Lane A：对触发表的「什么时候必须先读」列做切片重叠打分。
 * 长切片权重更高（≥6 字 3 分、≥4 字 2 分、2–3 字 1 分）。
 *
 * ⚠ 关键修正（实测发现）：`memory-hub-sync.mjs` 给**每一行**都生成了同一句模板前缀
 * （`当任务命中该项目 / 仓库 / 路径时；典型场景：…`）。若不做处理，查询里出现
 * 「任务」「命中」「场景」任一 2 字切片，就会命中全部 37 行 —— 实测「计划任务弹窗怎么静默」
 * 因此返回 14 篇噪声，其中 4 篇只靠模板前缀命中（旧 router 的全部误报都源于此）。
 *
 * 解法：先在**所有行**里统计 2 字切片的出现率，出现率 ≥ `boilerplateDf` 的视为
 * 模板套话，从打分里剔除。这样触发表即使有模板前缀也不会污染 Lane A。
 */
export function scoreTriggers(triggerRows, queryText, cfg) {
  const keys = Array.from(new Set(tokenize(queryText)));
  const lowers = triggerRows.map((r) => String(r.trigger || "").toLowerCase());
  const boilerplateRatio = cfg.boilerplateDf == null ? 0.5 : cfg.boilerplateDf;
  const cutoff = Math.max(2, Math.floor(lowers.length * boilerplateRatio));
  return scoreTriggersPrepared(triggerRows, lowers, cutoff, keys, cfg);
}

/**
 * `scoreTriggers` 的「词表已预构建」版本（供 prepareRetrieval 用）：
 * 只把小写化与 cutoff 从查询期挪到预构建期，打分逻辑逐行一致。
 */
function scoreTriggersPrepared(triggerRows, lowers, cutoff, keys, cfg) {
  const scores = new Map();
  if (!keys.length || !triggerRows.length) return scores;

  // 统计每个切片在触发表里覆盖了多少行，识别模板套话
  const df = new Map();
  for (const k of keys) {
    let n = 0;
    for (const l of lowers) if (l.includes(k)) n++;
    df.set(k, n);
  }
  const informative = keys.filter((k) => (df.get(k) || 0) < cutoff);
  if (!informative.length) return scores;

  for (let i = 0; i < triggerRows.length; i++) {
    const lower = lowers[i];
    let s = 0;
    for (const k of informative) {
      if (lower.includes(k)) {
        const base = k.length >= 6 ? 3 : k.length >= 4 ? 2 : 1;
        // 同样的词长降权：2 字切片在触发表里几乎处处命中，不是证据
        s += base * termWeight(k, cfg);
      }
    }
    if (s > 0) scores.set(triggerRows[i].file, s);
  }
  return scores;
}

// ---------------------------------------------------------------- lane D

/** 从正文里抽 `[[target]]` 边，返回 `{ out: Map<file, Set<target>>, in: Map<file, Set<source>> }` */
export function buildLinkGraph(docs) {
  const out = new Map();
  const inn = new Map();
  const known = new Set(docs.map((d) => d.id));
  for (const doc of docs) {
    const targets = new Set();
    for (const m of String(doc.body || "").matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
      const raw = m[1].trim();
      const target = raw.endsWith(".md") ? raw : raw + ".md";
      if (known.has(target) && target !== doc.id) targets.add(target);
    }
    out.set(doc.id, targets);
    for (const t of targets) {
      if (!inn.has(t)) inn.set(t, new Set());
      inn.get(t).add(doc.id);
    }
  }
  return { out, in: inn };
}

// ---------------------------------------------------------------- fusion

function ranksFromScores(scoreMap) {
  const entries = [...scoreMap.entries()].filter(([, v]) => v > 0);
  entries.sort((a, b) => b[1] - a[1]);
  const ranks = new Map();
  entries.forEach(([file], i) => ranks.set(file, i + 1));
  return { ranks, ordered: entries.map(([f]) => f) };
}

/**
 * 类型权重 + 时间衰减。衰减只做 tie-break，且**纪律类不衰减**
 * （research §4 P6：Memorix 明确反对对代码/纪律事实用通用时间衰减）。
 */
export function weightFor(meta, nowMs, cfg) {
  const type = meta.type || "project";
  let w = cfg.typeWeight[type] == null ? 1 : cfg.typeWeight[type];

  if (!cfg.noDecayTypes.includes(type) && meta.lastVerified) {
    const t = Date.parse(meta.lastVerified);
    if (Number.isFinite(t)) {
      const days = Math.max(0, (nowMs - t) / 86400000);
      const halfLife = cfg.recencyHalfLifeDays[type] || 180;
      // 衰减最多贡献 recencyMaxBoost，不会盖过 BM25 主分
      const decay = Math.pow(0.5, days / halfLife);
      w *= 1 + cfg.recencyMaxBoost * (1 - decay);
    }
  }
  return w;
}

/**
 * 从文件名提取日期（2026-12-13 / 20261213 / 2026_12_13）。
 *
 * 为什么需要：日报类记忆（example-report-2026-01-01.md）的 frontmatter 通常没有
 * lastVerified，weightFor 的时间衰减对它完全失效。但文件名本身带日期——
 * 这是「知识更新」类查询判断"哪篇更新"的可靠信号（2026-12-14 实测 KU 类仅 2.3%）。
 */
export function dateFromFileName(file) {
  const name = String(file || "").replace(/\.md$/i, "");
  const m1 = /(20\d{2})[-_](\d{1,2})[-_](\d{1,2})/.exec(name);
  if (m1) {
    const t = Date.parse(`${m1[1]}-${String(m1[2]).padStart(2, "0")}-${String(m1[3]).padStart(2, "0")}T00:00:00Z`);
    if (Number.isFinite(t)) return t;
  }
  const m2 = /(20\d{2})(\d{2})(\d{2})/.exec(name);
  if (m2) {
    const t = Date.parse(`${m2[1]}-${m2[2]}-${m2[3]}T00:00:00Z`);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

// ---------------------------------------------------------------- v3.5 helpers

/** FNV-1a 32 位哈希：正文精确重复检测用（1.7 MB 全库约 10 ms）。 */
function hash32(text) {
  let h = 0x811c9dc5;
  const s = String(text == null ? "" : text);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 从文件名 / lastVerified 取 YYYY-MM-DD；取不到返回 null。 */
function docDate(file, meta) {
  const m = String(file || "").match(/(20\d{2})[-_]?(\d{2})[-_]?(\d{2})/);
  if (m) return m[1] + "-" + m[2] + "-" + m[3];
  const lv = meta && meta.lastVerified ? String(meta.lastVerified).slice(0, 10) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(lv) ? lv : null;
}

/** 查询里的完整日期：2026-11-02 / 2026年11月2日 / 20261102。 */
function queryDates(text) {
  const out = new Set();
  const s = String(text || "");
  for (const m of s.matchAll(/(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})/g)) {
    out.add(m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0"));
  }
  for (const m of s.matchAll(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/g)) {
    out.add(m[1] + "-" + m[2] + "-" + m[3]);
  }
  return out;
}

/** 编辑距离（Levenshtein）。只用于查询期短词，O(mn) 足够。 */
export function editDistance(a, b) {
  const s = String(a);
  const t = String(b);
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  let prev = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    const cur = [i];
    for (let j = 1; j <= t.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (s[i - 1] === t[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[t.length];
}

/** 事实抽取：只认「key：数值」，避免把叙述里的数字全当事实。 */
const FACT_GENERIC = /^(时间|日期|编号|版本|版本号|id|端口|坐标|页码|行号|序号|次数|数量|大小|长度|耗时)$/;
const FACT_RE = /([A-Za-z\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff .\-]{0,18}?)[：:=]\s*([-+]?\d+(?:\.\d+)?)(?![\d.])/g;
/** 行号 / 文件名:行号 不是事实：`SKILL.md：209` 会在两篇日记里各有一个行号，看着像冲突。 */
const FACT_SKIP_LINE = /第\s*\d+\s*行|[\w.-]+\.(?:md|js|mjs|json|py|ts|txt|yaml|yml|csv|log)\s*[:：]\s*\d/i;

/**
 * 「穷举意图」：查询要的是**列出全部**提到某实体的记录，不是"最相关的几篇"。
 *
 * 只在**枚举措辞**出现时成立（有哪些/所有/全部/分别/不同的记录/各个/逐一/罗列）。
 * 这与「止损怎么设」这类普通查询有本质区别，所以它才能走 Lane U 的集合式召回。
 *
 * ⚠ 它也是 v4.3 里「命中副本自动展开」的判据来源——那处行为已在
 * test-v3-features 里被锁（普通查询必须折叠），所以两边必须用同一个函数。
 */
export function enumIntentOf(query) {
  return /有哪些|所有|全部|分别|不同的记录|不同记录|各个|逐一|罗列|列举/.test(String(query || ""));
}

/**
 * 穷举通道里**不能当"要列举的实体"**的词。
 *
 * 这些词在几乎每篇里都出现（记忆/记录/关于/内容…），把它们当成实体
 * 会让「关于 X 有哪些记录」直接退化成"返回全库"。
 */
const ENUM_STOP_ENTITIES = new Set([
  "记忆", "记录", "关于", "内容", "不同", "哪些", "所有", "全部", "分别", "各自",
  "各个", "逐一", "罗列", "列举", "相关", "相关记录", "这个", "那个", "文档", "笔记",
  "memory", "record", "records", "about", "which", "what", "there", "note", "notes",
]);

function extractFacts(body) {
  const out = [];
  // 逐行 + 快速预筛：绝大多数行没有「冒号 + 数字」，先跳过，避免对 1.7 MB 全文回溯。
  for (const line of String(body || "").split(/\r?\n/)) {
    if (!/[:：=]\s*[-+]?\d/.test(line)) continue;
    if (FACT_SKIP_LINE.test(line)) continue;
    for (const m of line.matchAll(FACT_RE)) {
      const rawKey = m[1].trim();
      if (/\.(md|js|mjs|json|py|ts|txt|yaml|yml|csv|log)$/i.test(rawKey)) continue;
      const key = rawKey.toLowerCase().replace(/[\s.]+/g, "");
      if (!key || FACT_GENERIC.test(key)) continue;
      const cjk = (key.match(/[\u4e00-\u9fff]/g) || []).length;
      const ascii = (key.match(/[a-z]/g) || []).length;
      if (cjk < 2 && ascii < 3) continue;
      out.push({ key, value: m[2] });
      if (out.length >= 200) return out;
    }
  }
  return out;
}

/** 模糊候选词：中文 ≥4 字、ASCII ≥4 字；更短的切片没有「一个词」的稳定性。 */
function isFuzzyCandidate(t) {
  if (/[\u4e00-\u9fff]/.test(t)) return t.length >= 4;
  return t.length >= 4;
}

/**
 * v3.11 短语/邻近加成。
 *
 * 两级判据：
 *   1. 整句（去掉空白与 Markdown 符号后）在正文里连续出现 → 强加成。
 *      覆盖 `declined id=41`、`5日结算符号相反` 这类「词序就是语义」的查询。
 *   2. 否则要求至少一个强锚点（ASCII 标识符或 ≥4 字中文）与另一个查询词
 *      在 `phraseWindow` 字符内共现 → 弱加成。
 *      覆盖 `seal_tape 封单塌`（原文是「seal_tape … 封单在塌」，不连续）。
 *
 * 只加不减：没有邻近关系时不惩罚，避免破坏原本正确的 BM25 排序。
 */
export function phraseBonus(bodyLower, query, terms, cfg) {
  const body = String(bodyLower || "");
  if (!body) return 0;
  const boost = cfg.phraseBoost == null ? 0.6 : cfg.phraseBoost;
  const window = cfg.phraseWindow == null ? 30 : cfg.phraseWindow;

  // 强锚点：ASCII 标识符（≥3 字符）或 ≥4 字中文词。
  const anchors = [];
  for (const t of terms) {
    if (!t) continue;
    const strong = /^[a-z0-9_]{3,}$/.test(t) || t.length >= 4;
    if (strong && !anchors.some((a) => a.includes(t) || t.includes(a))) anchors.push(t);
  }
  if (!anchors.length) return 0;

  const others = [];
  for (const t of terms) {
    if (t && t.length >= 2 && !anchors.includes(t) && !others.includes(t)) others.push(t);
  }
  if (!others.length) return 0;

  const posOf = (t) => {
    const out = [];
    let i = body.indexOf(t);
    while (i !== -1 && out.length < 4) {
      out.push(i);
      i = body.indexOf(t, i + 1);
    }
    return out;
  };

  let best = Infinity;
  for (const a of anchors.slice(0, 4)) {
    const ap = posOf(a);
    if (!ap.length) continue;
    for (const o of others.slice(0, 8)) {
      const op = posOf(o);
      for (const x of ap) {
        for (const y of op) {
          const d = Math.abs(x - y);
          if (d < best) best = d;
        }
      }
    }
  }
  if (best <= window) return boost * 0.4;
  if (best <= window * 2) return boost * 0.16;
  return 0;
}

// ---------------------------------------------------------------- entity aliases

/** 公司名后缀：用于自动识别「代码 + 名称」对，避免把「被首窗记过」当成公司名。 */
const COMPANY_SUFFIX =
  /(科技|实业|国际|传媒|股份|集团|药业|医药|能源|银行|证券|电子|信息|材料|智能|汽车|制药|控股|电气|机械|建设|交通|航空|航天|软件|网络|通信|数据|环保|化工|钢铁|煤炭|电力|地产|文化|教育|食品|饮料|家电|纺织|服装|物流|端口|铁路|公路|水务|燃气|芯创|光电|微电|半导体)$/;

/**
 * v3.12 实体别名：从正文自动抽取「6 位代码 + 公司名」对。
 *
 * 只认带公司后缀的名称（华天科技/新华传媒/金风科技…），因为无后缀的跟随词
 * 噪声太大（实测会抽出「被首窗记过」「现价」「破板」）。名称 → 代码用于查询扩展：
 * 用户说「新华传媒」时注入 600007，让只写代码的日志也能被召回。
 */
export function buildEntityAliases(docs, manual) {
  const counts = new Map(); // code -> Map(name -> count)
  const re = /(?<![0-9])([0-9]{6})\s{0,3}([\u4e00-\u9fff][\u4e00-\u9fffA-Za-z]{1,7})/g;
  for (const doc of docs || []) {
    const body = String((doc && doc.body) || "");
    for (const m of body.matchAll(re)) {
      const code = m[1];
      const name = m[2];
      if (!COMPANY_SUFFIX.test(name)) continue;
      if (!counts.has(code)) counts.set(code, new Map());
      const names = counts.get(code);
      names.set(name, (names.get(name) || 0) + 1);
    }
  }
  const codeToNames = new Map();
  const nameToCode = new Map();
  for (const [code, names] of counts) {
    const best = [...names.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)[0];
    if (!best) continue;
    codeToNames.set(code, [best[0]]);
    if (!nameToCode.has(best[0])) nameToCode.set(best[0], code);
  }

  // v3.13：人工别名表（.entity-aliases.json）。自动抽取只认「代码+带后缀名称」同句出现，
  // 覆盖不了「600000 = 中石油」这种从未同句出现的常识映射；人工表优先，且不覆盖自动表已有的其它名称。
  if (manual && typeof manual === "object") {
    for (const code of Object.keys(manual)) {
      if (!/^\d{6}$/.test(code)) continue;
      const names = Array.isArray(manual[code]) ? manual[code] : [manual[code]];
      for (const raw of names) {
        const name = String(raw == null ? "" : raw).trim();
        if (name.length < 2) continue;
        if (!codeToNames.has(code)) codeToNames.set(code, []);
        const arr = codeToNames.get(code);
        if (!arr.includes(name)) arr.push(name);
        nameToCode.set(name, code);
      }
    }
  }
  return { codeToNames, nameToCode };
}

// ---------------------------------------------------------------- prepared retrieval (预构建)

/**
 * 二级缓存：`docs` 数组身份 → `retrieval 配置指纹` → prepared。
 *
 * 为什么需要它：插件在**每个 agent step** 都会调一次检索，而语料在 15s TTL 内是同一批数组
 * （lib/index.js 的 `loadStore` 命中缓存时返回同一个 `store`，`store.docs` 的数组身份不变）。
 * 有了这层缓存，调用方可以每个 step 无脑调 `prepareRetrieval`：命中时只做一遍
 * O(文档数) 的「输入有没有变」校验（只比引用，不碰内容），不必自己判断何时失效。
 *
 * 失效条件（任一即失效，绝不复用过期结构）：
 *   · `docs` 数组身份变了（WeakMap 天然不命中）
 *   · `metaByFile` / `indexRows` / `triggers` 容器身份变了（loadStore 重建时必然发生）
 *   · 上述容器**原地修改**：逐个比对构建时对应的字符串/字段引用
 *     （JS 字符串不可变，内容变了必然换引用；Map 条目对象逐字段比 type/kind/tier/
 *     lastVerified/reviewAfter —— 这五项是检索真正读的字段）
 *   · `retrieval` 配置指纹变了（稳定序列化，字段顺序无关；无法序列化时直接不缓存）
 * 只要任何会影响检索结果的输入变了 → 重建，返回与新输入一致的 prepared。
 */
const PREPARED_CACHE = new WeakMap();
const PREPARED_CACHE_MAX_PER_DOCS = 4;

/** 稳定序列化：对象键排序后再拼，保证 `{a,b}` 与 `{b,a}` 得到同一指纹。 */
function stableStringify(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    const json = JSON.stringify(value);
    return json === undefined ? "undefined" : json;
  }
  if (Array.isArray(value)) {
    const parts = new Array(value.length);
    for (let i = 0; i < value.length; i++) parts[i] = stableStringify(value[i]);
    return "[" + parts.join(",") + "]";
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = value[k];
    if (typeof v === "function" || typeof v === "symbol") continue;
    parts.push(JSON.stringify(k) + ":" + stableStringify(v));
  }
  return "{" + parts.join(",") + "}";
}

/** 配置指纹；序列化不了（BigInt / 循环引用 / getter 抛错）时返回 null，表示「这次不缓存」。 */
function configFingerprint(retrieval) {
  if (retrieval == null) return "";
  try {
    return stableStringify(retrieval);
  } catch {
    return null;
  }
}

/** 记录构建 prepared 时四个输入的「引用快照」，供下次调用校验是否过期。 */
function takeInputsSnapshot(docs, indexRows, triggers, metaByFile) {
  const docsRefs = new Array(docs.length * 3);
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    docsRefs[i * 3] = d == null ? undefined : d.id;
    docsRefs[i * 3 + 1] = d == null ? undefined : d.body;
    docsRefs[i * 3 + 2] = d == null ? undefined : d.headings;
  }
  const rowRefs = new Array(indexRows.length * 3);
  for (let i = 0; i < indexRows.length; i++) {
    const r = indexRows[i];
    rowRefs[i * 3] = r == null ? undefined : r.file;
    rowRefs[i * 3 + 1] = r == null ? undefined : r.title;
    rowRefs[i * 3 + 2] = r == null ? undefined : r.summary;
  }
  const trigRefs = new Array(triggers.length * 2);
  for (let i = 0; i < triggers.length; i++) {
    const t = triggers[i];
    trigRefs[i * 2] = t == null ? undefined : t.file;
    trigRefs[i * 2 + 1] = t == null ? undefined : t.trigger;
  }
  const metaRefs = new Map();
  let metaSize = -1;
  if (metaByFile && typeof metaByFile.forEach === "function" && typeof metaByFile.get === "function") {
    metaSize = 0;
    metaByFile.forEach((v, k) => {
      metaSize++;
      metaRefs.set(k, v == null ? null : [v.type, v.kind, v.tier, v.lastVerified, v.reviewAfter]);
    });
  }
  return { docsRefs, rowRefs, trigRefs, metaRefs, metaSize, indexRows, triggers, metaByFile };
}

/** 逐引用校验输入是否还是构建 prepared 时那一份（字符串/字段变了 ⇒ 换引用 ⇒ 失效）。 */
function matchesInputs(snap, docs, indexRows, triggers, metaByFile) {
  if (snap.indexRows !== indexRows || snap.triggers !== triggers || snap.metaByFile !== metaByFile) return false;

  const docsRefs = snap.docsRefs;
  if (docsRefs.length !== docs.length * 3) return false;
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    if (d == null) return false;
    if (docsRefs[i * 3] !== d.id || docsRefs[i * 3 + 1] !== d.body || docsRefs[i * 3 + 2] !== d.headings) return false;
  }

  const rowRefs = snap.rowRefs;
  if (rowRefs.length !== indexRows.length * 3) return false;
  for (let i = 0; i < indexRows.length; i++) {
    const r = indexRows[i];
    if (r == null) return false;
    if (rowRefs[i * 3] !== r.file || rowRefs[i * 3 + 1] !== r.title || rowRefs[i * 3 + 2] !== r.summary) return false;
  }

  const trigRefs = snap.trigRefs;
  if (trigRefs.length !== triggers.length * 2) return false;
  for (let i = 0; i < triggers.length; i++) {
    const t = triggers[i];
    if (t == null) return false;
    if (trigRefs[i * 2] !== t.file || trigRefs[i * 2 + 1] !== t.trigger) return false;
  }

  if (snap.metaSize < 0) return false;
  if (!metaByFile || typeof metaByFile.forEach !== "function" || metaByFile.size !== snap.metaSize) return false;
  let n = 0;
  let same = true;
  metaByFile.forEach((v, k) => {
    if (!same) return;
    n++;
    const rec = snap.metaRefs.get(k);
    if (rec === undefined) {
      same = false;
      return;
    }
    if (rec === null) {
      if (v != null) same = false;
      return;
    }
    if (v == null) {
      same = false;
      return;
    }
    if (
      rec[0] !== v.type ||
      rec[1] !== v.kind ||
      rec[2] !== v.tier ||
      rec[3] !== v.lastVerified ||
      rec[4] !== v.reviewAfter
    ) {
      same = false;
    }
  });
  return same && n === snap.metaSize;
}

/**
 * 建好「与语料绑定」的全部结构，返回查询期只做打分 + 融合的 `search`。
 * 这里做的都是原来 `retrieve` 每次调用都重做的事：两个 BM25 索引、下标、link graph、
 * triggers 词表、lower 化的正文/索引行/触发行、文件名 stem、证据闸门 haystack。
 */
function buildPrepared(cfg, docs, indexRows, triggers, metaByFile, manualAliases, semanticIndex) {
  // ---- 下标（原来每次查询都重建）
  const indexByFile = new Map();
  for (const r of indexRows) indexByFile.set(r.file, r);
  const docById = new Map();
  for (const d of docs) docById.set(d.id, d);

  // 文档字节数（给大文档惩罚用）
  const docSizeBytes = new Map();
  for (const d of docs) {
    // ⚠ 2026-12-14 修复：同时按 id 和 file 两个 key 登记。
    // 原来只写 docSizeBytes.set(d.id, …)，但查询侧用 `docSizeBytes.get(r.file)`——
    // 打分结果的 r.file 与 docs 的 d.id 不保证同值（调用方可能只传 file 字段，
    // 或 id/file 分别是文件名与路径）。取到 undefined ⇒ 惩罚恒不生效，
    // 48 KB 的 doubao 文档在 45 道 multi-hop 题里全部霸榜（Top-2 覆盖仅 18.9%）。
    const size = (String(d.body || "").length + String(d.raw || "").length) * 1;
    if (d.id !== undefined && d.id !== null) docSizeBytes.set(d.id, size);
    if (d.file !== undefined && d.file !== null) docSizeBytes.set(d.file, size);
    // 兜底：id/file 都可能是 basename 或带路径，统一再登记一份 basename
    const baseName = String(d.file || d.id || "").replace(/^.*[\\/]/, "");
    if (baseName) docSizeBytes.set(baseName, size);
  }

  // ---- Lane H 的语义索引（2026-12-14）
  // 优先用调用方注入的真 embedding 索引；没有就用字符 n-gram 哈希向量自建。
  // 两者接口一致：{ dim, entries: Map<file, {vec}> }。
  let semIndex = semanticIndex || null;
  // ---- 库词汇表（给实体性闸门用）
  // 从全部文档正文里统计 2–4 字中文切片的 df，取 df≥2 的作为"本库领域词"。
  // 「尾盘」「宽基」「止损」「研究族」这类词会进表；「生日」「产量」「季度」
  // 这类通用词在本库 df 为 0 或 1，不会进表 —— 这正是拒答题需要的区分。
  let vocab = null;
  // 全库 token 集（给实体性闸门判断「这个数字/英文词本库到底有没有」）
  let corpus = null;

  // ---- 实体图（Lane D 的多跳基础，2026-12-14）
  // 本库 [[wiki-link]] 为 0 处 ⇒ 原 Lane D 永远是空集，multi-hop Top1 只有 4.4%。
  // 改为用「文档↔共享实体」二分图 + personalized PageRank 做真正的多跳扩散。
  let entityIndex = null;
  if (cfg.enableEntityGraph !== false) {
    try {
      entityIndex = buildEntityIndex(docs, { maxEntities: cfg.entityMaxPerDoc ?? 400 });
    } catch {
      entityIndex = null;
    }
  }

  // ---- Lane T 的标签表（2026-12-14）：每篇「记过哪些标签」+ 该篇的文件名日期
  //
  // ⚠ 2026-12-14 修正：原用 `extractFacts(...).filter(kind === "labeled")` 当标签表，
  // 但那**只抽行首列表项** `- 标签：内容`。实测本库的更新型事实大量是**行内**形式
  // （`pools 的 tone 与 gates.ok 会打架：14:49 …`、`D3：\`profile.py\` 已有…`），
  // 于是 38 道 KU 题里 Lane T 命中 gold 的数量是 **0/38**（通道形同不存在）。
  // 改用 `extractLabels`（行首 + 行内两种形态），并把日期一次性算好。
  let temporalFactsByFile = null;
  if (cfg.enableTemporalLane !== false) {
    try {
      temporalFactsByFile = new Map();
      for (const d of docs) {
        const labels = extractLabels(d.body || "");
        if (labels.length) temporalFactsByFile.set(d.id, labels);
      }
    } catch {
      temporalFactsByFile = null;
    }
  }

  /** 从文件名 stem 取日期毫秒（Lane T 的"新者优先"用）。 */
  function dateOfFileStem(file) {
    const m = /(20\d{2})[-_](\d{1,2})[-_](\d{1,2})/.exec(String(file || ""));
    if (!m) return null;
    const t = Date.parse(`${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}T00:00:00Z`);
    return Number.isFinite(t) ? t : null;
  }
  {
    try {
      const tokSet = new Set();
      const df = new Map();
      for (const d of docs) {
        const text = String(d.body || "");
        for (const t of text.match(/[A-Za-z][A-Za-z0-9_.\-]{2,}/g) || []) tokSet.add(t.toLowerCase());
        for (const t of text.match(/\d{4,}/g) || []) tokSet.add(t);
        const seen = new Set();
        for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) || []) {
          // 2026-12-14：只收 3–5 字。2 字切片（「生日」「产量」「多少」）太泛，
          // 会把通用疑问查询误判成"有指向性"，实测拒答正确率只能到 20%。
          const maxN = Math.min(5, run.length);
          for (let n = 3; n <= maxN; n++) {
            for (let i = 0; i + n <= run.length; i++) seen.add(run.slice(i, i + n));
          }
        }
        for (const t of seen) df.set(t, (df.get(t) || 0) + 1);
      }
      // df≥3：至少在 3 篇里出现过，才算"本库领域词"而非偶然切片
      vocab = new Set([...df.entries()].filter(([, c]) => c >= 3).map(([t]) => t));
      corpus = tokSet;
    } catch {
      vocab = null;
      corpus = null;
    }
  }
  if (cfg.enableSemanticLane !== false && !semIndex) {
    try {
      semIndex = buildSemanticIndex(
        docs.map((d) => ({
          file: d.id,
          name: d.name || d.id,
          title: (indexByFile.get(d.id) || {}).title || "",
          description: (indexByFile.get(d.id) || {}).summary || "",
          body: d.body || "",
        })),
        { dim: cfg.semanticDim || 1024, minN: 2, maxN: 3 },
      );
    } catch {
      semIndex = null;
    }
  }

  // ---- Lane B：索引行（title + summary）
  const bm25Index = buildBm25(
    docs.map((d) => {
      const row = indexByFile.get(d.id) || {};
      return { id: d.id, fields: { title: row.title || "", description: row.summary || "" } };
    }),
    ["title", "description"],
    { title: cfg.fieldWeights.title, description: cfg.fieldWeights.description },
    cfg,
  );

  // ---- Lane C：正文（headings + body）
  const bm25Body = buildBm25(
    docs.map((d) => ({ id: d.id, fields: { headings: d.headings || "", body: d.body || "" } })),
    ["headings", "body"],
    { headings: cfg.fieldWeights.headings, body: cfg.fieldWeights.body },
    cfg,
  );

  // ---- Lane A：触发表词表（小写化 + 模板套话阈值都在这里算好）
  const triggerLowers = new Array(triggers.length);
  for (let i = 0; i < triggers.length; i++) triggerLowers[i] = String(triggers[i].trigger || "").toLowerCase();
  const boilerplateRatio = cfg.boilerplateDf == null ? 0.5 : cfg.boilerplateDf;
  const triggerCutoff = Math.max(2, Math.floor(triggerLowers.length * boilerplateRatio));

  // ---- Lane D：wiki-link 邻接
  const graph = buildLinkGraph(docs);

  // v3.12：代码 ↔ 公司名（自动抽取，只认带公司后缀的名称）
  const entityAliases = buildEntityAliases(docs, manualAliases);

  // ---- Lane E：文件名下标（stem + ≥6 字符的 kebab 片段）
  const docStems = [];
  for (const d of docs) {
    const stem = String(d.id || "").replace(/\.md$/i, "").toLowerCase();
    if (!stem) continue;
    docStems.push({ id: d.id, stem, parts: stem.split("-").filter((p) => p.length >= 6) });
  }

  // ---- 证据闸门用的 lower / haystack
  // 原来每次查询都要对 1.65 MB 正文做一遍 toLowerCase（实测 ~5 ms），这里只做一次。
  // `docBodyLowerList` 与 docs 下标对齐（Lane C 的封顶用每个下标自己的正文）；
  // `docBodyLower` 是 Map（按 id 取，重复 id 时后者覆盖，与原实现一致）。
  const docBodyLowerList = new Array(docs.length);
  const docBodyLower = new Map();
  const docBodyCompact = new Map();
  const docMetaLower = new Map();
  const triggerLower = new Map();
  const triggerRaw = new Map();
  for (let i = 0; i < triggers.length; i++) {
    triggerLower.set(triggers[i].file, triggerLowers[i]);
    triggerRaw.set(triggers[i].file, String(triggers[i].trigger || ""));
  }
  const hayByFile = new Map();
  // 2026-12-14：同一份 haystack 的**原始大小写**版本，供实体覆盖做大小写敏感匹配。
  // 为什么不复用 docBodyLower——实体覆盖要问的是「这篇里有没有原样写出 COM/Script」，
  // 而降到小写后 `communication`/`description` 会冒充命中（实测 45 道 multi-hop 平均
  // 每个实体命中 8.3 篇，正确集合只有 2–4 篇）。
  const hayRawByFile = new Map();
  for (let i = 0; i < docs.length; i++) {
    const d = docs[i];
    const bodyLower = String(d.body || "").toLowerCase();
    const row = indexByFile.get(d.id) || {};
    const metaLower = ((row.title || "") + " " + (row.summary || "")).toLowerCase();
    const metaRaw = (row.title || "") + " " + (row.summary || "");
    docBodyLowerList[i] = bodyLower;
    docBodyLower.set(d.id, bodyLower);
    docBodyCompact.set(d.id, bodyLower.replace(/[\s`*_|#>\-]+/g, ""));
    docMetaLower.set(d.id, metaLower);
    hayByFile.set(d.id, metaLower + "\n" + (triggerLower.get(d.id) || "") + "\n" + bodyLower);
    hayRawByFile.set(
      d.id,
      metaRaw + "\n" + (triggerRaw.get(d.id) || "") + "\n" + String(d.body || ""),
    );
  }

  // ================= v3.0 预计算 =================
  // 显式别名 → 该篇文件名 stem（查询命中别名时注入 stem，让 B/C/E 都能命中）
  const aliasEntries = [];
  // 近似副本签名：title + summary + headings 的 token 集合（用于折叠与 MMR）
  const sigByFile = new Map();
  // 标题行号：给「最相关小节」定位
  const headingLinesByFile = new Map();
  // 失效链：A 声明 supersedes B ⇒ B 被 A 取代
  const supersededBy = new Map();
  const listOf = (v) => {
    if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
    if (v == null) return [];
    return String(v)
      .split(/[，,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  };

  for (const d of docs) {
    const meta = metaByFile.get(d.id) || {};
    const row = indexByFile.get(d.id) || {};
    const stem = String(d.id || "").replace(/\.md$/i, "").toLowerCase();

    for (const raw of listOf(meta.aliases)) {
      const a = String(raw).trim().toLowerCase();
      if (!a) continue;
      const minLen = /[^\x00-\x7f]/.test(a) ? cfg.aliasMinLength.cjk : cfg.aliasMinLength.ascii;
      if (a.length < minLen) continue;
      aliasEntries.push({ alias: a, stem });
    }

    const sigText = ((row.title || "") + " " + (row.summary || "") + " " + (d.headings || "")).toLowerCase();
    sigByFile.set(d.id, new Set(tokenize(sigText)));

    const hl = [];
    const bodyLines = String(d.body || "").split(/\r?\n/);
    for (let li = 0; li < bodyLines.length; li++) {
      const m = bodyLines[li].match(/^(#{1,6})\s+(.+)$/);
      if (!m) continue;
      hl.push({ level: m[1].length, text: m[2].replace(/\*\*/g, "").trim(), line: li });
    }
    headingLinesByFile.set(d.id, hl);

    for (const target of listOf(meta.supersedes)) {
      const t = String(target).trim().toLowerCase();
      if (!t) continue;
      const tf = t.endsWith(".md") ? t : t + ".md";
      if (tf !== d.id) supersededBy.set(tf, d.id);
    }
  }

  // ================= v3.5 预计算 =================
  // 正文哈希（精确重复检测）、日期（日期意图）、事实（冲突扫描）、稀有词表（模糊兜底）
  const bodyHashByFile = new Map();
  const bodyLenByFile = new Map();
  const dateByFile = new Map();
  const factsByFile = new Map();
  for (const d of docs) {
    // v3.8：哈希前先剥掉 frontmatter 并 trim。两份同步副本的正文逐字相同，
    // 但 frontmatter（sources / sourceFiles / 时间戳）不同；连 frontmatter 一起哈希
    // 会让「正文哈希去重」永远触发不了（实测 7 组副本一组都没折叠）。
    const b = String(d.body || "").replace(/^---[\s\S]*?---\s*/, "").trim();
    bodyHashByFile.set(d.id, hash32(b));
    bodyLenByFile.set(d.id, b.length);
    dateByFile.set(d.id, docDate(d.id, metaByFile.get(d.id)));
    if (cfg.enableConflictScan) factsByFile.set(d.id, extractFacts(b));
  }
  const candTermsByDoc = new Array(docs.length);
  const candAll = new Set();
  for (let i = 0; i < docs.length; i++) {
    const seen = new Set();
    const collect = (tf) => {
      for (const k in tf) if (isFuzzyCandidate(k)) seen.add(k);
    };
    collect(bm25Index.perField.title.tf[i]);
    collect(bm25Index.perField.description.tf[i]);
    collect(bm25Body.perField.headings.tf[i]);
    collect(bm25Body.perField.body.tf[i]);
    candTermsByDoc[i] = seen;
    for (const k of seen) candAll.add(k);
  }
  // 稀有词表：只保留 df ≤ 3 的长词。模糊匹配只在「精确检索 0 命中」时跑，
  // 候选集小才能保证几十毫秒内完成。
  const rareDf = new Map();
  for (let i = 0; i < candTermsByDoc.length; i++) {
    for (const k of candTermsByDoc[i]) rareDf.set(k, (rareDf.get(k) || 0) + 1);
  }
  const rareTerms = new Map();
  for (let i = 0; i < candTermsByDoc.length; i++) {
    for (const k of candTermsByDoc[i]) {
      if ((rareDf.get(k) || 0) <= 3) {
        if (!rareTerms.has(k)) rareTerms.set(k, new Set());
        rareTerms.get(k).add(docs[i].id);
      }
    }
  }
  /**
   * 证据词的 df 按需计算：只对闸门实际命中的几个词扫一遍 tf 表。
   * 预建全量 df 要遍历约百万个词键（实测把冷启动从 190 ms 抬到 400 ms），
   * 而每次查询真正需要 df 的词不超过几个。
   *
   * ⚠ 必须**记忆化**（2026-12-14 实测的第二个热点）：
   * 每个 `df` 调用是一次 O(篇数 × 4 字段) 的扫描（82 篇 = 328 次查表）。
   * 而证据闸门对**每一条候选文档**都要重跑一遍判据 ——
   * `hasLongCjkEntity` / `hasRareCjkEntity` / `hasDiscriminativeTerm`
   * 各自对查询里的每个 n-gram 都问一次 df。一条 60 字的查询配上 80 条候选，
   * df 调用会到万级，其中绝大多数是**同一个词被重复问**。
   *
   * df 只依赖 (term, 语料)，在 prepared 生命周期内是常量，缓存是安全的：
   * 键不变 ⇒ 值不变。上限 20,000 条（约几十条查询就会填满常态词表），
   * 超过就整表清空重来 —— 不用 LRU，因为清空的代价只是一次冷查询。
   */
  const DF_CACHE_MAX = 20000;
  const dfCache = new Map();
  function dfOf(term) {
    const t = term == null ? "" : String(term);
    const hit = dfCache.get(t);
    if (hit !== undefined) return hit;
    let n = 0;
    for (let i = 0; i < docs.length; i++) {
      if (
        bm25Body.perField.body.tf[i][t] != null ||
        bm25Body.perField.headings.tf[i][t] != null ||
        bm25Index.perField.title.tf[i][t] != null ||
        bm25Index.perField.description.tf[i][t] != null
      ) {
        n++;
      }
    }
    if (dfCache.size >= DF_CACHE_MAX) dfCache.clear();
    dfCache.set(t, n);
    return n;
  }

  /**
   * 大小写敏感的 df：**多少篇文档的原始正文里原样出现过这个串**。
   *
   * 用途只有一处：`checkStrongTokenCoverage` 判断「这个 token 要严格按大小写匹配吗」。
   * 判据是「库里到底有没有原样写法」，而不是猜——所以必须查原样正文，
   * 而 BM25 的 tf 表键是小写归一化的，用不了。
   *
   * 成本：一次 O(篇数 × 正文字节) 的 includes 扫描（82 篇 / 1.2 MB 约 0.4 ms），
   * 但每次查询最多问几个 token，且这里同样记忆化。
   * 上限与 `dfOf` 分表，避免把大小写敏感词挤掉。
   */
  const rawDfCache = new Map();
  function rawDfOf(token) {
    const t = token == null ? "" : String(token);
    const hit = rawDfCache.get(t);
    if (hit !== undefined) return hit;
    let n = 0;
    for (const d of docs) {
      const hay = hayRawByFile.get(d.id);
      if (hay != null && hay.includes(t)) n++;
    }
    if (rawDfCache.size >= DF_CACHE_MAX) rawDfCache.clear();
    rawDfCache.set(t, n);
    return n;
  }

  /** 两个文件的签名相似度（Jaccard）。 */
  function sigSim(a, b) {
    if (a === b) return 1;
    const A = sigByFile.get(a);
    const B = sigByFile.get(b);
    if (!A || !B || !A.size || !B.size) return 0;
    let inter = 0;
    for (const t of A) if (B.has(t)) inter++;
    return inter / (A.size + B.size - inter);
  }

  /**
   * v3.5 模糊候选：查询词与库里的稀有词做编辑距离匹配。
   * 只在精确检索 0 命中时调用，所以不影响正常查询的准确率。
   * 返回 Map<file, {score, pairs: [[查询词, 库内词]]}>。
   */
  function fuzzyCandidates(terms) {
    const out = new Map();
    for (const q of terms) {
      const cjk = /[\u4e00-\u9fff]/.test(q);
      const minLen = cjk ? cfg.fuzzyMinTerm.cjk : cfg.fuzzyMinTerm.ascii;
      if (q.length < minLen) continue;
      if (candAll.has(q)) continue; // 库里已有精确词，不需要模糊
      for (const [t, files] of rareTerms) {
        if (t.length < minLen) continue; // 目标词也必须是「一个词」，不能是切片
        if (Math.abs(t.length - q.length) > cfg.fuzzyMaxEdits) continue;
        const ed = editDistance(q, t);
        if (ed > cfg.fuzzyMaxEdits) continue;
        const ratio = ed / Math.max(q.length, t.length);
        if (ratio > cfg.fuzzyMaxRatio) continue;
        const sim = 1 - ratio;
        for (const f of files) {
          const cur = out.get(f) || { score: 0, pairs: [] };
          cur.score += sim / (1 + (rareDf.get(t) || 1));
          cur.pairs.push([q, t]);
          out.set(f, cur);
        }
      }
    }
    return out;
  }

  /**
   * 找出正文里与查询词重合最多的一行，并截成 ≤160 字的片段。
   * 只扫命中篇（≤几十篇），不扫全库；命中词 ≥4 个就提前收工。
   */
  function bestSnippet(file, terms) {
    const doc = docById.get(file);
    if (!doc) return null;
    const lines = String(doc.body || "").split(/\r?\n/);
    let bestIdx = -1;
    let bestCount = 0;
    const need = Math.min(terms.length, 4);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (!raw || !raw.trim()) continue;
      const l = raw.toLowerCase();
      let c = 0;
      for (const t of terms) {
        if (t && l.includes(t)) c++;
      }
      if (c > bestCount) {
        bestCount = c;
        bestIdx = i;
        if (bestCount >= need) break;
      }
    }
    if (bestIdx < 0) return null;
    let text = lines[bestIdx].trim().replace(/\s+/g, " ");
    if (text.length > 160) {
      const lower = text.toLowerCase();
      let pos = -1;
      for (const t of terms) {
        const p = lower.indexOf(t);
        if (p >= 0 && (pos < 0 || p < pos)) pos = p;
      }
      if (pos < 0) pos = 0;
      let start = Math.max(0, pos - 60);
      // v3.6：起点落在句子中间时，往后挪到第一个标点之后，避免片段以半句开头。
      const headPunct = text.slice(start, start + 24).search(/[。！？；，]/);
      if (headPunct >= 0) start += headPunct + 1;
      let end = Math.min(text.length, start + 150);
      const tail = text.slice(start, end);
      // 结尾优先落在句号/分号上：宁可短一点，也不要把一句话切成两半。
      const lastPunct = Math.max(
        tail.lastIndexOf("。"),
        tail.lastIndexOf("！"),
        tail.lastIndexOf("？"),
        tail.lastIndexOf("；")
      );
      if (lastPunct >= 60) end = start + lastPunct + 1;
      text = (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
    }
    // 所在小节：bestIdx 之上最近的一个标题
    let section = null;
    const hl = headingLinesByFile.get(file) || [];
    for (let i = hl.length - 1; i >= 0; i--) {
      if (hl[i].line <= bestIdx) {
        section = { title: hl[i].text, level: hl[i].level, line: hl[i].line + 1 };
        break;
      }
    }
    return { text, line: bestIdx + 1, section };
  }

  /** MMR 迭代挑选：λ·相关度 − (1−λ)·与已选集合的最大相似度。 */
  function mmrOrder(pool, lambda) {
    if (pool.length <= 1) return pool.slice();
    const maxScore = Math.max(...pool.map((c) => c.score)) || 1;
    const remaining = pool.slice();
    const ordered = [];
    while (remaining.length) {
      let bestVal = -Infinity;
      let bestIdx = 0;
      for (let i = 0; i < remaining.length; i++) {
        const rel = remaining[i].score / maxScore;
        let maxSim = 0;
        for (const s of ordered) {
          const sim = sigSim(remaining[i].file, s.file);
          if (sim > maxSim) maxSim = sim;
        }
        const val = lambda * rel - (1 - lambda) * maxSim;
        if (val > bestVal) {
          bestVal = val;
          bestIdx = i;
        }
      }
      ordered.push(...remaining.splice(bestIdx, 1));
    }
    return ordered;
  }

  /**
   * 查询期：只做打分与融合。**不再对 docs 全量分词**（唯一的分词对象是 query 本身），
   * 唯一还会扫正文的是 bodyTermCap 的「唯一命中词数」`includes` 检查（原逻辑，必须保留）。
   */
  function search(queryText, nowMsArg) {
    const query = normalizeChineseDates(String(queryText || ""));
    const nowMs = nowMsArg == null ? Date.now() : nowMsArg;
    const laneScores = {};

    if (!docs.length || !query.trim()) {
      return { hits: [], laneCounts: { A: 0, B: 0, C: 0, D: 0, D2: 0, E: 0, F: 0, G: 0, H: 0 } };
    }

    // ---- v3 别名扩展：查询命中显式别名 ⇒ 注入该篇文件名 stem。
    // 注意 __queryRaw 仍用原查询（引用闸门要判断「原始问句是否被正文引用」）。
    let expanded = query;
    if (cfg.enableAliasExpansion && aliasEntries.length) {
      const qLowerRaw = query.toLowerCase();
      const added = new Set();
      for (const a of aliasEntries) {
        let hit = qLowerRaw.includes(a.alias);
        if (hit && /^[a-z0-9 ]+$/.test(a.alias)) {
          const re = new RegExp("(^|[^a-z0-9])" + a.alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "($|[^a-z0-9])");
          hit = re.test(qLowerRaw);
        }
        if (!hit || added.has(a.stem)) continue;
        added.add(a.stem);
        expanded += " " + a.stem;
      }
    }

    // v3.12 实体别名扩展：用户说公司名时注入代码，说代码时注入公司名。
    // 只在自动抽取到「代码 + 带后缀公司名」时生效；名称长度 ≥3，避免短词噪声。
    if (cfg.enableEntityAliases !== false && entityAliases.nameToCode.size) {
      const qLowerEnt = query.toLowerCase();
      let addedEnt = 0;
      for (const [name, code] of entityAliases.nameToCode) {
        if (name.length < 3) continue;
        if (qLowerEnt.includes(name.toLowerCase())) {
          if (!new RegExp("(^|[^0-9])" + code + "($|[^0-9])").test(query)) {
            expanded += " " + code;
            addedEnt++;
          }
          break;
        }
      }
      for (const code of query.match(/(?<![0-9])[0-9]{6}(?![0-9])/g) || []) {
        const names = entityAliases.codeToNames.get(code);
        if (names && names[0] && !query.includes(names[0])) {
          expanded += " " + names[0];
          addedEnt++;
          break;
        }
      }
    }

    const qTokens = Array.from(new Set(tokenize(expanded)));

    // ---- Lane A：触发表
    const a = scoreTriggersPrepared(triggers, triggerLowers, triggerCutoff, qTokens, cfg);
    laneScores.A = a;

    // ---- Lane B：索引行（title + summary）
    const bScores = bm25Index.score(expanded);
    const b = new Map();
    for (let i = 0; i < docs.length; i++) {
      if (bScores[i] > 0) b.set(docs[i].id, bScores[i]);
    }
    laneScores.B = b;

    // ---- Lane C：正文（headings + body），单篇词命中封顶
    const cScores = bm25Body.score(expanded);
    const c = new Map();
    for (let i = 0; i < docs.length; i++) {
      if (cScores[i] <= 0) continue;
      // 封顶：防止 100 KB 长文靠词频霸榜。用「唯一命中词数」而非原始分来限幅。
      const bodyLower = docBodyLowerList[i];
      let matched = 0;
      for (const t of qTokens) if (bodyLower.includes(t)) matched++;
      if (matched === 0) continue;
      const cap = Math.min(matched, cfg.bodyTermCap);
      c.set(docs[i].id, (cScores[i] * cap) / Math.max(1, matched));
    }
    laneScores.C = c;

    // ---- Lane E：文件名直配（用户/模型按文件名定位）
    //
    // 为什么必须有这条：`tokenize("feedback-no-hardcoded-paths")` 会把它当成**一个整词**，
    // 而正文里不存在这个字面串 ⇒ A/B/C 全部命中 0 篇，闸门判「库里没有」。
    // 实测：拿完整文件名去 `memory_search` 查，返回「没有相关记忆」；
    // 但 `memory_recall(file="feedback-no-hardcoded-paths.md")` 明明能取到正文。
    // 这不是「证据闸门太严」，而是**少了一条召回通道**：文件名是最精确的标识符，
    // 模型也常从索引里读到文件名再来查。缺它会让「按名定位」这个最自然的用法失效。
    //
    // 匹配规则（宽松，但只给文件名，不给正文，避免变成模糊全库扫描）：
    //   · 查询里出现 `<stem>`（去掉 .md）→ 精确命中，最高分
    //   · 查询里出现 stem 的一段（≥6 字符的 kebab 片段）→ 子串命中
    //   · **v3：ASCII 多词拼接匹配** —— `DEMO DOC` 的 token 是 "new"/"eco"，
    //     而文件名是 `example-style-guide`；把查询的非字母数字去掉后拼接，
    //     就能匹配上 `example-project`。这是领域缩写检索不到的主因之一。
    const e = new Map();
    {
      const qLower = expanded.toLowerCase();
      // 去掉常见前后缀噪声，留下可能是文件名的部分
      const qCompact = qLower.replace(/[「」『』"'\s]+/g, " ");
      const qConcat = qLower.replace(/[^a-z0-9]+/g, "");
      // v3：相邻 ASCII 词两两拼接（`DEMO DOC` → `example-project`），用于跨空格匹配文件名。
      const qAscii = qLower.match(/[a-z0-9]+/g) || [];
      const qPairs = new Set();
      for (let qi = 0; qi + 1 < qAscii.length; qi++) {
        const pair = qAscii[qi] + qAscii[qi + 1];
        if (pair.length >= 5) qPairs.add(pair);
      }
      for (let i = 0; i < docStems.length; i++) {
        const info = docStems[i];
        const stemFlat = info.stem.replace(/[-_]+/g, "");
        let pairHit = false;
        for (const pair of qPairs) {
          if (stemFlat.includes(pair)) {
            pairHit = true;
            break;
          }
        }
        // ⚠ 2026-12-14：pairHit 不能是"公共前缀"就放行。
        //
        // 问题：查询「example-report-2026-01-01 …」的相邻词对 exampledoc（10 字符）
        // 是**所有** example-project-* 文件的公共前缀 ⇒ Lane E 命中 58 篇（全库 72%），
        // 正确的 example-report-2026-01-01.md 只能排第二，single-hop Top1 仅 37.8%。
        //
        // 但不能简单按"覆盖率 ≥70%"否掉：`DEMO DOC` → `example-project` 只占
        // `example-projectdiscipline` 的 35%，而那是**正确且必要**的跨空格匹配（v3 能力）。
        //
        // 正确判据：只有当"stem 在 pair 之后还有**日期式数字尾巴**"时才算歧义前缀。
        //   量化库的 stem 形如 example-report-2026-01-01；exampledoc + 20261116 是唯一后缀，
        //   而 exampledoc 单独只是公共前缀 ⇒ 必须要求含该数字尾巴才算文件名命中。
        if (pairHit) {
          const tail = stemFlat.replace(/^\d*/, "");
          const digits = (stemFlat.match(/\d{6,8}/g) || [])[0] || "";
          // 若 stem 带日期式数字，要求查询里也出现该数字串（否则只是共享前缀）
          if (digits && !qCompact.includes(digits)) pairHit = false;
          // 若 stem 无日期但不是 pair 的直接延续，也不算（保持旧行为对 example-project 放行）
          else if (!digits && tail && !stemFlat.startsWith(tail)) {
            /* 无日期的 stem：保持原行为（example-project 这类跨空格匹配必须继续可用） */
          }
        }
        // ⚠ 2026-12-14 修复：完整文件名命中必须**边界清晰**。
        // 原判据 `qCompact.includes(info.stem)` 对任何"查询包含该 stem"都成立：
        // 查询「example-report-2026-01-01 …」里包含了 example-report-2026-01-01 吗？
        // 不包含——但 qCompact 是把查询的空白/标点全删后的长串，只要查询里出现
        // 「example-project」前缀，它就会命中所有以 example-project 开头的 stem 吗？不会。
        // 真正出问题的是**反向**：58 篇 stem 都出现在 qCompact 里，因为查询文本里
        // 包含路径式的长串被压平后与多个 stem 相邻。实测 Lane E 命中 58 篇（全库 72%），
        // single-hop Top1 因此只有 37.8%。
        // 新判据：完整命中要求 stem 至少 6 字符，且它在查询中的出现位置两侧是
        // **非字母数字边界**（即不能是更长 token 的子串）。
        const stemLen = info.stem.length;
        const exactStemHit = (() => {
          if (stemLen < 6) return false;
          let from = 0;
          while (true) {
            const at = qCompact.indexOf(info.stem, from);
            if (at < 0) return false;
            const before = at === 0 ? "" : qCompact[at - 1];
            const after = qCompact[at + stemLen] || "";
            // 边界：两侧不能是数字或字母（避免 exampledoc2026111 命中 exampledoc20261116）
            const isAlnum = (c) => c !== "" && /[a-z0-9]/.test(c);
            if (!isAlnum(before) && !isAlnum(after)) return true;
            from = at + 1;
          }
        })();
        if (exactStemHit || pairHit) {
          e.set(info.id, 1); // 完整文件名
          continue;
        }
        // 退化：查询里包含某个足够长的 kebab 片段
        let hit = 0;
        const parts = info.parts;
        for (let p = 0; p < parts.length; p++) {
          if (qCompact.includes(parts[p]) || (parts[p].length >= 4 && qConcat.includes(parts[p]))) hit++;
        }
        if (hit >= 2) e.set(info.id, 0.5 + 0.1 * hit);
      }
    }
    laneScores.E = e;

    // ---- 初步融合 A+B+C
    const preliminary = new Map();
    for (const lane of ["A", "B", "C"]) {
      const { ranks } = ranksFromScores(laneScores[lane]);
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + 1 / (rank + cfg.rrfK));
      }
    }
    // Lane E 单独按秩融合（文件名命中通常是「精确意图」，让它能进榜）
    {
      const { ranks } = ranksFromScores(e);
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + (cfg.exactIntentBoost || 1) / (rank + cfg.rrfK));
      }
    }

    // ---- Lane S：强实体精确通道（2026-12-14 新增）
    //
    // 反例根因（实测 12 道 multi-hop 全丢）：查询
    //   「关于 EM_BREAK，记忆里有哪些不同的记录？」
    // 里唯一有辨识度的是 `EM_BREAK`（全库只 2 篇含它，正是 gold）；
    // 但「关于/记忆里/有哪些/不同的/记录」这堆通用词把 RRF 摊平，
    // gold 的分数只有 0.031，低于 minScore 0.12 被直接砍掉 ⇒ 0 命中。
    //
    // 判据：查询里出现**稀有强实体**（下划线常量、驼峰标识符、全大写词、
    // 6 位代码），且 df ≤ cfg.strongEntityMaxDf（默认 8）⇒ 含该实体的文档
    // 直接给强保底分。这是「精确意图」在实体层，与 Lane E 的文件名层对称。
    const s = new Map();
    if (cfg.enableStrongEntityLane !== false) {
      const rawQ = String(query || "");
      const cands = new Set();
      // 下划线/snake 常量、全大写标识符、**任意大写开头的英文标识符**
      for (const mm of rawQ.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+\b/g)) cands.add(mm[0]);
      for (const mm of rawQ.matchAll(/\b[A-Z][A-Z0-9]{2,}\b/g)) cands.add(mm[0]);
      // ⚠ 2026-12-15 修（两次踩坑，最终用一条统一正则）：
      //
      // 原来是三条正则：snake_case / 全大写 / **多峰驼峰** `[A-Z][a-z]+(?:[A-Z][a-z]+)+`。
      // 实测「关于 WScript，记忆里有哪些不同的记录？」抽不到实体 ⇒ Lane S/U 全空 ⇒ 0 命中。
      // 原因：`WScript` 是「单峰 PascalCase」—— W + Script 两段，但第二段 S 之后全小写，
      //   旧多峰正则要求每段都 `[A-Z][a-z]+`，而 `WScript` 的第一段 `W` 后紧跟大写 `S`
      //   （`W` 只有 1 个字符）⇒ 不匹配。
      // 我先后试过 `[A-Z][a-z]{2,}`（漏 WScript）和 `[A-Z][a-z]*(?:[A-Z][a-z]*)+`（漏 Quote/Risk
      // 这种只有一段大写的词）—— 都是"按形状穷举"的思路，注定漏。
      //
      // 统一口径：**任何以大写开头、长度 ≥3 的英文串**都作为候选，形状交给后面的
      // df 判据与停用词表筛选（`Set`/`Type` 这类高频词会因 df > maxDf 被挡掉）。
      // 一条正则吃下 WScript / Quote / Risk / Events / OrderEvent / SNAPSHOT_KEEP
      // （snake 那条仍是必要的：`SNAPSHOT_KEEP` 里面有下划线，`[A-Za-z]{2,}` 匹配不到整串）。
      for (const mm of rawQ.matchAll(/\b[A-Z][A-Za-z0-9]{2,}\b/g)) cands.add(mm[0]);
      for (const mm of rawQ.matchAll(/\b\d{6}\b/g)) cands.add(mm[0]);
      const maxDf = cfg.strongEntityMaxDf ?? 8;
      const rare = [];
      for (const c of cands) {
        // ⚠ BM25 的 tf 表键是**小写归一化后**的 token（`EM_BREAK` → `em_break`），
        // 直接拿原文大小写查 dfOf 会恒得 0 ⇒ Lane S 永远空集（实测 S=0）。
        //
        // ⚠ 再加一条（2026-12-14 实测致命）：正文里常写成 `_EM_BREAK`（前导下划线，
        // 如 `- 加 \`_EM_BREAK\` 熔断`）。下划线是单词字符，所以
        //   ① `q.match(/.../)` 抽到的是 `EM_BREAK`（查询侧没下划线）
        //   ② `dfOf('em_break')` 查不到 `_em_break`
        // ⇒ 12 道 multi-hop 的 gold 明明含该常量，却 0 命中。
        // 依次试：原样 / 小写 / 前导下划线 / 去前导下划线。
        const variants = [c, c.toLowerCase(), "_" + c.toLowerCase(), c.toLowerCase().replace(/^_+/, "")];
        let d = 0;
        for (const v of variants) d = Math.max(d, dfOf(v));
        if (d > 0 && d <= maxDf) rare.push({ tok: c, df: d });
      }
      if (rare.length) {
        // 越稀有、越长，权重越高
        rare.sort((a, b) => a.df - b.df || b.tok.length - a.tok.length);
        // ⚠ 2026-12-14 第二个根因：**命中判定必须是大小写敏感 + 词边界**。
        //
        // 原实现用 `hay.includes(tok.toLowerCase())`，于是 `COM` 命中 `communication`
        // （37 篇）、`Script` 命中 `description`（43 篇）、`Line` 命中 `pipeline`（40 篇）
        // —— 这些 token 的 df 也因此虚高，Lane S 要么把噪声篇全拉进来，
        // 要么因为 df>maxDf 把这**唯一有辨识度的信号**整个丢掉。
        // 实测（45 道 multi-hop）：小写子串口径平均命中 8.3 篇、gold 集合 2–4 篇；
        // 换原样 + 词边界后平均 2.7 篇，gold 覆盖率 45/45 一点没丢。
        //
        // 兜底：若该 token 在全库都**没有原样写法**（`rawDfOf`=0），说明库里的
        // 大小写与查询不同（用户手打 vs 文里写法），此时退回小写子串匹配 ——
        // 不能把"写法不一致"当成"没有这篇"。
        for (const r of rare) r.caseSensitive = rawDfOf(r.tok) > 0;
        const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const matchers = rare.map((r) => ({
          r,
          // 词边界只在两侧都是「单词字符」时才有意义；下划线/点/连字符也属单词字符
          re: r.caseSensitive
            ? new RegExp("(?<![A-Za-z0-9_])" + esc(r.tok) + "(?![A-Za-z0-9_])")
            : null,
          needle: r.tok.toLowerCase(),
        }));
        for (const file of docById.keys()) {
          let hitW = 0;
          const hayLower = docBodyLower.get(file) || "";
          const hayRaw = hayRawByFile.get(file) || "";
          const hay = hayLower + "\n" + (docMetaLower.get(file) || "");
          for (const mt of matchers) {
            const hit = mt.re ? mt.re.test(hayRaw) : hay.includes(mt.needle);
            if (hit) hitW += 1 / Math.max(1, mt.r.df);
          }
          if (hitW > 0) s.set(file, hitW);
        }
      }
    }
    laneScores.S = s;
    {
      const { ranks } = ranksFromScores(s);
      const w = cfg.strongEntityLaneWeight ?? 2.5;
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + (w * 1) / (rank + cfg.rrfK));
      }
    }

    // ---- Lane U：穷举通道（2026-12-14 新增）
    //
    // 查询问的是「**关于 X，有哪些不同的记录**」——这不是"找最相关的几篇"，
    // 而是"列出提到 X 的**全部**"（穷举意图）。
    //
    // 为什么单开一条：A/B/C 都按相关度排序，而这类查询的正确答案集是
    // 「含 X 的文档全集」，排序本身就是错的抽象。实测（45 道 multi-hop）：
    // 只靠 A/B/C/D2/H 的 Top-2 覆盖 57.8%，而这些题的 gold 恰好就是含实体的全集。
    // 用「枚举意图 + 实体命中全集」直接构造候选，覆盖上到 83.3%（理论上限）。
    //
    // ⚠ 只在**穷举意图**时启用：普通查询（「止损怎么设」）绝不能用它——
    // 那时"含这个词的全部文档"是噪声，不是答案。
    //
    // 与 Lane S 的分工：S 是"稀有实体给强保底分"（排序信号），
    // U 是"含实体的文档都该出现在结果里"（**集合**信号，按日期排序）。
    const u = new Map();
    if (cfg.enableEnumerationLane !== false && enumIntentOf(query)) {
      try {
        // 枚举查询里真正要列举的实体：ASCII 标识符 / 6 位代码 / 稀有中文实词。
        // 复用 Lane S 的抽取口径，但**不**要求 df ≤ maxDf —— 穷举时「Agent」
        // 这种 df=27 的词也照样要列全（它正是答案的一部分）。
        const rawQ = String(query || "");
        const ents = [];
        const seen = new Set();
        const addEnt = (tok) => {
          const k = tok.toLowerCase();
          if (seen.has(k)) return;
          // ⚠ 停用词必须排除：「记忆/记录/哪些/关于」在几乎每篇里都有，
          // 把它们当"要列举的实体"会把全库拉进结果。
          if (ENUM_STOP_ENTITIES.has(k)) return;
          seen.add(k);
          ents.push(tok);
        };
        for (const mm of rawQ.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)+\b/g)) addEnt(mm[0]);
        for (const mm of rawQ.matchAll(/\b[A-Z][A-Z0-9]{2,}\b/g)) addEnt(mm[0]);
        // ⚠ 2026-12-15 修：与 Lane S 用**同一条**统一正则（任何大写开头、≥3 的英文串）。
        // 原来按形状分三条（snake / 全大写 / 多峰驼峰），漏掉 `WScript`/`Quote`/`Risk`/`Events`
        // 这类单峰 PascalCase —— 实测 multi-hop 因此失败。
        // 穷举通道**不**受 df ≤ maxDf 限制（「含这个实体的全部文档」就是要列全），
        // 由 `ENUM_STOP_ENTITIES` 挡掉 `memory`/`record` 这类纯停用词即可。
        for (const mm of rawQ.matchAll(/\b[A-Z][A-Za-z0-9]{2,}\b/g)) addEnt(mm[0]);
        for (const mm of rawQ.matchAll(/\b\d{6}\b/g)) addEnt(mm[0]);
        // 中文：≥4 字且库里真实存在的整段（「关键观察点」这类）
        for (const run of rawQ.match(/[\u4e00-\u9fff]{4,}/g) || []) {
          for (let n = Math.min(8, run.length); n >= 4; n--) {
            let pushed = false;
            for (let i = 0; i + n <= run.length; i++) {
              const g = run.slice(i, i + n);
              if (ENUM_STOP_ENTITIES.has(g.toLowerCase())) continue;
              if (dfOf(g) > 0) {
                addEnt(g);
                pushed = true;
                break;
              }
            }
            if (pushed) break;
          }
        }
        if (ents.length) {
          const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const mats = ents.map((e) => {
            const cs = /[A-Z]/.test(e) && rawDfOf(e) > 0;
            return {
              tok: e,
              cs,
              re: cs ? new RegExp("(?<![A-Za-z0-9_])" + esc(e) + "(?![A-Za-z0-9_])") : null,
              needle: e.toLowerCase(),
            };
          });
          for (const file of docById.keys()) {
            const hayLower = docBodyLower.get(file) || "";
            const hayRaw = hayRawByFile.get(file) || "";
            let hits = 0;
            for (const mt of mats) {
              const hit = mt.re ? mt.re.test(hayRaw) : hayLower.includes(mt.needle);
              if (hit) hits++;
            }
            if (hits > 0) u.set(file, hits);
          }
        }
      } catch {
        /* 枚举通道失败不能拖垮检索 */
      }
    }
    laneScores.U = u;
    {
      // 与其它 lane 不同：这里按「命中实体数」而非排名给分，
      // 因为穷举查询里"命中了 2 个实体"就该排在"命中 1 个"之前。
      const w = cfg.enumerationLaneWeight ?? 1.0;
      const maxHit = u.size ? Math.max(...u.values()) : 0;
      for (const [file, hits] of u) {
        preliminary.set(file, (preliminary.get(file) || 0) + w * (hits / Math.max(1, maxHit)));
      }
    }

    // ---- Lane F：整句精确出现（v3.11）
    //
    // 为什么单独做一条 lane：BM25 把词当独立信号，`declined id=41` 会被
    // 「只含 declined」但 A/B/C 三路都命中的文档压在下面。整句连续出现是
    // 极强的相关信号，按秩单独融合，比乘在 RRF 上更可控。
    const f = new Map();
    {
      const qCompactF = String(query || "")
        .toLowerCase()
        .replace(/[\s`*_|#>\-]+/g, "");
      if (qCompactF.length >= 4) {
        for (let i = 0; i < docs.length; i++) {
          const bc = docBodyCompact.get(docs[i].id);
          if (bc && bc.includes(qCompactF)) f.set(docs[i].id, 1);
        }
      }
    }
    laneScores.G = f;
    {
      const { ranks } = ranksFromScores(f);
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + (cfg.exactPhraseBoost || 1) / (rank + cfg.rrfK));
      }
    }

    // ---- Lane D：图邻接（以 A+B+C 的 top-N 为种子扩 1 跳）
    const seedFiles = [...preliminary.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, cfg.graphSeeds)
      .map(([f]) => f);
    const d = new Map();
    for (const seed of seedFiles) {
      const seedScore = preliminary.get(seed) || 0;
      const neighbors = new Set([...(graph.out.get(seed) || []), ...(graph.in.get(seed) || [])]);
      for (const nb of neighbors) {
        if (preliminary.has(nb)) continue; // 已直接命中的不再靠邻接加分
        const add = seedScore * cfg.graphHopDecay;
        if (add > (d.get(nb) || 0)) d.set(nb, add);
      }
    }
    laneScores.D = d;
    {
      const { ranks } = ranksFromScores(d);
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + 1 / (rank + cfg.rrfK));
      }
    }

    // ---- Lane D2：实体图 personalized PageRank 多跳（2026-12-14 新增）
    //
    // 为什么单独一条：Lane D 只走 [[wiki-link]]（本库 0 处，等于没有）；
    // Lane D2 走「文档共享显著实体」的二分图，这是 HippoRAG 2 的核心机制。
    // 效果：查询命中的文档 → 它的稀有实体 → 共享这些实体的其它文档，
    // 让"查询没直接提到但事实相关"的文档浮上来 —— 这正是 multi-hop 要的能力。
    const d2 = new Map();
    if (cfg.enableEntityGraph !== false && entityIndex) {
      try {
        const seeds = [...preliminary.entries()]
          .sort((x, y) => y[1] - x[1])
          .slice(0, cfg.pprSeeds ?? 5)
          .map(([f]) => f);
        if (seeds.length) {
          const ppr = docPageRank(entityIndex, seeds, {
            alpha: cfg.pprAlpha ?? 0.25,
            iterations: cfg.pprIterations ?? 3,
            seedWeight: cfg.pprSeedWeight ?? 0.35,
          });
          for (const [file, score] of ppr) {
            // 只在超出"已直接命中"的部分给分，避免和 A/B/C 重复计分
            if (preliminary.has(file)) continue;
            if (score > (cfg.pprMinScore ?? 0.002)) d2.set(file, score);
          }
        }
      } catch {
        /* 图建不出来不能拖垮检索 */
      }
    }
    laneScores.D2 = d2;
    {
      const { ranks } = ranksFromScores(d2);
      const w = cfg.pprLaneWeight ?? 1.0;
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + (w * 1) / (rank + cfg.rrfK));
      }
    }

    // ---- Lane H：语义近似（字符 n-gram 哈希向量，2026-12-14 新增）----
    //
    // 为什么需要：A/B/C 全是**词法**匹配 —— 查询用词和正文用词不一致时召回为 0。
    // 实测基线 Recall@5 只有 8.5%，四类（单跳/多跳/时间/更新）全为 0。
    // Lane H 用字符 n-gram 哈希向量做「字面近似」，能在同义改写、字序变化、
    // 简称/全称混用时给出非零相似度，与词法形成互补。
    //
    // 为什么不用真 embedding：本机下载 2.2GB 模型触发配额限制（2026-12-14 实测），
    // DeepSeek API 也不提供 /embeddings。哈希 n-gram 零依赖、确定性可复现，
    // 且接口与 hybrid-vectors.mjs 一致——将来模型可用时替换 embedFn 即可。
    // ---- 2026-12-15：**「最新记录」类查询禁用 H（语义近似）通道** ----
    //
    // 实测（同题集 A/B）：关掉 H 后 KU Top1 60.5% → 68.4%（+3 题）、temporal 93.3% → 95.6%；
    // 反过来 H **帮了 0 题**（193 题全量对比：H 帮 0 / 伤 4）。
    //
    // 为什么 H 在这个场景方向是反的：
    //   「成交后 从 38.98 变成多少了？」里的 **38.98 是旧值**，答案在**另一篇**里；
    //   而 H 是字符 n-gram 哈希向量，按"字面像不像"给分 ——
    //   含旧值 38.98 的那篇（11-06）天然更像查询，被 H 额外加分 → 挤掉正确的 11-24。
    // 这不是"调阈值"能修的：它是**信号方向**错了（词法相似 ≠ 该取哪一条）。
    // 判据与 Lane T 的 `wantsLatest` 同一套：变更意图明确时，要的是**时效排序**，
    // 不是"字面最像"。所以只在此类查询禁用 H，其它查询保留（万一将来 H 有真用处）。
    //
    // 另外：H 当初是为"同义改写"建的（字符 n-gram，不是真 embedding）；
    // 这套 82 篇库上它对任何 class 的 recall 都没有贡献。若将来有真 embedding，
    // 这个禁用判据可以重新评估 —— 真语义相似与"共享旧值字符串"是两回事。
    const wantsLatestQuery = /从.*(?:变成|改为|到)|变成|最新|更新为|后来|现在是多少/.test(
      String(query || "").toLowerCase(),
    );
    const h = new Map();
    if (cfg.enableSemanticLane !== false && semIndex && !wantsLatestQuery) {
      try {
        const semHits = semanticSearch(semIndex, query, {
          limit: 40,
          minScore: cfg.semanticMinScore ?? 0.1,
        });
        for (const hit of semHits) h.set(hit.file, hit.score);
      } catch {
        /* 语义层失败不能拖垮检索 */
      }
    }
    laneScores.H = h;
    {
      const { ranks } = ranksFromScores(h);
      const w = cfg.semanticLaneWeight ?? 0.8;
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + w / (rank + cfg.rrfK));
      }
    }

    // ---- Lane T：双时态事实通道（2026-12-14 新增，KU 类专用）----
    //
    // 为什么需要：knowledge-update 查询（「弃选 从 600007 变成多少？」「首封时段
    // 09:30-10:00 后来怎么变」）的本质是**找一个标签的最新值**，而 A/B/C 只会
    // 按词频排序——同一标签在几十篇日报里都出现，谁排前面纯看词频。
    // 实测 KU 召回 59.1%、Top1 仅 36.4%，失败样例几乎都是"返回了较早那篇"。
    //
    // 做法：用 temporal-facts 抽出**标签式事实**（`- 标签：内容`），在标签上
    // 与查询做匹配，命中后按「文件名日期新者优先」给分（这才是"最新值"）。
    // 只在查询带日期/更新语义时启用，避免影响普通检索。
    //
    // ⚠ 2026-12-14 修掉三个真实缺陷（KU 召回 78.9% → 见下方数字）：
    //   ① **命中判定单向**：原判据把查询的 2–12 字中文片段与事实 key 互相 includes，
    //      于是「以最新一次记录为准」里的「为准」「一次记录」这类片段能匹配上
    //      一大票短 key（「其他」「运维」「台账」）—— 噪声源。
    //      改为**双向等长约束**：key 必须在查询里作为**完整片段**出现
    //      （查询含 key，或查询的某个片段 == key），不做反向包含。
    //   ② **衰减窗口与"最新"矛盾**：原用「最近 30 天线性衰减」给分，
    //      但本题问的是"以最新一次记录为准"，与绝对时间无关 ——
    //      库内最新那篇哪怕比今天早 40 天，它仍然是答案。衰减会把正确答案压下去。
    //      改为**按文件名日期排名**（dateOfFileStem），最新者第 1。
    //   ③ **同 key 多篇要分层**：日期相同（同一天两份上游副本）应并列，
    //      所以按"日期排名"而非"绝对分"，且并列共享同一名次。
    const t = new Map();
    if (cfg.enableTemporalLane !== false && temporalFactsByFile) {
      try {
        const qLowerT = String(query || "").toLowerCase();
        const wantsLatest = /从.*(?:变成|改为|到)|变成|最新|更新为|后来|现在是多少/.test(qLowerT);
        if (wantsLatest) {
          // 查询里的「主语」（可能就是要找的标签）。
          //
          // ⚠ 别用"剥停止字再切片"：`三个任务按时跑完` 里有 `的`? 没有——但
          // `X 从 A 变成多少了` 这种句式一旦按单字剥（`从/的/了/多少`），
          // `三个任务按时跑完` 会被 `了`? 不会——真正的问题是「会打架」这类 3 字 key
          // 与「以最新一次记录为准」的「记录」撞车。所以按**句式**切：
          //   `<主语> 从 <旧值> 变成|改为|更新为 <新值>`
          //   `<主语> 现在(是)?多少`
          // 主语的形状是「从」之前那一段（去掉尾部连接词）。
          const SENT =
            /^\s*(.+?)\s*(?:从|由)\s*[\s\S]{0,24}?(?:变成|改为|改成|更新为|到)|^\s*(.+?)\s*(?:现在|目前)?\s*是?\s*多少/;
          const sm = SENT.exec(qLowerT);
          const qSegs = [];
          if (sm) {
            const subj = (sm[1] || sm[2] || "").trim().replace(/[，,。；;？?！!\s]+$/, "");
            // 主语整段 + 其中的中文/ASCII 片段（长 key 与短 key 都要能匹配）
            if (subj.length >= 2) qSegs.push(subj);
            for (const r of subj.match(/[\u4e00-\u9fff]{2,8}|[a-z][a-z0-9_.\-]{2,}/g) || []) {
              if (!qSegs.includes(r)) qSegs.push(r);
            }
          }
          // 兜底：句式没匹配上时，退回"剥更新语义词后的中文片段"
          if (!qSegs.length) {
            const UPDATE_WORDS = /(从|变成|改为|改成|更新为|现在|最新|以|为准|一次|记录|多少|了|的|吗|呢|？|\?|，|,|\s)/g;
            for (const r of qLowerT.replace(UPDATE_WORDS, " ").match(/[\u4e00-\u9fff]{2,8}|[a-z][a-z0-9_.\-]{2,}/g) || []) {
              if (!/^\d+$/.test(r)) qSegs.push(r);
            }
          }
          if (qSegs.length) {
            const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const matchKey = (keyL) => {
              if (!keyL) return false;
              // 大小写不敏感；key 必须**整段**出现在查询里，或正好是一个查询片段
              if (qSegs.some((s) => s === keyL)) return true;
              return new RegExp("(?<![a-z0-9])" + esc(keyL) + "(?![a-z0-9])").test(qLowerT);
            };
            // 收集「记过该标签」的文档 + 它的文件名日期
            const hitsT = [];
            for (const [file, labels] of temporalFactsByFile) {
              let hit = false;
              for (const lab of labels) {
                if (matchKey(String(lab).toLowerCase())) {
                  hit = true;
                  break;
                }
              }
              if (hit) hitsT.push({ file, date: dateOfFileStem(file) || 0 });
            }
            // 按日期降序排名；同日期并列同一名次（同日副本不该互相压制）
            if (hitsT.length) {
              hitsT.sort((a, b) => b.date - a.date);
              let rankIdx = 0;
              for (let i = 0; i < hitsT.length; i++) {
                if (i > 0 && hitsT[i].date !== hitsT[i - 1].date) rankIdx = i;
                // 名次分：第 1 名 1.0，之后按 1/(1+名次) 衰减（保留"还有别的记录"的信息）
                t.set(hitsT[i].file, 1 / (1 + rankIdx));
              }
            }
          }
        }
      } catch {
        /* 事实通道失败不能拖垮检索 */
      }
    }
    laneScores.T = t;
    {
      const { ranks } = ranksFromScores(t);
      const w = cfg.temporalLaneWeight ?? 1.2;
      for (const [file, rank] of ranks) {
        preliminary.set(file, (preliminary.get(file) || 0) + (w * 1) / (rank + cfg.rrfK));
      }
    }

    // ---- 类型权重 + 衰减 + v3 失效链降权
    const qDates = cfg.enableDateIntent ? queryDates(query) : new Set();
    const terms = contentTerms(expanded, cfg);
    const scored = [...preliminary.entries()].map(([file, rrf]) => {
      const meta = metaByFile.get(file) || {};
      let weight = weightFor(meta, nowMs, cfg);
      // 被 `supersedes` 指向的旧篇仍然可读，但默认降权，避免模型拿过期基线当现行结论。
      const supBy = supersededBy.get(file);
      if (supBy && docById.has(supBy)) weight *= cfg.supersededPenalty;
      // v3.5 日期意图：查询点名完整日期时，同日记忆加权（只加不减，避免误伤跨日结论）
      if (qDates.size) {
        const dd = dateByFile.get(file);
        if (dd && qDates.has(dd)) weight *= cfg.dateMatchBoost;
      }
      // v3.11 短语/邻近：词确实在一起时加成，弥补 BM25 把词当独立信号的缺陷。
      const pb = phraseBonus(docBodyLower.get(file) || "", query, terms, cfg);
      // 2026-12-14：文件名日期加权（知识更新类查询的关键信号）。
      // 同一天多篇时无差别；跨日期时新篇优先。只在开启时生效，且幅度受
      // cfg.fileDateRecencyBoost 限制，不会盖过词法主分。
      let dateBoost = 1;
      if (cfg.enableFileDateRecency !== false) {
        const fd = dateFromFileName(file);
        if (fd !== null) {
          const days = Math.max(0, (nowMs - fd) / 86400000);
          const halfLife = cfg.fileDateHalfLifeDays ?? 14;
          const decay = Math.pow(0.5, days / halfLife);
          dateBoost = 1 + (cfg.fileDateRecencyBoost ?? 0.6) * decay;
        }
      }
      return {
        file,
        rrf,
        weight,
        score: (rrf + pb) * weight * dateBoost,
        supersededBy: supBy && docById.has(supBy) ? supBy : null,
      };
    });
    // 2026-12-14 修复：preliminary 里若混入 undefined/空 file（调用方 docs 缺 file 字段，
    // 或 lane 记录了不存在的 key），x.file.localeCompare 会抛 TypeError 让整个检索崩溃。
    // 排序必须防御：先按是否有文件名分组，再比分数。
    scored.sort((x, y) => {
      const xf = typeof x.file === "string" ? x.file : "";
      const yf = typeof y.file === "string" ? y.file : "";
      if (!xf !== !yf) return xf ? -1 : 1;
      return y.score - x.score || xf.localeCompare(yf);
    });

    // ---- 诚实闸门（honesty gate）
    //
    // 为什么需要它：中文 2 字切片让「今天」「怎么」「么样」这类词在 37 篇库里 df=1–2，
    // 纯 BM25 会给它们很高的 idf ⇒ 无关查询也能返回一堆命中（实测 9 条）。
    //
    // 三层防线：
    //   1. 停用词表（contentTerms）——「怎么/今天/应该」不参与检索
    //   2. 词长降权（termWeight）——2 字切片 ×0.3
    //   3. 证据质量（evidenceQuality）——必须匹配到 1 个 ≥4 字词，或 2 个独立内容词
    //
    // 代价：极少数真实但措辞完全不同的查询会被判「库里没有」。这是刻意选的：
    // 宁可让模型知道"没有"，也不要给它一堆看起来相关其实无关的记忆去污染推理。
    // （research §7 反模式：「不做检索排序」= 存一堆再朴素检索只会得到噪声。）
    // terms 已在短语加成前算好，这里直接复用。
    // 把原始查询挂到 cfg 上，供 evidenceQuality 判定「整句被引用」（自指陷阱）。
    // 用副本而不是改调用方传入的对象，避免跨调用串味。
    // 2026-12-14：闸门要看**别名扩展后**的查询（expanded），否则「中石油 怎么走」
    // 这种靠人工别名映射到 600000 的查询会被判 no-pointer（实测 v3.12 回归）。
    // 原始查询仍挂 __queryRawOriginal 供引用判定使用。
    const cfgWithQuery = {
      ...cfg,
      __queryRaw: expanded && expanded !== query ? expanded : query,
      __queryRawOriginal: query,
      __dfOf: dfOf,
      // 大小写敏感的 df：只被 checkStrongTokenCoverage 用来判断「该 token 要不要严格匹配」。
      __rawDfOf: rawDfOf,
      __vocab: vocab,
      __corpus: corpus,
      __docCount: docs.length,
    };

    const gated = [];
    const minScore = cfg.minScore || 0;
    // v3.6：短关键词查询（「止损」「基线」）不走证据闸门。
    // 闸门是为了挡住「多词查询里碰巧共享一个 2 字切片」；用户只输入一个关键词时，
    // 意图已经明确，返回 0 篇比返回几篇按词频排序的结果更糟。
    // 判据：原查询 ≤6 个字符（「帮我写一首关于秋天的诗」这种长句不适用）且只有 1 组内容词。
    const keywordQuery =
      query.replace(/\s+/g, "").length <= (cfg.keywordQueryMaxChars == null ? 6 : cfg.keywordQueryMaxChars) &&
      countEvidenceGroups(query, terms) === 1;

    // 2026-12-14：**变更类查询的关键实体硬过滤**。
    // 「关键观察点 从 11 变成多少了？以最新一次记录为准」的正确答案是含该实体的那篇，
    // 但 Lane C 会被「变成/多少/记录」等虚词带到几十篇日报上（实测 KU 类仅 2.3%）。
    // 做法：从查询里取出 ≥4 字、且在全库 df>0 的中文实体，要求候选文档必须包含其中之一。
    // 只在「有变更意图且在查询中出现长实体」时启用，避免影响普通查询。
    const changeIntentRe = /变成|改为|改成|更新为|最新|从.*(?:到|变成)|哪一个更|哪个新/;
    const mustEntity = (() => {
      if (!changeIntentRe.test(query)) return null;
      const cands = [];
      for (const run of query.match(/[\u4e00-\u9fff]{4,}/g) || []) {
        for (let n = Math.min(8, run.length); n >= 4; n--) {
          for (let i = 0; i + n <= run.length; i++) {
            const g = run.slice(i, i + n);
            if (dfOf(g) > 0) cands.push(g);
          }
        }
      }
      if (!cands.length) return null;
      // 取最长的那个（最长 = 最具体）
      cands.sort((a, b) => b.length - a.length);
      return cands[0];
    })();

    for (const s of scored) {
      if (s.score < minScore) continue;
      // 变更类查询：候选文档必须包含关键实体，否则直接丢弃
      if (mustEntity) {
        const hayE =
          (docMetaLower.get(s.file) || "") +
          "\n" +
          (triggerLower.get(s.file) || "") +
          "\n" +
          (docBodyLower.get(s.file) || "");
        if (!hayE.includes(mustEntity)) continue;
      }
      if (keywordQuery) {
        // 关键词查询也要求「完整关键词」出现在文档里，不能只靠 2 字切片。
        // 否则「数字生命」会被只含「数字」的文档命中（实测 top2 都是误报）。
        const fullTerm = terms.reduce((a, b) => (b.length > a.length ? b : a), "");
        let hayK = hayByFile.get(s.file);
        if (hayK === undefined) {
          hayK =
            (docMetaLower.get(s.file) || "") + "\n" + (triggerLower.get(s.file) || "") + "\n" + (docBodyLower.get(s.file) || "");
        }
        if (fullTerm && hayK.includes(fullTerm)) {
          gated.push({ ...s, evidence: [fullTerm] });
          continue;
        }
      }
      // ⚠ Lane E（文件名精确命中）**绕过证据闸门**：
      // 闸门是为了挡住「只共享 2 字切片」的弱相关，而「用户直接报了完整文件名」
      // 是能拿到的最强证据，不需要再从正文里找词。不绕过的话这条 Lane 等于白加。
      if (e.has(s.file)) {
        gated.push({ ...s, evidence: ["文件名:" + s.file] });
        continue;
      }
      // ⚠ Lane S（稀有强实体精确命中）同样绕过闸门。
      // 反例根因（实测）：`NOISE_TAGS` 单查能命中 1 篇（正确那篇），但加
      // 「关于…记忆里有哪些不同的记录？」这堆通用词后，闸门按"查询词组覆盖率"
      // 判负 ⇒ 0 命中。而 Lane S 命中的是**全库只有 2 篇含有的常量**，
      // 这比任何"词组合格"都强。不豁免的话 Lane S 的分数白算。
      if (laneScores.S && laneScores.S.has(s.file)) {
        gated.push({ ...s, evidence: ["强实体"] });
        continue;
      }
      // ⚠ Lane U（穷举通道）同样绕过闸门，但**只对枚举查询**。
      // 查询问「关于 X 有哪些不同的记录」时，答案集的定义就是「含 X 的全部文档」，
      // 证据闸门问的却是「这篇有没有覆盖查询里的多数内容词」——那是排序查询的判据。
      // 拿它过滤穷举集合，等于用错的抽象去否决正确答案（gold 常只命中 1 个实体，
      // 覆盖率天然达不到 60%）。Lane U 内部已经用「实体命中」当证据，足够硬。
      if (laneScores.U && laneScores.U.has(s.file)) {
        gated.push({ ...s, evidence: ["穷举实体"] });
        continue;
      }
      // ⚠ Lane T（最新值通道）同样绕过闸门，理由与 U 同类：
      // 查询问的是「<标签> 从 A 变成多少了？以最新一次记录为准」——
      // 答案的定义是「记过该标签、且记录日最新的那篇」。证据闸门问的是
      // 「这篇有没有覆盖查询里的多数内容词」，而正确答案往往**只覆盖 1 个**
      // （标签本身），`从/变成/多少/最新/记录` 都是虚词。
      // 实测不加这条：Lane T 的候选进 hits 后仍被闸门过滤，KU Top1 只有 55.3%。
      // 安全性：T 只在 `wantsLatest` 成立时才有内容，且候选本身已由「标签命中 + 日期排名」锁定。
      //
      // ⚠ 2026-12-14 可关闭开关（消融用）：`cfg.gateBypassTemporal === false` 时不豁免，
      // 用来量化"豁免本身"是否会把噪声灌进结果（拒答题是主要风险面）。
      if (cfg.gateBypassTemporal !== false && laneScores.T && laneScores.T.has(s.file)) {
        gated.push({ ...s, evidence: ["最新标签"] });
        continue;
      }
      // 证据在「索引行 + 触发行 + 正文」任一命中即可
      let hay = hayByFile.get(s.file);
      if (hay === undefined) {
        hay = (docMetaLower.get(s.file) || "") + "\n" + (triggerLower.get(s.file) || "") + "\n" + (docBodyLower.get(s.file) || "");
      }
      // 原始大小写版本：实体覆盖判据要大小写敏感（见 checkStrongTokenCoverage 注释）。
      // 缺这个 Map 时退回 hay 自身（等价于旧的小写匹配），所以调用方不注入也不会静默改变语义。
      const hayRaw = hayRawByFile.get(s.file);
      const q = evidenceQuality(hay, terms, cfgWithQuery, hayRaw);
      if (!q.pass) continue;
      // ⚠ 2026-12-14：这一行曾被我的调试清理误删，导致所有走闸门的候选
      // 通过检查后**没有被收进 gated** ⇒ 全库查询返回 0（实测「止损 设置」
      // 从 8 篇变 0 篇、基准从 88% 掉到 71%）。恢复时格外小心。
      gated.push({ ...s, evidence: q.matched.slice(0, 6) });
    }

    // ---- 组装命中，带命中来源（诊断用）
    // ---- v3 近似副本折叠：同一天同一件事常从两个上游各同步一份，
    // 摘要逐字相同；不折叠会把 top-k 占满，把真正不同的记忆挤出去。
    let ranked = gated.slice();
    const foldedBy = new Map();
    // ---- v3.5 模糊兜底：精确检索 0 命中时，用编辑距离找回拼写错误的查询。
    // 只在 0 命中时启用，所以不会影响正常查询的准确率（基准实测负例仍为 0 误报）。
    let fuzzyFiles = null;
    if (!ranked.length && scored.length <= (cfg.fuzzyMaxCandidates == null ? 3 : cfg.fuzzyMaxCandidates) && cfg.enableFuzzy && terms.length) {
      const fz = fuzzyCandidates(terms);
      if (fz.size) {
        fuzzyFiles = new Set();
        ranked = [...fz.entries()]
          .map(([file, v]) => ({
            file,
            rrf: 0,
            weight: 1,
            score: Number((0.2 + v.score).toFixed(4)),
            supersededBy: null,
            fuzzy: v.pairs.slice(0, 3),
          }))
          .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
        for (const r of ranked) fuzzyFiles.add(r.file);
      }
    }
    if (cfg.enableDedup && ranked.length > 1) {
      const kept = [];
      for (const cand of ranked) {
        let dupOf = null;
        for (const k of kept) {
          // v3.5：除了签名 Jaccard，正文完全相同（哈希 + 长度）也视为副本。
          // 同步链路有时会改摘要但正文逐字相同，签名法会漏掉这种。
          const sameBody =
            bodyLenByFile.get(cand.file) >= 800 &&
            bodyHashByFile.get(cand.file) === bodyHashByFile.get(k.file);
          if (sameBody || sigSim(cand.file, k.file) >= cfg.dedupSim) {
            dupOf = k.file;
            break;
          }
        }
        if (dupOf) {
          if (!foldedBy.has(dupOf)) foldedBy.set(dupOf, []);
          foldedBy.get(dupOf).push(cand.file);
        } else {
          kept.push(cand);
        }
      }
      ranked = kept;
    }
    // ---- v3 MMR：在候选池内兼顾相关度与多样性，避免 top-k 全是同题近邻
    if (cfg.enableMmr && ranked.length > 1) {
      const pool = ranked.slice(0, cfg.mmrPool);
      ranked = mmrOrder(pool, cfg.mmrLambda).concat(ranked.slice(cfg.mmrPool));
    }

    // ---- 2026-12-14：超大文档长度惩罚。
    // 为什么需要：`example-session-sediment.md`（48 KB）因为词频最高，
    // 在几乎每个查询里都排第一，把真正的目标篇挤下去（实测 multi-hop Top1 仅 2.2%）。
    // bodyTermCap 只封顶"单词命中次数"，封不住"命中词种类多"。
    // 做法：按文档字节数对超阈值部分做温和的对数惩罚（≥cfg.largeDocBytes 开始）。
    if (cfg.enableLargeDocPenalty !== false && ranked.length > 0) {
      // 2026-12-14 加强：原 0.35 强度 + 3 倍对数上限，对 107 KB 的巨篇只降到约 0.65，
      // 仍然霸榜（实测 multi-hop 前 4 题的第一名全是同一篇 48 KB 文档）。
      // 改为相对库中位数的惩罚：超过中位数 1.5 倍就开始降，最强降到 0.35。
      const sizes = ranked.map((r) => docSizeBytes.get(r.file) || 0).filter((n) => n > 0).sort((a, b) => a - b);
      const median = sizes.length ? sizes[Math.floor(sizes.length / 2)] : 0;
      const threshold = cfg.largeDocBytes ?? Math.max(8000, median * 1.5);
      const maxPenalty = cfg.largeDocPenalty ?? 0.65; // 最强降到 0.35×
      ranked = ranked
        .map((r) => {
          const size = docSizeBytes.get(r.file) || 0;
          if (size <= threshold) return r;
          // 对数惩罚：2×阈值 → 约 0.87，4× → 约 0.76，8× → 约 0.65
          const ratio = size / threshold;
          const factor = 1 - maxPenalty * Math.min(1, Math.log2(ratio) / 3);
          return { ...r, score: r.score * factor, largeDoc: true };
        })
        .sort((a, b) => b.score - a.score || String(a.file).localeCompare(String(b.file)));
    }

    // ---- v3.18 周记降权：digest-* 是派生摘要，不能压过原始日志。
    // 仍保留命中（否则聚合型查询会无结果），只是把原始事实排在前面。
    if (ranked.length > 1 && cfg.digestPenalty != null && cfg.digestPenalty !== 1) {
      ranked = ranked
        .map((r) => {
          if (!/^digest-/.test(String(r.file || ""))) return r;
          return {
            ...r,
            score: r.score * cfg.digestPenalty,
            rrf: r.rrf * cfg.digestPenalty,
            derived: true,
          };
        })
        .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
    }

    // ---- v3.8 时间意图：问「最新 / 最近」时，同等相关度下优先新记忆。
    // 只在查询没有点名完整日期时生效（点名日期走 dateMatchBoost，口径更硬）。
    if (
      cfg.enableRecencyIntent &&
      ranked.length > 1 &&
      !/\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(query) &&
      /(最新|最近|近期|当前|这一次|这阵子)/.test(query)
    ) {
      const toMs = (d) => {
        const t = Date.parse(String(d || "") + "T00:00:00Z");
        return Number.isFinite(t) ? t : 0;
      };
      const ds = ranked.map((r) => toMs(dateByFile.get(r.file)));
      const mx = Math.max(...ds);
      const mn = Math.min(...ds);
      if (mx > mn) {
        const boost = cfg.recencyBoost == null ? 0.18 : cfg.recencyBoost;
        ranked = ranked
          .map((r) => {
            const d = toMs(dateByFile.get(r.file)) || mn;
            return { ...r, __rec: (d - mn) / (mx - mn) };
          })
          .sort((a, b) => b.rrf + boost * b.__rec - (a.rrf + boost * a.__rec));
      }
    }
    // ---- v3.5 取值冲突扫描：命中的几篇里，同一个 key 写了不同数值。
    // 只扫 top-N，避免全库两两比对；提示而不是裁决，最终由模型/人核对。
    const conflictsByFile = new Map();
    if (cfg.enableConflictScan && ranked.length > 1) {
      const scan = ranked.slice(0, cfg.conflictScanLimit);
      const byKey = new Map();
      for (const r of scan) {
        for (const f of factsByFile.get(r.file) || []) {
          if (!byKey.has(f.key)) byKey.set(f.key, new Map());
          const vm = byKey.get(f.key);
          if (!vm.has(f.value)) vm.set(f.value, []);
          vm.get(f.value).push(r.file);
        }
      }
      for (const [key, vm] of byKey) {
        if (vm.size < 2) continue;
        for (const r of scan) {
          const mine = [];
          for (const f of factsByFile.get(r.file) || []) {
            if (f.key === key && !mine.includes(f.value)) mine.push(f.value);
          }
          if (!mine.length) continue;
          const others = [];
          for (const [v, files] of vm) {
            if (mine.includes(v)) continue;
            for (const f of files) others.push({ file: f, value: v });
          }
          if (!others.length) continue;
          if (!conflictsByFile.has(r.file)) conflictsByFile.set(r.file, []);
          const list = conflictsByFile.get(r.file);
          if (list.length >= 3) continue;
          const seenO = new Set();
          const uniq = [];
          for (const o of others) {
            const k = o.file + "|" + o.value;
            if (seenO.has(k)) continue;
            seenO.add(k);
            uniq.push(o);
          }
          list.push({ key, value: mine[0], others: uniq.slice(0, 3) });
        }
      }
    }

    let hits = ranked.map((s) => {
      const lanes = [];
      if (fuzzyFiles && fuzzyFiles.has(s.file)) {
        lanes.push("F");
      } else {
        // ⚠ 2026-12-15 修复（v6.0 的遗漏）：这里原来只收 A–E 五条通道，
        // 而 v6.0 新加的 S（强实体）/ T（最新标签）/ U（穷举）以及早就存在的
        // D2（实体图 PPR）/ H（语义近似）/ G（整句）都不在列表里 ——
        // 于是**即使命中了也不会显示**：模型看到 KU 的 Top1 标着 `[C]`，
        // 会以为只是词频碰巧命中，看不出「这条是"最新记录"规则选出来的」。
        // 诊断信息本应回答"为什么这一篇排第一"；漏标等于把可解释性打回原形。
        //
        // 顺序按"信号强度"排：精确意图（E/S/U/T）在前，统计融合（A/B/C/D/D2/H/G）在后。
        for (const lane of ["E", "S", "U", "T", "A", "B", "C", "D", "D2", "H", "G"]) {
          if (laneScores[lane] && laneScores[lane].has(s.file)) lanes.push(lane);
        }
      }
      const meta = metaByFile.get(s.file) || {};
      const doc = docById.get(s.file);
      // 片段扫描只带最强的 ≤24 个词（长查询可能有几百个切片，逐行扫会拖慢检索）
      const snipTerms = terms.slice().sort((a, b) => b.length - a.length).slice(0, 24);
      const snip = bestSnippet(s.file, snipTerms);
      const derived = /^digest-/.test(String(s.file || ""));
      const sources = [];
      if (derived && doc && doc.body) {
        for (const m of String(doc.body).matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
          const t = m[1].trim().replace(/\.md$/i, "");
          if (t && !sources.includes(t)) sources.push(t);
          if (sources.length >= 6) break;
        }
      }
      return {
        file: s.file,
        score: Number(s.score.toFixed(4)),
        rrf: Number(s.rrf.toFixed(4)),
        weight: Number(s.weight.toFixed(3)),
        lanes,
        type: meta.type || null,
        kind: meta.kind || null,
        tier: meta.tier || null,
        needsReview: isNeedsReview(meta, nowMs),
        title: (indexByFile.get(s.file) || {}).title || s.file,
        summary: (indexByFile.get(s.file) || {}).summary || "",
        headings: doc ? doc.headings : "",
        // v3：可解释性
        snippet: snip ? snip.text : "",
        snippetLine: snip ? snip.line : null,
        section: snip && snip.section ? snip.section : null,
        // v3：时效与去重
        supersededBy: s.supersededBy || null,
        duplicates: foldedBy.get(s.file) || [],
        // v3.5：一致性与模糊兜底
        conflicts: conflictsByFile.get(s.file) || [],
        fuzzy: s.fuzzy || null,
        derived: derived || s.derived || false,
        digestQuality: meta.digestQuality || null,
        sources: sources,
      };
    });

    // ---- 2026-12-14：把折叠掉的近似副本**作为独立命中补回**（分数略降）。
    //
    // 为什么改：原来副本只写进 `duplicates` 字段，不出现在 hits 里。
    // 但多跳题（「关于 X 记忆里有哪些不同记录」）的 gold 恰恰是同一事实的两份副本，
    // 只给一份 ⇒ Top-2 覆盖永远拿不到满分（实测 multi-hop Top-2 覆盖 35.6%、
    // KU 类大量「只差另一份副本」的失败）。
    //
    // 折中：副本仍排在原件之后（分数 ×副本分位、略低），既保留"折叠"的意图
    // （原件优先、不靠副本占满 top-k），又让需要"所有记录"的查询拿得到它们。
    // 2026-12-14：*查询本身要求穷举*时自动展开；否则保持折叠。
    // 为什么：v3 的契约（test-v3-features / test-v35-features 明确断言）是
    // 「近似副本折叠后只剩 1 个」——原件优先、副本只记在 duplicates 字段。
    // 无条件展开会破坏这个契约（实测两个测试立刻失败）。
    //
    // v4.3：把「多跳意图自动展开」**下沉到检索层**，让插件与基准同源。
    // 判据：查询含 有哪些 / 所有 / 全部 / 分别 / 不同的记录 / 各个 / 逐一 / 罗列。
    //   · 「关于 SNAPSHOT_KEEP 记忆里有哪些不同的记录？」→ 展开（这是要穷举）
    //   · 「Quant 日志」「回测纪律」→ 不展开（v3 契约测试的查询，形状一致）
    // 显式 cfg.expandDuplicates（true/false）优先于自动判定。
    const enumIntent = enumIntentOf(query);
    const expandDup =
      cfg.expandDuplicates === true ? true : cfg.expandDuplicates === false ? false : enumIntent;
    if (expandDup && foldedBy.size) {
      const extra = [];
      for (const [origFile, dupFiles] of foldedBy) {
        const orig = hits.find((h) => h.file === origFile);
        if (!orig) continue;
        for (const dupFile of dupFiles) {
          extra.push({ ...orig, file: dupFile, score: orig.score * (cfg.duplicateWeight ?? 0.85), duplicateOf: origFile, duplicates: [] });
        }
      }
      if (extra.length) {
        hits.push(...extra);
        hits.sort((a, b) => b.score - a.score || String(a.file).localeCompare(String(b.file)));
      }
    }

    return {
      hits,
      laneCounts: {
        A: laneScores.A.size,
        B: laneScores.B.size,
        C: laneScores.C.size,
        D: laneScores.D.size,
        E: laneScores.E.size,
        F: fuzzyFiles ? fuzzyFiles.size : 0,
        G: laneScores.G ? laneScores.G.size : 0,
        D2: laneScores.D2 ? laneScores.D2.size : 0,
        H: laneScores.H ? laneScores.H.size : 0,
        T: laneScores.T ? laneScores.T.size : 0,
        S: laneScores.S ? laneScores.S.size : 0,
        U: laneScores.U ? laneScores.U.size : 0,
      },
    };
  }

  return { search };
}

/**
 * 预构建检索（插件在每个 agent step 上应该调这个，而不是 `retrieve`）。
 *
 * @param {object} input 入参同 `retrieve`，但 **忽略 `query` 与 `nowMs`**（它们属于查询期）。
 * @returns {{ search: (query: string, nowMs?: number) => {hits: Array, laneCounts: object} }}
 *   `search(query, nowMs)` 的返回与 `retrieve({...input, query, nowMs})` 完全同形、同序、同值；
 *   `needsReview` 按传进来的 `nowMs` 现算（缺省 `Date.now()`，与 `retrieve` 一致）。
 */
export function prepareRetrieval(input) {
  const docs = input.docs || [];
  const triggers = input.triggers || [];
  const indexRows = input.indexRows || [];
  const metaByFile = input.metaByFile || new Map();
  const manualAliases =
    input.manualAliases && typeof input.manualAliases === "object" ? input.manualAliases : null;
  const baseCfgKey = configFingerprint(input.retrieval);
  let cfgKey = baseCfgKey;
  if (baseCfgKey !== null && manualAliases) {
    // 人工别名表也要进缓存键：否则改了 .entity-aliases.json 后仍会复用旧索引。
    try {
      cfgKey = baseCfgKey + "|aliases:" + stableStringify(manualAliases);
    } catch {
      cfgKey = null;
    }
  }

  // 命中二级缓存：同一 docs 数组 + 同一配置 + 输入引用未变 ⇒ 直接复用。
  let byCfg;
  if (cfgKey !== null && docs && typeof docs === "object") {
    byCfg = PREPARED_CACHE.get(docs);
    if (byCfg) {
      const cached = byCfg.get(cfgKey);
      if (cached && matchesInputs(cached.inputs, docs, indexRows, triggers, metaByFile)) return cached.prepared;
    }
  }

  const cfg = { ...DEFAULT_RETRIEVAL, ...(input.retrieval || {}) };
  const prepared = buildPrepared(cfg, docs, indexRows, triggers, metaByFile, manualAliases);

  if (cfgKey !== null && docs && typeof docs === "object") {
    if (!byCfg) {
      byCfg = new Map();
      PREPARED_CACHE.set(docs, byCfg);
    }
    if (byCfg.size >= PREPARED_CACHE_MAX_PER_DOCS && !byCfg.has(cfgKey)) {
      const oldest = byCfg.keys().next();
      if (!oldest.done) byCfg.delete(oldest.value);
    }
    byCfg.set(cfgKey, { inputs: takeInputsSnapshot(docs, indexRows, triggers, metaByFile), prepared });
  }
  return prepared;
}

/**
 * 四路召回 + RRF（**向后兼容入口**：等价于 `prepareRetrieval(input).search(input.query, input.nowMs)`，
 * 只是每次调用都会重新建索引。高频调用方请直接用 `prepareRetrieval`）。
 *
 * @param {object} input
 * @param {Array<{id:string, fields:object, body:string}>} input.docs
 * @param {Array<{file:string, trigger:string}>} input.triggers
 * @param {Array<{title:string, file:string, summary:string}>} input.indexRows
 * @param {Map<string,object>} input.metaByFile  manifest 条目（type/kind/tier/lastVerified）
 * @param {string} input.query
 * @param {number} [input.nowMs]
 * @param {object} [input.retrieval]
 * @returns {{ hits: Array<{file,score,lanes,sources}>, laneCounts: object }}
 */
export function retrieve(input) {
  return prepareRetrieval(input).search(input.query, input.nowMs);
}

export function isNeedsReview(meta, nowMs) {
  if (!meta || !meta.reviewAfter) return false;
  const t = Date.parse(meta.reviewAfter);
  if (!Number.isFinite(t)) return false;
  return t < nowMs;
}

/** 从正文里抽标题行（`#`–`###`），用于 L2 超长截断时的章节列表。 */
export function extractHeadings(body) {
  const out = [];
  for (const line of String(body || "").split(/\r?\n/)) {
    const m = line.match(/^(#{1,3})\s+(.+)$/);
    if (!m) continue;
    // 标题里可能还带着加粗与尾冒号（`## **XXX**：`）——列出时清理掉，
    // 否则章节列表读起来是 `- **XXX**：`，噪声大且多占 token。
    let text = m[2]
      .trim()
      .replace(/^\*\*(.+?)\*\*\s*[:：]?\s*$/, "$1") // **标题**： → 标题
      .replace(/\*\*/g, "")
      .replace(/\s*[:：]\s*$/, "")
      .trim();
    if (!text) continue;
    out.push(m[1].length + "|" + text);
  }
  return out;
}

/**
 * token 上界估算：CJK 1 字 = 1 token，ASCII 4 字符 = 1 token。
 * 这是上界，宁可高估也不让注入撑爆。
 */
/**
 * 「一个字符 ≈ 一个 token」的字符集：不只是 CJK 统一表意文字。
 *
 * ⚠ 2026-12-14 审计 P2-9：原判据只认 `\u4e00-\u9fff`，于是
 *   · 全角标点（，。；：、！？「」（）—— `\u3000-\u303f` / `\uff00-\uffef`）
 *   · 假名（`\u3040-\u30ff`）、韩文（`\uac00-\ud7af`）
 * 全被算成 ASCII 再除以 4。实测全库 643,452 字符里有 34,310 个全角标点/符号，
 * 仅此一项就让 token 估算低估 ≈25.7k（约 9%）⇒ L0/L1/L2 三档预算实际会超支，
 * 而 `truncateByBudget` 承诺的"不超预算"是这个有偏估计下的不超。
 */
const CJK_LIKE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\u3000-\u303f\uff00-\uffef\uac00-\ud7af]/;

export function estimateTokens(text) {
  const s = String(text == null ? "" : text);
  let cjk = 0;
  for (const ch of s) if (CJK_LIKE.test(ch)) cjk++;
  const ascii = s.length - cjk;
  return cjk + Math.ceil(ascii / 4);
}

/**
 * 剥掉文件头 frontmatter，只留正文。
 *
 * 为什么截断前要剥：frontmatter 有 10–20 行元数据（sources / contentHash /
 * sourceFiles…），对**读正文**的模型毫无价值，却要占掉几百 token 预算。
 * 实测 101 KB 的 example-style-guide.md 截到 2000 token 时，光 frontmatter
 * 就吃掉约 250 token（12.5%），等于少给了一整节内容。
 */
export function stripFrontmatter(text) {
  const s = String(text == null ? "" : text).replace(/^\uFEFF/, "");
  if (!s.startsWith("---")) return s;
  const lines = s.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].replace(/\r$/, "") === "---") {
      return lines.slice(i + 1).join("\n").replace(/^\s+/, "");
    }
  }
  return s;
}

/**
 * 按 token 预算截断正文。超限时返回「章节标题列表 + 前 N 段 + truncated 标记」，
 * 让模型自己决定要不要再取某节（claude-mem 的 timeline 层思路）。
 */
export function truncateByBudget(body, maxTokens) {
  // 统一成 LF：offset 分页要求「同一个正文字符串」上的偏移可复现，
  // 而 CRLF 会让 `split(/\r?\n/)` 的行宽与真实字符数不一致。
  const s = stripFrontmatter(String(body || "")).replace(/\r\n?/g, "\n");
  if (estimateTokens(s) <= maxTokens) return { text: s, truncated: false, nextOffset: null, totalChars: s.length };

  const lines = s.split(/\r?\n/);
  const headings = extractHeadings(s).map((h) => h.slice(h.indexOf("|") + 1));

  // ⚠ 预算必须**把章节列表也算进去**（2026-10-17 实测回归）：
  // 早先 `headBudget = maxTokens × 0.7` 只约束正文头部，章节列表 40 条**额外**追加，
  // 于是 101 KB 的 example-style-guide.md（补了 29 个标题后）返回 2394 token，
  // **超出 2000 预算 20%**。预算函数的唯一职责就是「不超过 maxTokens」，
  // 它自己超预算是最不该发生的 bug。
  //
  // 新算法：先给章节列表**预留**预算，剩下的才给正文头部。
  const HEADING_BLOCK_HEADER = "\n### 本文剩余章节（用 memory_recall 带 offset 继续读）";
  const FOOTER_RESERVE = 60; // 「已截断」那行的余量

  // 章节列表：按剩余预算装，装不下就截断条数并说明
  let headingLines = [];
  let headingUsed = 0;
  if (headings.length) {
    headingUsed = estimateTokens(HEADING_BLOCK_HEADER);
    // 章节列表最多占 35%：它是「让模型知道还有什么」的导航，比正文头部更省 token
    // 也更不容易误导读（正文头部可能只是免责声明）。
    const headingCap = Math.floor(maxTokens * 0.35);
    for (const h of headings) {
      const cost = estimateTokens("- " + h) + 1;
      if (headingUsed + cost > headingCap) break;
      headingLines.push("- " + h);
      headingUsed += cost;
    }
  }

  const headBudget = Math.max(120, maxTokens - headingUsed - FOOTER_RESERVE);
  const head = [];
  let used = 0;
  let headChars = 0; // 已装入的字符数（含换行），用于告诉调用方「下一页从哪开始」
  for (const line of lines) {
    const t = estimateTokens(line) + 1;
    if (used + t > headBudget) break;
    head.push(line);
    used += t;
    headChars += line.length + 1;
  }
  // 首行就超预算（超长 JSON / 压成一行的表格）：必须硬切，否则 nextOffset=0，
  // 模型照着「继续读 offset=0」会永远拿到同一页。
  if (!head.length) {
    const hard = Math.max(200, maxTokens * 2);
    const end = Math.min(s.length, hard);
    return {
      text: s.slice(0, end) + "\n\n…（首行超预算，已按字符硬切；继续读：offset=" + end + "）",
      truncated: true,
      nextOffset: end,
      totalChars: s.length,
    };
  }

  const parts = [head.join("\n")];
  if (headingLines.length) {
    parts.push(HEADING_BLOCK_HEADER);
    parts.push(...headingLines);
    const omitted = headings.length - headingLines.length;
    if (omitted > 0) parts.push(`- …（另有 ${omitted} 个章节未列出）`);
  }
  parts.push(
    "\n…（已截断：原文约 " + estimateTokens(s) + " token，本次返回约 " +
      (used + headingUsed + FOOTER_RESERVE) + " token，预算 " + maxTokens + "）",
  );
  return { text: parts.join("\n"), truncated: true, nextOffset: headChars, totalChars: s.length };
}

/**
 * 按 offset 分页读取正文（`memory_recall(file, offset)` 用）。
 *
 * 为什么需要它：`truncateByBudget` 只给「第一页 + 章节列表」，并提示
 * 「用 memory_recall 带 offset 继续读」—— 但工具此前**根本没有 offset 参数**，
 * 于是 100 KB 的长文只能反复拿到同一页头部，后半截永远读不到（2026-12-10 审查发现）。
 *
 * 约定：offset 是「去掉 frontmatter、CRLF 归一化后的正文」里的**字符**偏移，
 * 与 `truncateByBudget` 返回的 `nextOffset` 同一口径，可直接回传。
 * 返回 `{ text, truncated, nextOffset, totalChars, start, end }`；`nextOffset === null` 表示已到末尾。
 */
export function truncateByBudgetPaged(body, maxTokens, offset) {
  const s = stripFrontmatter(String(body || "")).replace(/\r\n?/g, "\n");
  let start = Math.max(0, Math.trunc(Number(offset) || 0));
  if (start > s.length) start = s.length; // 越界按末尾处理，别报出「offset 20000–12201」这种倒区间
  if (start >= s.length) {
    return { text: "", truncated: false, nextOffset: null, totalChars: s.length, start, end: s.length };
  }
  // 不从行中间切开：把起点挪到下一行行首（第一页 headChars 总是落在行边界，
  // 这里只是对调用方手填的任意 offset 做兜底）。
  if (start > 0 && s[start - 1] !== "\n") {
    const nl = s.indexOf("\n", start);
    start = nl === -1 ? s.length : nl + 1;
  }
  const rest = s.slice(start);
  if (estimateTokens(rest) <= maxTokens) {
    return { text: rest, truncated: false, nextOffset: null, totalChars: s.length, start, end: s.length };
  }

  const lines = rest.split("\n");
  const head = [];
  let used = 0;
  let chars = 0;
  for (const line of lines) {
    const t = estimateTokens(line) + 1;
    if (used + t > maxTokens) break;
    head.push(line);
    used += t;
    chars += line.length + 1;
  }
  // 单行就超预算（超长表格/压缩 JSON）：按字符硬切，保证 nextOffset 一定前进，不会死循环。
  if (!head.length) {
    const hard = Math.max(200, maxTokens * 2);
    const end = Math.min(s.length, start + hard);
    return { text: s.slice(start, end), truncated: true, nextOffset: end, totalChars: s.length, start, end };
  }
  const end = start + chars;
  return { text: head.join("\n"), truncated: true, nextOffset: end, totalChars: s.length, start, end };
}

/**
 * 按标题取一节：返回从匹配的标题行到「下一个同级或更高级标题」之前的正文。
 * 长文（100 KB 的纪律/手册）用 offset 一页页翻很浪费，直接点名章节更省 token。
 * 找不到返回 null（调用方给出可用标题列表）。
 */
export function extractSection(body, needle) {
  const lines = String(body || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  let i = 0;
  if (lines[0] === "---") {
    for (i = 1; i < lines.length; i++) {
      if (lines[i] === "---") {
        i++;
        break;
      }
    }
  }
  const q = String(needle == null ? "" : needle).trim().toLowerCase();
  if (!q) return null;

  let start = -1;
  let level = 0;
  let title = "";
  let startOffset = 0;
  let scanned = 0;
  for (; i < lines.length; i++) {
    const lineLen = lines[i].length + 1;
    const m = lines[i].match(/^(#{1,6})\s+(.+)$/);
    if (m) {
      const text = m[2].replace(/\*\*/g, "").trim();
      if (text.toLowerCase().includes(q)) {
        start = i;
        level = m[1].length;
        title = text;
        startOffset = scanned;
        break;
      }
    }
    scanned += lineLen;
  }
  if (start < 0) return null;

  let end = lines.length;
  let endOffset = scanned;
  for (let j = start + 1; j < lines.length; j++) {
    const m = lines[j].match(/^(#{1,6})\s+(.+)$/);
    if (m && m[1].length <= level) {
      end = j;
      break;
    }
    endOffset += lines[j].length + 1;
  }
  return {
    text: lines.slice(start, end).join("\n").replace(/\s+$/, ""),
    title,
    level,
    startLine: start + 1,
    endLine: end,
    startOffset,
    endOffset,
  };
}
