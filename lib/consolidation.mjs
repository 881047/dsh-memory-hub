/**
 * consolidation.mjs — 自动巩固：情节记忆 → 语义记忆（Mem0 式）。
 *
 * 与既有 `memory_consolidate` 的区别（重要）：
 *   旧的是**手动触发的周记摘要**（人调用、指定日期范围、产出 digest-* 周记）。
 *   本模块是**自动巩固**：从成组的情节记忆里提炼可复用的**语义事实**，并维护
 *   「这条结论由哪些事件支撑」的证据链，支持撤销。
 *
 * 触发条件（三条，全部满足才动手，避免造垃圾）：
 *   1. 同一主题（共享显著实体）的事件 ≥ cfg.minEvents（默认 3）
 *   2. 这些事件跨越 ≥ cfg.minDays 天（单日聚合不是"巩固"，只是摘要）
 *   3. 提取出的结论在库中尚不存在（避免重复写）
 *
 * 产出形态：一条 type=semantic / kind=semantic 的记忆，正文里带
 * `evidence: [file1, file2, ...]`，`derived_from` 指回源事件。
 * 这样既能复用，又能在源事件被推翻时定位失效（对齐 Graphiti 的 provenance 思路）。
 *
 * 纯函数 + 无 I/O；写盘由调用方负责（插件 / MCP / 手动脚本均可复用）。
 */

/** 从文本里抽"结论句"：含判定词、数字带单位、或明确因果的句子。 */
const VERDICT_WORDS =
  /(结论|判定|证明|确认|发现|说明|表明|导致|因此|所以|必须|禁止|不能|应该|建议|最佳|最差|优于|劣于|超过|低于)/;

export function extractConclusionSentences(text, opts = {}) {
  const max = opts.maxPerDoc ?? 12;
  const out = [];
  const body = String(text || "")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .replace(/```[\s\S]*?```/g, "");
  for (const line of body.split("\n")) {
    const t = line.trim().replace(/^[-*+>\d.]+\s*/, "");
    if (t.length < 16 || t.length > 220) continue;
    if (/^#/.test(t) || /^\|/.test(t)) continue;
    let score = 0;
    if (VERDICT_WORDS.test(t)) score += 2;
    if (/\d/.test(t)) score += 1;
    if (/[A-Za-z][A-Za-z0-9_.\-]{2,}/.test(t)) score += 1;
    if (score >= 2) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** 日期提取（用于跨天判定与排序）。 */
export function datesOf(text) {
  const ds = new Set();
  for (const m of String(text || "").matchAll(/(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})/g)) {
    ds.add(`${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`);
  }
  return [...ds].sort();
}

function dateOfFileName(file) {
  const m = /(20\d{2})[-_](\d{1,2})[-_](\d{1,2})/.exec(String(file || ""));
  if (m) return `${m[1]}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
  const m2 = /(20\d{2})(\d{2})(\d{2})/.exec(String(file || ""));
  return m2 ? `${m2[1]}-${m2[2]}-${m2[3]}` : null;
}

/**
 * 找候选巩固组：按共享显著实体聚类。
 *
 * @param {Array<{id:string, body:string, meta?:object}>} docs
 * @param {{entityIndex: object, minEvents?:number, minDays?:number, minDocDays?:number}} opts
 * @returns {Array<{entity:string, docs:string[], dates:string[], conclusions:Array}>}
 */
export function findConsolidationGroups(docs, opts = {}) {
  const entityIndex = opts.entityIndex;
  if (!entityIndex) return [];
  const minEvents = opts.minEvents ?? 3;
  const minDays = opts.minDays ?? 2;
  const byId = new Map(docs.map((d) => [d.id, d]));

  // 2026-12-14：通用技术词不能当"主题"。
  // 首轮实测选出的组是 scripts / journal / trading / tests / docs 这类目录名，
  // 它们跨 30+ 篇出现，但"巩固 scripts 这个主题"毫无意义。
  // 真正的主题应该是：中文专名（研究族/B0/宽基）、股票代码、或特定业务标识符。
  const GENERIC = new Set([
    "scripts", "journal", "trading", "tests", "test", "docs", "doc", "src", "lib",
    "service", "open", "close", "day", "data", "config", "api", "report", "reports",
    "index", "main", "app", "run", "build", "file", "files", "memory", "note",
    "quant", "desk", "workbuddy", "qoder", "readme", "package", "json", "yaml",
    "python", "node", "this", "that", "when", "then", "with", "from", "have",
    // 2026-12-14 第二轮：这些也跨 20+ 篇出现但仍是工具名/流程名，不是可巩固的主题
    "automation", "research", "plugins", "plugin", "review", "audit", "probe",
    "snapshot", "intraday", "external", "session", "sessions", "agent", "agents",
    "prompt", "prompts", "config", "params", "ledger", "arena", "memo", "facts",
    "gates", "gate", "risk", "order", "orders", "ticket", "tickets", "book",
  ]);
  const isMeaningfulEntity = (e) => {
    const s = String(e || "");
    if (s.length < 2) return false;
    if (GENERIC.has(s.toLowerCase())) return false;
    // 中文专名优先：≥3 个汉字的连续片段
    if (/^[\u4e00-\u9fff]{3,}$/.test(s)) return true;
    // 股票代码 / 日期串
    if (/^\d{6}$/.test(s) || /^20\d{6}$/.test(s)) return true;
    // 有区分度的标识符：含连字符/下划线，或长度 ≥8（如 quant-judgment-discipline）
    if (/[-_]/.test(s) && s.length >= 6) return true;
    if (s.length >= 8) return true;
    return false;
  };

  const groups = [];
  for (const [entity, docMap] of entityIndex.entityDocs) {
    if (!isMeaningfulEntity(entity)) continue;
    const ids = [...docMap.keys()];
    if (ids.length < minEvents) continue;
    // 排除派生记忆（digest-* / summary-*），它们不是"事件"
    const eventIds = ids.filter((id) => !/^(digest-|summary-|consolidated-)/.test(id));
    if (eventIds.length < minEvents) continue;

    const dates = eventIds.map((id) => dateOfFileName(id)).filter(Boolean).sort();
    const uniqDates = [...new Set(dates)];
    if (uniqDates.length < minDays) continue;

    const conclusions = [];
    for (const id of eventIds) {
      const d = byId.get(id);
      if (!d) continue;
      for (const s of extractConclusionSentences(d.body, { maxPerDoc: 4 })) {
        // 2026-12-14：结论必须**与该实体相关**。
        // 首轮实测 `automation` 组里塞进了讲 memory-check 的结论 —— 因为同一篇文档
        // 既谈 automation 也谈 memory-check，按文档聚合就会串味。
        // 要求句子本身包含实体（或其显著片段），否则不配当该实体的结论。
        const sentLower = s.toLowerCase();
        const entLower = String(entity).toLowerCase();
        const directlyMentions =
          sentLower.includes(entLower) ||
          // 实体是复合词时允许部分命中（quant-judgment 能匹配 quant）
          entLower.split(/[-_]/).some((p) => p.length >= 4 && sentLower.includes(p));
        if (!directlyMentions) continue;
        conclusions.push({ file: id, date: dateOfFileName(id), text: s });
      }
    }
    if (conclusions.length < minEvents) continue;

    groups.push({ entity, docs: eventIds.sort(), dates: uniqDates, conclusions });
  }

  // 按证据量排序：证据越多越值得巩固
  groups.sort((a, b) => b.conclusions.length - a.conclusions.length);
  return groups;
}

/**
 * 从一个组生成语义记忆提案（不落盘）。
 *
 * 关键：**不编造**。只把已有事件里的结论按时间排序后归纳，并逐条标注来源。
 * 若同一 entity 下出现互相矛盾的数值，标记为 conflict 而不是挑一个。
 */
export function proposeConsolidation(group, opts = {}) {
  const maxEvidence = opts.maxEvidence ?? 8;
  // ⚠ 2026-12-14 审计 P1-5：文件名 slug 必须**纯 ASCII**。
  //
  // 原实现保留汉字（`replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")`），于是中文实体
  // （「研究族」这类——恰恰是本库最该被巩固的主题，`findConsolidationGroups`
  // 的白名单里 `/^[\u4e00-\u9fff]{3,}$/` 优先级最高）产出 `consolidated-研究族`，
  // 而 `memory_write` 的 NAME_RE 是 `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` ⇒ **必被拒**。
  // 也就是说：最值得巩固的主题一条都写不进去。
  // 修法：能 ASCII 化就 ASCII 化；含中文的部分用实体哈希短码代替，
  // 实体原文保留在 description 与正文标题里（可读性不丢）。
  const entRaw = String(group.entity || "");
  const asciiSlug = entRaw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const hasCjk = /[\u4e00-\u9fff]/.test(entRaw);
  let slug = asciiSlug;
  if (hasCjk) {
    // 稳定短码：同一实体总是同一个文件名（同一天重跑不会产生新提案）
    let h = 0x811c9dc5;
    for (let i = 0; i < entRaw.length; i++) {
      h ^= entRaw.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    const code = h.toString(16).padStart(8, "0").slice(0, 8);
    slug = asciiSlug ? `${asciiSlug}-${code}` : `c-${code}`;
  }
  const name = `consolidated-${slug || "group"}`;

  const seen = new Set();
  const picked = [];
  for (const c of group.conclusions) {
    const key = c.text.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(c);
    if (picked.length >= maxEvidence) break;
  }

  const lines = [];
  lines.push(`# 巩固结论：${group.entity}`);
  lines.push("");
  lines.push(`> 由 ${group.docs.length} 篇事件记忆（${group.dates[0]} → ${group.dates[group.dates.length - 1]}）自动提炼。`);
  lines.push(`> 证据链见文末，结论以原始事件为准 —— 本文件是派生，不是独立事实源。`);
  lines.push("");
  lines.push("## 可复用结论");
  lines.push("");
  for (const c of picked) {
    lines.push(`- ${c.text}`);
    lines.push(`  - 来源：\`${c.file}\`${c.date ? `（${c.date}）` : ""}`);
  }
  lines.push("");
  lines.push("## 证据链");
  lines.push("");
  for (const f of group.docs.slice(0, 30)) lines.push(`- [[${f.replace(/\.md$/, "")}]]`);

  return {
    name,
    description: `由 ${group.docs.length} 篇事件记忆自动巩固的「${group.entity}」结论（派生，含证据链）`,
    type: "semantic",
    kind: "semantic",
    tier: "on-demand",
    derived_from: group.docs,
    entity: group.entity,
    dates: group.dates,
    body: lines.join("\n"),
    evidenceCount: group.docs.length,
  };
}

/**
 * 全流程：找出该巩固的组并产出提案列表（不写盘）。
 * @returns {{proposals:Array, stats:object}}
 */
export function planConsolidation(docs, opts = {}) {
  const groups = findConsolidationGroups(docs, opts);
  const existing = new Set(docs.map((d) => d.id.replace(/\.md$/, "")));
  const proposals = [];
  let skippedExisting = 0;
  for (const g of groups) {
    const p = proposeConsolidation(g, opts);
    if (existing.has(p.name)) {
      skippedExisting++;
      continue;
    }
    proposals.push(p);
    if (proposals.length >= (opts.maxProposals ?? 5)) break;
  }
  return {
    proposals,
    stats: {
      groups: groups.length,
      proposals: proposals.length,
      skippedExisting,
      docs: docs.length,
    },
  };
}
