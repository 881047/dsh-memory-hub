/**
 * test-v311-features.mjs — v3.11 短语/邻近 + 中文日期归一化
 *
 * 背景：基准饱和后，用真库探针发现两类漏检：
 *   1. `declined id=41` 被只含 declined、但 A/B/C 三路都命中的文档压在下面；
 *   2. 用户说「12月1日」，记忆写「12-01」，BM25 里是两个不同 token。
 */
import { normalizeChineseDates, phraseBonus, contentTerms, retrieve, DEFAULT_RETRIEVAL } from "./lib/retrieval.mjs";

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log("  ok   " + name);
  } else {
    fail++;
    console.log("  FAIL " + name + (detail ? "  ← " + detail : ""));
  }
}

// ---- 日期归一化 ----
check("12月1日 → 12-01", normalizeChineseDates("12月1日") === "12-01", normalizeChineseDates("12月1日"));
check("2026年12月1日 → 2026-12-01", normalizeChineseDates("2026年12月1日") === "2026-12-01", normalizeChineseDates("2026年12月1日"));
check("保留句子其它部分", normalizeChineseDates("12月1日 涨停 89") === "12-01 涨停 89", normalizeChineseDates("12月1日 涨停 89"));
check("无日期不变", normalizeChineseDates("止损纪律") === "止损纪律");

// ---- 短语加成 ----
const cfg = { ...DEFAULT_RETRIEVAL, phraseBoost: 0.6, phraseWindow: 30 };
const q1 = "declined id=41";
const t1 = contentTerms(q1, cfg);
check("整句出现时加成 > 0", phraseBonus("report `declined` id=41", q1, t1, cfg) > 0, String(phraseBonus("report `declined` id=41", q1, t1, cfg)));
check(
  "词分散时加成为 0",
  phraseBonus("declined " + "很".repeat(80) + " id 41", q1, t1, cfg) === 0,
  String(phraseBonus("declined " + "很".repeat(80) + " id 41", q1, t1, cfg))
);

// ---- 端到端：整句精确命中的文档应排第一 ----
const docs = [
  { id: "target.md", body: "# 记录\n\n报告 reports/close.md，`declined` id=41（12 只）。", headings: "记录" },
  { id: "distractor.md", body: "# 另一篇\n\n这里也提到 declined，但没有具体 id。", headings: "另一篇" },
];
const r1 = retrieve({ docs, indexRows: [], triggers: [], metaByFile: new Map(), query: "declined id=41", retrieval: cfg });
check("整句命中的目标排第一", r1.hits[0] && r1.hits[0].file === "target.md", JSON.stringify(r1.hits.slice(0, 2).map((h) => h.file)));

// ---- 端到端：中文日期查询命中 ISO 日期正文 ----
const docs2 = [
  { id: "d1.md", body: "# 2026-12-02\n\n同源 12-01→今日 72→89，封板率 0.562→0.695。", headings: "2026-12-02" },
  { id: "d2.md", body: "# 其它\n\n这里没有日期。", headings: "其它" },
];
const r2 = retrieve({ docs: docs2, indexRows: [], triggers: [], metaByFile: new Map(), query: "12月1日 涨停多少", retrieval: cfg });
check("中文日期查询命中 ISO 日期文档", r2.hits[0] && r2.hits[0].file === "d1.md", JSON.stringify(r2.hits.slice(0, 2).map((h) => h.file)));

console.log("\n" + "=".repeat(60));
console.log(fail === 0 ? "全部通过：短语/邻近 + 日期归一化" : `失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
