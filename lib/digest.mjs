/**
 * digest.mjs — 情节记忆的抽取式摘要（纯函数，无 I/O）
 *
 * 不是模型摘要：从指定日期范围内的正文里挑「信息密度最高」的句子，
 * 按天分组，保留来源文档。目的是让「这一周发生了什么」不必逐篇读 60+ 篇日志。
 *
 * 评分是可解释的：
 *   +3 每个 6 位代码
 *   +2 每个结论词（买/不买/否决/跳过…）
 *   +1 含百分比/金额/pp
 *   +1 含报告路径或 journal id
 *
 * 纪律：只抽取、不改写、不合并事实；重复句子（双上游副本）按原文去重。
 */
import { DECISION_SIDES } from "./analytics.mjs";

const CODE_RE = /(?<![0-9])([0-9]{6})(?![0-9])/g;
const ALL_DECISIONS = [...DECISION_SIDES.buy, ...DECISION_SIDES.avoid, ...DECISION_SIDES.neutral].sort(
  (a, b) => b.length - a.length
);
const DECISION_RE = new RegExp(ALL_DECISIONS.join("|"), "gi");

function cleanSentence(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .replace(/^[#\-*>\s|]+/, "")
    .replace(/[`*_|]+/g, "")
    .trim();
}

function addDays(iso, delta) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta));
  return d.toISOString().slice(0, 10);
}

/**
 * 只认正文里的事件日 `# YYYY-MM-DD`。
 *
 * 为什么不直接用 analytics 的 docDate：它会在正文没有事件日时回退到 frontmatter
 * `lastVerified`。刚写入的新记忆 lastVerified 是今天，会把「库内最新日期」顶到今天，
 * 于是回看 7 天的窗口整体右移，真正的事件日志反而落到窗口外（v3.13 实测踩到）。
 * 摘要要的是「发生了什么」，所以锚点只取事件日。
 */
function eventDate(doc) {
  const m = String((doc && doc.body) || "").match(/^#\s*(\d{4}-\d{2}-\d{2})\s*$/m);
  return m ? m[1] : "";
}

/** 日期是否落在任一已覆盖区间内（用于增量巩固，避免重复生成同一周）。 */
function inRanges(date, ranges) {
  for (const r of ranges || []) {
    if (!r || !r.from || !r.to) continue;
    if (date >= r.from && date <= r.to) return true;
  }
  return false;
}

/**
 * @param {Array<{id:string,body:string}>} docs
 * @param {Map} metaByFile
 * @param {{days?:number, from?:string, to?:string, entity?:string, perDay?:number, limit?:number}} opts
 */
export function buildDigest(docs, metaByFile, opts) {
  const o = opts || {};
  const days = Math.max(1, Math.min(Number(o.days) || 7, 90));
  const perDay = Math.max(1, Math.min(Number(o.perDay) || 3, 10));
  const limit = Math.max(1, Math.min(Number(o.limit) || 30, 200));
  const entity = String(o.entity || "").trim();
  const exclude = Array.isArray(o.exclude) ? o.exclude : [];
  const excludedDates = new Set();

  const allDates = [];
  for (const d of docs || []) {
    const dd = eventDate(d);
    if (dd) allDates.push(dd);
  }
  allDates.sort();
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(o.to || "")) ? o.to : allDates[allDates.length - 1] || "";
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(o.from || "")) ? o.from : to ? addDays(to, -(days - 1)) : "";

  const items = [];
  const seenSentence = new Set();
  const codeCount = new Map();
  const decisionCount = new Map();
  const docSet = new Set();
  const rangeDocSet = new Set();

  for (const doc of docs || []) {
    const date = eventDate(doc);
    if (!date || (from && date < from) || (to && date > to)) continue;
    if (inRanges(date, exclude)) {
      excludedDates.add(date);
      continue;
    }
    rangeDocSet.add(doc.id);
    for (const raw of String(doc.body || "").split(/[。；;\n]/)) {
      const sentence = cleanSentence(raw);
      if (!sentence) continue;
      if (entity && !sentence.includes(entity)) continue;

      const codes = [...new Set([...sentence.matchAll(CODE_RE)].map((m) => m[1]))];
      const decisions = [...new Set([...sentence.matchAll(DECISION_RE)].map((m) => m[0].toLowerCase()))];
      const hasNumber = /[%％]|pp|万元|亿元|亿/.test(sentence);
      const hasReport = /reports\/|journal\s*id\s*=/i.test(sentence);
      const score = codes.length * 3 + decisions.length * 2 + (hasNumber ? 1 : 0) + (hasReport ? 1 : 0);
      if (score <= 0) continue;

      // 双上游副本会产出逐字相同的句子；摘要里只保留一条。
      const key = sentence;
      if (seenSentence.has(key)) continue;
      seenSentence.add(key);

      docSet.add(doc.id);
      for (const c of codes) codeCount.set(c, (codeCount.get(c) || 0) + 1);
      for (const d2 of decisions) decisionCount.set(d2, (decisionCount.get(d2) || 0) + 1);
      items.push({ date, doc: doc.id, sentence, score, codes, decisions });
    }
  }

  // 每天最多 perDay 条，先按分数取，再按日期倒序。
  const byDate = new Map();
  for (const it of items) {
    if (!byDate.has(it.date)) byDate.set(it.date, []);
    byDate.get(it.date).push(it);
  }
  const selected = [];
  for (const [date, arr] of byDate) {
    arr.sort((a, b) => b.score - a.score || a.doc.localeCompare(b.doc));
    selected.push(...arr.slice(0, perDay));
  }
  selected.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.score - a.score));

  // ---- 质量分：覆盖率 × 40 + 事实密度 × 30 + 来源多样性 × 20 + 来源完整 × 10
  const coveredDocSet = new Set(selected.map((x) => x.doc));
  const availableDocs = rangeDocSet.size;
  const coverage = availableDocs ? coveredDocSet.size / availableDocs : 0;
  const codeItems = selected.filter((x) => x.codes.length > 0).length;
  const decisionItems = selected.filter((x) => x.decisions.length > 0).length;
  const density = selected.length ? (codeItems + decisionItems) / (2 * selected.length) : 0;
  const perDoc = new Map();
  for (const x of selected) perDoc.set(x.doc, (perDoc.get(x.doc) || 0) + 1);
  const maxShare = selected.length ? Math.max(...perDoc.values()) / selected.length : 0;
  const diversity = perDoc.size <= 1 ? 0.4 : 1 - maxShare;
  const provenance = selected.length && selected.every((x) => x.doc) ? 1 : 0;
  const score = Math.round(coverage * 40 + density * 30 + diversity * 20 + provenance * 10);
  const grade = score >= 85 ? "A" : score >= 70 ? "B" : score >= 60 ? "C" : "D";

  return {
    from,
    to,
    days,
    docCount: docSet.size,
    total: items.length,
    shown: Math.min(selected.length, limit),
    excludedDates: [...excludedDates].sort(),
    quality: { score: score, grade: grade, coverage: Math.round(coverage * 100), density: Math.round(density * 100), diversity: Math.round(diversity * 100), provenance: Math.round(provenance * 100), availableDocs: availableDocs },
    items: selected.slice(0, limit),
    topCodes: [...codeCount.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 5)
      .map(([code, count]) => ({ code, count })),
    decisions: [...decisionCount.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([term, count]) => ({ term, count })),
  };
}
