/**
 * analytics.mjs — 情节记忆的「时间事实层」（纯函数，无 I/O）
 *
 * 检索回答的是「哪篇相关」；这一层回答的是「这个实体在记忆里经历了什么」。
 * 对量化日志这类高频、短生命周期、带明确实体（6 位代码）与结论词（买/不买/否决）
 * 的记忆，逐篇阅读既慢又容易漏。这里把正文压成可聚合的 occurrence：
 *
 *   { code, doc, date, sentence, decisions: [...] }
 *
 * 然后按日期排序、统计结论分布、识别「结论翻转」（同一代码先买后不买）。
 *
 * 纪律：只做可解释的规则抽取，不引入模型；抽取不到就诚实返回空，不猜测。
 */

/** 6 位股票/标的代码。前后都不能是数字，避免从 20261202 这类日期里截出 6 位。 */
const CODE_RE = /(?<![0-9])([0-9]{6})(?![0-9])/g;

/**
 * 结论词。分两类：
 *   buy   —— 偏向参与（买入/持有/通过/成交）
 *   avoid —— 偏向回避（不买/否决/跳过/空仓/放弃/失败）
 * 「观察」单列：它既不是买也不是不买，但常常是决策链的一环。
 */
export const DECISION_SIDES = {
  buy: ["买入", "持有", "通过", "成交"],
  avoid: ["不买", "否决", "跳过", "空仓", "放弃", "失败", "skipped", "declined", "不通过", "未成交"],
  neutral: ["观察", "可成交"],
};

const DECISION_RE = new RegExp(
  [...DECISION_SIDES.buy, ...DECISION_SIDES.avoid, ...DECISION_SIDES.neutral]
    .sort((a, b) => b.length - a.length)
    .join("|"),
  "gi"
);

const TERM_SIDE = new Map();
for (const [side, terms] of Object.entries(DECISION_SIDES)) {
  for (const t of terms) TERM_SIDE.set(t, side);
}

function cleanSentence(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .replace(/^[#\-*>\s|]+/, "")
    .replace(/[`*_|]+/g, "")
    .trim();
}

/** 文档日期：优先正文一级标题里的 YYYY-MM-DD（事件日），其次 frontmatter.lastVerified（校验日）。 */
export function docDate(doc, metaByFile) {
  const m = String(doc.body || "").match(/^#\s*(\d{4}-\d{2}-\d{2})\s*$/m);
  if (m) return m[1];
  const meta = metaByFile && metaByFile.get ? metaByFile.get(doc.id) : null;
  const lv = meta && meta.lastVerified ? String(meta.lastVerified) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(lv) ? lv : "";
}

function canonTerm(t) {
  const s = String(t || "");
  return /^[a-z]+$/i.test(s) ? s.toLowerCase() : s;
}

function pushOcc(map, key, occ) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(occ);
}

/**
 * 建索引。docs: [{id, body}]；metaByFile: Map<file, {lastVerified}>。
 * 返回 { byCode, byTerm, docDates, docs, metaByFile }。
 */
export function buildFactIndex(docs, metaByFile) {
  const byCode = new Map();
  const byTerm = new Map();
  const docDates = new Map();

  for (const doc of docs || []) {
    if (!doc) continue;
    const date = docDate(doc, metaByFile);
    docDates.set(doc.id, date);
    const sentences = String(doc.body || "").split(/[。；;\n]/);
    for (const raw of sentences) {
      const sentence = cleanSentence(raw);
      if (!sentence) continue;
      const codes = [];
      for (const m of sentence.matchAll(CODE_RE)) codes.push(m[1]);
      const decisions = [];
      for (const m of sentence.matchAll(DECISION_RE)) decisions.push(canonTerm(m[0]));
      if (!codes.length && !decisions.length) continue;

      const uniqCodes = [...new Set(codes)];
      const uniqDecisions = [...new Set(decisions)];
      for (const code of uniqCodes) {
        pushOcc(byCode, code, {
          code,
          doc: doc.id,
          date,
          sentence,
          decisions: uniqDecisions,
          codes: uniqCodes,
        });
      }
      for (const term of uniqDecisions) {
        pushOcc(byTerm, term, {
          term,
          doc: doc.id,
          date,
          sentence,
          decisions: uniqDecisions,
          codes: uniqCodes,
        });
      }
    }
  }

  return { byCode, byTerm, docDates, docs: docs || [], metaByFile: metaByFile || new Map() };
}

function classify(occ) {
  const sides = new Set();
  for (const d of occ.decisions || []) {
    const s = TERM_SIDE.get(d);
    if (s) sides.add(s);
  }
  if (sides.has("buy") && sides.has("avoid")) return "mixed";
  if (sides.has("buy")) return "buy";
  if (sides.has("avoid")) return "avoid";
  if (sides.has("neutral")) return "neutral";
  return "none";
}

function literalOccurrences(index, entity) {
  const needle = String(entity || "").toLowerCase();
  if (!needle) return [];
  const out = [];
  const seen = new Set();
  for (const doc of index.docs) {
    const date = index.docDates.get(doc.id) || "";
    const sentences = String(doc.body || "").split(/[。；;\n]/);
    for (const raw of sentences) {
      const sentence = cleanSentence(raw);
      if (!sentence || !sentence.toLowerCase().includes(needle)) continue;
      const key = doc.id + "\u0000" + sentence;
      if (seen.has(key)) continue;
      seen.add(key);
      const decisions = [];
      for (const m of sentence.matchAll(DECISION_RE)) decisions.push(canonTerm(m[0]));
      const codes = [];
      for (const m of sentence.matchAll(CODE_RE)) codes.push(m[1]);
      out.push({
        code: /^\d{6}$/.test(entity) ? entity : "",
        doc: doc.id,
        date,
        sentence,
        decisions: [...new Set(decisions)],
        codes: [...new Set(codes)],
      });
    }
  }
  return out;
}

/**
 * 分析一个实体：6 位数字走代码索引，其它文本走字面匹配。
 * 返回可渲染的结构，不负责 Markdown。
 */
export function analyzeEntity(index, entity, opts) {
  const options = opts || {};
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(options.limit, 100)) : 12;
  const key = String(entity || "").trim();
  if (!key) {
    return { entity: "", occurrences: [], total: 0, docCount: 0, decisionTally: {}, sideSequence: [], flips: [], coCodes: [] };
  }

  const isCode = /^\d{6}$/.test(key);
  let occurrences = isCode ? index.byCode.get(key) || [] : literalOccurrences(index, key);

  // 去重：同一文档同一句话只算一次（多代码句会为每个代码各记一次）。
  const seen = new Set();
  occurrences = occurrences.filter((o) => {
    const k = o.doc + "\u0000" + o.sentence;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });

  // 日期降序，无日期排最后。
  occurrences.sort((a, b) => {
    if (a.date && b.date) return a.date < b.date ? 1 : a.date > b.date ? -1 : 0;
    if (a.date) return -1;
    if (b.date) return 1;
    return a.doc < b.doc ? -1 : 1;
  });

  const decisionTally = {};
  const docSet = new Set();
  const daySides = new Map();
  const coCount = new Map();
  const allDates = [];
  let undated = 0;
  for (const o of occurrences) {
    docSet.add(o.doc);
    if (o.date) allDates.push(o.date);
    else undated++;
    for (const d of o.decisions || []) decisionTally[d] = (decisionTally[d] || 0) + 1;
    const side = classify(o);
    if (side !== "none" && o.date) {
      if (!daySides.has(o.date)) daySides.set(o.date, new Set());
      daySides.get(o.date).add(side);
    }
    for (const c of o.codes || []) {
      if (c === key) continue;
      coCount.set(c, (coCount.get(c) || 0) + 1);
    }
  }

  // 结论序列按「天」聚合：同一天里既有买又有回避，记为 mixed；
  // 不再按句子逐条记，否则一天里几句话就能制造出虚假的来回翻转。
  const sideSequence = [...daySides.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([date, sides]) => {
      const hasBuy = sides.has("buy");
      const hasAvoid = sides.has("avoid");
      return { date, side: hasBuy && hasAvoid ? "mixed" : hasBuy ? "buy" : hasAvoid ? "avoid" : "neutral" };
    });

  const sides = new Set(sideSequence.map((s) => s.side));
  const flips = [];
  if (sides.has("buy") && sides.has("avoid")) {
    for (let i = 1; i < sideSequence.length; i++) {
      if (sideSequence[i].side !== sideSequence[i - 1].side) {
        flips.push({ from: sideSequence[i - 1].side, to: sideSequence[i].side, date: sideSequence[i].date, doc: "" });
      }
    }
  }

  allDates.sort();
  const dateSpan =
    allDates.length === 0
      ? ""
      : allDates.length === 1
        ? allDates[0]
        : allDates[0] + " → " + allDates[allDates.length - 1];

  return {
    entity: key,
    isCode,
    total: occurrences.length,
    docCount: docSet.size,
    decisionTally,
    sideSequence,
    flips,
    dateSpan,
    undated,
    coCodes: [...coCount.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
      .slice(0, 5)
      .map(([code, count]) => ({ code, count })),
    occurrences: occurrences.slice(0, limit),
  };
}

/**
 * 写入时的信念冲突检查：新正文里「代码 + 明确结论」与库中最近一次结论相反时提示。
 * 只返回冲突，不阻断写入——用户可能就是在记录一次翻转。
 */
export function draftConflicts(body, index, selfId) {
  const out = [];
  const sentences = String(body || "").split(/[。；;\n]/);
  for (const raw of sentences) {
    const sentence = cleanSentence(raw);
    if (!sentence) continue;
    const decisions = [];
    for (const m of sentence.matchAll(DECISION_RE)) decisions.push(canonTerm(m[0]));
    if (!decisions.length) continue;
    const side = classify({ decisions });
    if (side !== "buy" && side !== "avoid") continue;
    const codes = [...new Set([...sentence.matchAll(CODE_RE)].map((m) => m[1]))];
    for (const code of codes) {
      const prior = (index.byCode.get(code) || []).filter((o) => o.doc !== selfId);
      const dated = prior
        .filter((o) => o.date && (classify(o) === "buy" || classify(o) === "avoid"))
        .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
      const latest = dated[0];
      if (latest && classify(latest) !== side) {
        out.push({
          code,
          side,
          prevSide: classify(latest),
          prevDate: latest.date,
          prevDoc: latest.doc,
          sentence,
        });
      }
    }
  }
  return out;
}

/** 把 sideSequence 渲染成「不买 → 否 → 买入」这种可读序列。 */export function formatSideSequence(seq) {
  const label = { buy: "买", avoid: "回避", neutral: "观察", mixed: "混合" };
  return seq.map((s) => label[s.side] || s.side).join(" → ");
}
