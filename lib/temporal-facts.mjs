/**
 * temporal-facts.mjs — 双时态事实图谱（Graphiti 式）+ 程序性记忆内核。
 *
 * 设计要点（对齐 Zep/Graphiti 的 bi-temporal 模型，见
 * https://www.thoughtworks.com/en-cn/radar/platforms/graphiti）：
 *
 * 每条事实 (fact) 不是"覆盖写"，而是带两个时间轴：
 *   valid_from / valid_to   —— 事实在**真实世界**里何时成立（世界时间）
 *   recorded_at             —— 我们**什么时候记下它**（系统时间 / 事务时间）
 * 事实过期时置 valid_to 而不删除，并用 superseded_by 指向新事实。
 * 这样"某个数字当时是多少、现在是多少"可同时回答，而不是二选一。
 *
 * 实体-关系层：
 *   entity { id, name, aliases[], type, first_seen, last_seen }
 *   relation { from, to, predicate, fact_id }
 * 检索时沿 relation 做 personalized-PageRank 式扩展（HippoRAG 2 的思路，
 * 见 https://github.com/OSU-NLP-Group/HippoRAG），把"多跳"变成一次图游走。
 *
 * 程序性记忆（procedural）：
 *   流程 = { id, name, when_to_use, steps[], preconditions[], pitfalls[],
 *           success_count, fail_count, last_used, evidence[] }
 *   与普通事实分开存储：事实回答"是什么"，流程回答"怎么做"。
 *
 * 纯函数 + 无 I/O，便于单测；持久化由调用方（插件/MCP server）负责。
 */

/** 事实抽取：从一段文本里抓 (实体, 数值, 时间) 三元组候选。 */
export function extractFacts(text, opts = {}) {
  const maxFacts = opts.maxFacts ?? 200;
  const out = [];
  const push = (f) => {
    if (out.length < maxFacts) out.push(f);
  };

  // 2026-12-14 修复：先把 frontmatter 与代码块切掉。
  // 原实现把 `syncedAt=2026`、`lastVerified=2026`、`hubVersion=1` 全当成业务指标，
  // 真指标（「测试基线 passed」）反而被淹没（实测 memory_facts 查不到任何基线）。
  let body = String(text || "");
  body = body.replace(/^---\n[\s\S]*?\n---\n/, "");
  body = body.replace(/```[\s\S]*?```/g, "");

  // 时间样式的值不算指标：09:26、2026-12-10T07:17、T07:17、14:31
  const isTimeLikeValue = (v) => /^\d{1,2}[:：]\d{2}/.test(v) || /^\d{4}[-/]\d{1,2}/.test(v);
  // 元数据字段名不算指标
  const META_KEYS = new Set([
    "syncedAt", "lastVerified", "reviewAfter", "hubVersion", "sourceFiles",
    "contentHash", "sources", "kind", "tier", "version", "id", "ok", "rv",
  ]);

  // 数值型事实：key：value（含中文冒号、单位）
  //
  // 2026-12-14 收紧：原正则把「实际触发 09:44」当成 key=实际触发 09 / value=44，
  // 抽出 1221 条 metric 里大半是时间噪声（T09/T08/index.js 这类 key 排前列）。
  // 新规则：**必须有单位，或 key 命中指标词表**，否则不算 metric。
  // 宁可少抽（假阴性可再补），也不要让噪声把真指标淹掉。
  const UNIT_RE = /^(%|％|bps|ms|s|次|篇|个|元|万元|亿元|手|股|只|家|天|日|点|条|倍)$/;
  const METRIC_HINT = /基线|通过|失败|数量|总数|金额|收益|回撤|成本|仓位|权重|耗时|延迟|覆盖率|准确率|命中|篇数|条数|人数|次数|占比|比例|率|值|分|额|量/i;
  const numRe =
    /([\u4e00-\u9fa5A-Za-z_][\u4e00-\u9fa5A-Za-z0-9_ .\-]{1,24}?)\s*[：:]\s*(-?\d[\d,]*(?:\.\d+)?)\s*(%|％|bps|ms|s|次|篇|个|元|万元|亿元|手|股)?/g;
  let m;
  while ((m = numRe.exec(body)) !== null) {
    const key = m[1].trim();
    if (!key || /^(https?|file|note|see|ref)$/i.test(key)) continue;
    if (META_KEYS.has(key)) continue;
    if (isTimeLikeValue(m[2] + (m[3] || ""))) continue;
    // 值后面紧跟「:xx」说明这是时间（09:26），不是指标
    const after = body.slice(m.index + m[0].length, m.index + m[0].length + 3);
    if (/^\d{2}/.test(after)) continue;
    const unit = m[3] || "";
    // key 里带纯数字/时间片段（「实际触发 09」）一律不算
    if (/\d{1,2}$/.test(key) && !/[-_]/.test(key)) continue;
    if (/^[A-Z]\d{2}$/.test(key)) continue;
    // 必须有单位，或 key 命中指标词表
    if (!UNIT_RE.test(unit) && !METRIC_HINT.test(key)) continue;
    push({
      kind: "metric",
      key,
      value: m[2].replace(/,/g, "") + unit,
      raw: m[0].trim(),
    });
  }

  // 日期型事实：显式日期 + 上下文
  const dateRe = /(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})/g;
  while ((m = dateRe.exec(body)) !== null) {
    const iso = `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
    const start = Math.max(0, m.index - 40);
    const ctx = body.slice(start, Math.min(body.length, m.index + 60)).replace(/\s+/g, " ").trim();
    push({ kind: "event", date: iso, context: ctx, raw: m[0] });
  }

  // ---- 2026-12-14 新增：**标签式列表项**事实。
  //
  // 为什么必须有：本库最关键的"更新型"内容不是 `key：123` 这种，而是
  //   `- 弃选：600007 新华传媒（主力 20 日 -19.4 亿…）`
  //   `- 首封时段：09:30-10:00 封板次日 +2.59%…`
  //   `- 核心修复：09:26 按实际开工时刻分叉…`
  // 它们冒号后面是**描述**而不是数字，所以上面的 metric 正则全抓不到
  // （实测 KU 的 4 个 key 在库级事实里 0 条命中）。
  // 没有这一层，"从 A 变成多少"这类查询永远只能靠词频猜。
  //
  // 判据：行首 `- ` / `* ` / `• ` + `标签：` + 内容 ≥4 字。
  // 标签要求 2–20 字且不含数字尾巴（避免把时间当标签，如 `09:26`）。
  // ⚠ 逐行处理而不是一次全局正则：`{1,19}?` + 整行 `$` 锚点在长行上会
  // 抢先匹配到行内某个"更早的短标签"，把真正的 `- 弃选：600007 …` 整个跳过
  // （实测 11 条事实里 7 个 labeled、`弃选` 0 条）。逐行 + 首个冒号切分最稳。
  for (const rawLine of body.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    const lm = /^[ \t]*[-*•+]\s+(\S[^：:]{1,19})[：:]\s*(\S.*)$/.exec(line);
    if (!lm) continue;
    const key = lm[1].trim();
    const value = lm[2].trim().slice(0, 240);
    if (!key || key.length < 2) continue;
    if (META_KEYS.has(key)) continue;
    if (/\d{1,2}$/.test(key) && !/[-_]/.test(key)) continue; // 「09:26」这类时间不是标签
    if (/^(https?|file|note|see|ref|来源|注意)$/i.test(key)) continue;
    // 抽该行里的首个数值（含单位），作为可比较的"值"；没有也说有价值（长文本本身是事实）
    const numM = /(-?\d[\d,]*(?:\.\d+)?)\s*(%|％|bps|pp|ms|次|篇|个|元|万元|亿元|手|股|只|家|天|日|点|条|倍)?/.exec(value);
    push({
      kind: "labeled",
      key,
      value: numM ? numM[1].replace(/,/g, "") + (numM[2] || "") : "",
      text: value,
      raw: line.trim().slice(0, 200),
    });
  }

  // 结论型事实：买/不买/通过/失败 等判定词
  const verdictRe = /(结论|判定|判定为|裁决|结论是)[：:\s]*([^\n。；]{2,60})/g;
  while ((m = verdictRe.exec(body)) !== null) {
    push({ kind: "verdict", subject: m[1], verdict: m[2].trim(), raw: m[0].trim() });
  }

  return out;
}

/**
 * 抽取**标签**（label）：这份文档里"给某个东西记了值"的那些冒号前缀。
 *
 * 为什么单独一个函数（2026-12-14 实测）：Lane T 原来只用 `extractFacts` 的
 * `labeled` 分支（行首 `- 标签：内容`）当标签表，结果 38 道 KU 题里
 * **Lane T 命中 gold 的数是 0**——因为本库的更新型事实大量写成**行内**形式：
 *   `- pools 的 tone 与 gates.ok 会打架：14:49 tone=主升 但 gates.ok=False`
 *   `- D3：\`profile.py\` 已有 \`delist_date_note\` 消歧…`
 * 前者根本不是"行首标签"，只有行内 `X：数字` 形态，`extractFacts` 抓不到
 * （它把行首 `- ` 之后 2–20 字无冒号的一段当 key，`会打架` 因此在 facts 里消失）。
 *
 * 判据（两种都算"记了值"）：
 *   ① 行首列表项 `- 标签：内容`（≥3 字内容）
 *   ② 行内 `标签：数值`（数值含单位）
 * 与"值"绑定，而不是"任意出现 `X：`" —— 否则 `结论：`/`记录：` 这类小标题
 * 会被当成实体标签，把全库都当"记录过这个标签"。
 *
 * @param {string} text 正文
 * @param {{maxLabels?:number}} [opts]
 * @returns {string[]} 归一化后的标签（去重、保持首次出现顺序）
 */
export function extractLabels(text, opts = {}) {
  const max = opts.maxLabels ?? 500;
  const body = String(text || "");
  const out = new Set();
  const push = (lab) => {
    if (out.size >= max) return;
    const k = String(lab || "").trim();
    if (k.length < 2 || k.length > 20) return;
    if (/^\d+$/.test(k)) return;
    if (/^(https?|file|note|see|ref|来源|注意|时间|日期)$/i.test(k)) return;
    out.add(k);
  };
  for (const line of body.split(/\r?\n/)) {
    // ① 行首列表项
    const lm = /^[ \t]*[-*•+]\s+(\S[^：:]{1,19})[：:]\s*(\S.{2,})$/.exec(line);
    if (lm) push(lm[1]);
    // ② 行内 `标签：数值`（含单位）。用 matchAll 抓一行里的多处。
    // ⚠ 标签字符集**不含** `.`/反引号/`-`：否则 `gates.ok` / `\`profile.py\``
    // 会把标签吃掉半截，`会打架` 这种真标签反而匹配不上。
    for (const m of line.matchAll(/([A-Za-z\u4e00-\u9fff_][A-Za-z0-9_\u4e00-\u9fff ]{0,11})[：:]\s*(-?\d+(?:[.,]\d+)?)\s*(%|％|bps|pp|ms|s|次|篇|个|元|万元|亿元|手|股|只|家|天|日|点|条|倍)?/g)) {
      const lab = m[1].trim();
      if (!lab) continue;
      // 纯数字标签（「09」「14」）是时间，不是标签
      if (/^\d+$/.test(lab)) continue;
      push(lab);
    }
  }
  return [...out];
}

/** 把抽取结果归一成带 time 的事实记录（供双时态存储）。 */
export function normalizeFact(extracted, { sourceFile, recordedAt, worldTime }) {
  return {
    ...extracted,
    source_file: sourceFile,
    recorded_at: recordedAt ?? new Date().toISOString(),
    valid_from: worldTime ?? null,
    valid_to: null,
    superseded_by: null,
    confidence: "observed",
  };
}

/**
 * 冲突检测：同一 (key) 出现不同 value 时，旧事实应失效。
 * 返回需要被 supersede 的 [旧句柄, 新句柄] 对。
 */
export function detectSupersessions(existingFacts, incomingFacts) {
  const byKey = new Map();
  for (const f of existingFacts) {
    if (f.kind !== "metric" || !f.key) continue;
    if (f.valid_to) continue;
    if (!byKey.has(f.key)) byKey.set(f.key, []);
    byKey.get(f.key).push(f);
  }
  const pairs = [];
  for (const f of incomingFacts) {
    if (f.kind !== "metric" || !f.key) continue;
    const olds = byKey.get(f.key);
    if (!olds) continue;
    for (const old of olds) {
      if (String(old.value) === String(f.value)) continue;
      pairs.push({ oldFact: old, newFact: f, key: f.key, from: old.value, to: f.value });
    }
  }
  return pairs;
}

/**
 * 实体索引：从实体名/别名建图，用于多跳扩展。
 * 输入 entities: [{id, name, aliases[]}]，relations: [{from,to,predicate}]
 */
export function buildEntityGraph(entities, relations) {
  const nameToId = new Map();
  for (const e of entities) {
    nameToId.set(e.name.toLowerCase(), e.id);
    for (const a of e.aliases || []) nameToId.set(String(a).toLowerCase(), e.id);
  }
  const adj = new Map();
  const addEdge = (a, b, pred) => {
    if (!adj.has(a)) adj.set(a, []);
    adj.get(a).push({ to: b, predicate: pred });
  };
  for (const r of relations) {
    addEdge(r.from, r.to, r.predicate);
    addEdge(r.to, r.from, "inverse:" + r.predicate);
  }
  return { nameToId, adj, entities };
}

/** 从查询里找种子实体（精确名或别名命中）。 */
export function seedEntities(query, graph) {
  const q = String(query).toLowerCase();
  const seeds = new Set();
  for (const [name, id] of graph.nameToId) {
    if (name.length >= 2 && q.includes(name)) seeds.add(id);
  }
  return [...seeds];
}

/**
 * personalized PageRank：从种子出发在实体图上扩散，返回每个实体的相关度。
 * 对齐 HippoRAG 2 的"个性化 PageRank 多跳检索"。
 */
export function personalizedPageRank(graph, seeds, opts = {}) {
  const alpha = opts.alpha ?? 0.15; // 传送概率
  const iters = opts.iterations ?? 20;
  const ids = graph.entities.map((e) => e.id);
  if (!ids.length) return new Map();
  const n = ids.length;
  const rank = new Map(ids.map((id) => [id, 0]));
  const seedSet = new Set(seeds);
  const start = seedSet.size ? 1 / seedSet.size : 1 / n;
  for (const id of ids) rank.set(id, seedSet.has(id) ? start : 0);
  if (!seedSet.size) for (const id of ids) rank.set(id, 1 / n);

  for (let it = 0; it < iters; it++) {
    const next = new Map(ids.map((id) => [id, 0]));
    let dangling = 0;
    for (const id of ids) {
      const r = rank.get(id) || 0;
      const outs = graph.adj.get(id) || [];
      if (!outs.length) {
        dangling += r;
        continue;
      }
      const share = r / outs.length;
      for (const e of outs) {
        if (next.has(e.to)) next.set(e.to, next.get(e.to) + share);
      }
    }
    // 传送项回到种子（personalized）
    for (const id of ids) {
      const tele = seedSet.has(id) ? start * alpha : 0;
      const spread = seedSet.size ? 0 : (1 / n) * alpha;
      const dang = seedSet.size ? 0 : dangling / n;
      next.set(id, (next.get(id) || 0) * (1 - alpha) + tele + spread + dang);
    }
    for (const id of ids) rank.set(id, next.get(id));
  }
  return rank;
}

/**
 * 双时态查询：给定世界时间点，返回当时有效的事实。
 * 这是"知识更新"类问题的核心——旧值不是错的，只是不再有效。
 */
export function factsValidAt(facts, worldTimeIso) {
  const t = worldTimeIso;
  return facts.filter((f) => {
    const from = f.valid_from;
    if (from && from > t) return false;
    if (f.valid_to && f.valid_to <= t) return false;
    return true;
  });
}

/** 取某 key 的最新有效值（knowledge-update 题的正解）。 */
export function latestValue(facts, key) {
  const cands = facts.filter((f) => f.kind === "metric" && f.key === key && !f.valid_to);
  if (!cands.length) return null;
  cands.sort((a, b) => String(b.recorded_at).localeCompare(String(a.recorded_at)));
  return cands[0];
}

/** ── 程序性记忆 ───────────────────────────────────────────── */

export function createProcedure(input) {
  return {
    id: input.id,
    kind: "procedure",
    name: input.name,
    when_to_use: input.when_to_use || "",
    steps: Array.isArray(input.steps) ? input.steps.slice() : [],
    preconditions: Array.isArray(input.preconditions) ? input.preconditions.slice() : [],
    pitfalls: Array.isArray(input.pitfalls) ? input.pitfalls.slice() : [],
    success_count: input.success_count ?? 0,
    fail_count: input.fail_count ?? 0,
    last_used: input.last_used ?? null,
    evidence: Array.isArray(input.evidence) ? input.evidence.slice() : [],
    created_at: input.created_at ?? new Date().toISOString(),
  };
}

export function scoreProcedure(proc, query) {
  const q = String(query).toLowerCase();
  let s = 0;
  if (proc.name && q.includes(proc.name.toLowerCase())) s += 3;
  if (proc.when_to_use) {
    for (const tok of proc.when_to_use.toLowerCase().split(/[\s,，、]+/)) {
      if (tok.length >= 2 && q.includes(tok)) s += 1;
    }
  }
  for (const st of proc.steps) {
    for (const tok of String(st).toLowerCase().split(/[\s,，、]+/)) {
      if (tok.length >= 3 && q.includes(tok)) s += 0.3;
    }
  }
  // 成功率加权（Wilson 下界近似），避免"只用过一次就吹"
  const n = proc.success_count + proc.fail_count;
  if (n > 0) {
    const p = proc.success_count / n;
    const wilson = (p + (1.96 * 1.96) / (2 * n) - 1.96 * Math.sqrt((p * (1 - p) + (1.96 * 1.96) / (4 * n)) / n)) / (1 + (1.96 * 1.96) / n);
    s *= 0.5 + Math.max(0, wilson);
  }
  return s;
}

export function rankProcedures(procs, query, limit = 3) {
  return procs
    .map((p) => ({ proc: p, score: scoreProcedure(p, query) }
    ))
    .filter((x) => x.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}
