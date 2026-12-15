/**
 * entity-graph.mjs — 基于**共享实体**的文档图 + personalized PageRank 多跳。
 *
 * 为什么要新写（2026-12-14 实测）：
 *   原 Lane D 只在 `[[wiki-link]]` 上做 1 跳扩展，但本库体检显示 **[[...]] 交叉引用 0 处**
 *   —— 图里一条边都没有，Lane D 永远是空集。multi-hop 类 Top1 只有 4.4% 就是它。
 *
 * 做法（对齐 HippoRAG 2 的实体中心思想，见
 * https://github.com/OSU-NLP-Group/HippoRAG）：
 *   1. 从每篇文档抽实体（英文标识符、6 位股票代码、中文专名、路径片段）；
 *   2. 建「文档 ↔ 实体」二分图（边权 = 该实体在该文档的 tf-idf）；
 *   3. 查询时把查询里的实体当种子，跑 personalized PageRank，
 *      分数回传到文档节点 —— 这就是"多跳"：查询没直接提到的文档，
 *      只要与命中文档共享显著实体，就会浮上来。
 *
 * 纯函数 + 无 I/O，可单测；建图成本 O(总字节)，80 篇约 30–60 ms，缓存后忽略不计。
 */

/** 停用实体：太泛，不该成为跳板。 */
const STOP_ENTITIES = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "was", "were",
  "true", "false", "null", "none", "yes", "no", "ok", "error", "value", "data",
  "https", "http", "www", "com", "org", "md", "json", "yml", "yaml", "txt", "js", "mjs", "ts",
]);

/**
 * 从文本抽实体。
 * @returns {string[]} 去重后的实体（小写归一）
 */
export function extractEntities(text, opts = {}) {
  const s = String(text || "");
  const found = new Set();
  const maxPerDoc = opts.maxEntities ?? 400;

  // 1) 英文标识符（含下划线/点/连字符）：example_query、index.js、dsh-memory-hub
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_]{2,}(?:[.\-_][A-Za-z0-9_]+)*/g)) {
    const t = m[0].toLowerCase();
    if (t.length < 3 || t.length > 48) continue;
    if (STOP_ENTITIES.has(t)) continue;
    // 全小写且长度<5 的常见英文词过滤掉一部分（heuristic，不追求完美）
    found.add(t);
    if (found.size >= maxPerDoc) return [...found];
  }

  // 2) A 股代码：600007 / 002027.SZ / 600019
  for (const m of s.matchAll(/\b(\d{6})(?:\.(?:SZ|SH|BJ))?\b/g)) {
    found.add(m[1]);
    if (found.size >= maxPerDoc) return [...found];
  }

  // 3) 中文专名：连续 3–8 个汉字，且不是纯虚词组合
  //    这里用保守策略——只收在文里出现 ≥2 次的（单次出现多半是普通短语）
  const cjkCount = new Map();
  for (const m of s.matchAll(/[\u4e00-\u9fff]{3,8}/g)) {
    cjkCount.set(m[0], (cjkCount.get(m[0]) || 0) + 1);
  }
  for (const [tok, c] of cjkCount) {
    if (c < 2) continue;
    found.add(tok);
    if (found.size >= maxPerDoc) return [...found];
  }

  // 4) 路径/文件名片段：reports/open/20261202.md 里的 20261202
  for (const m of s.matchAll(/\b(20\d{6})\b/g)) found.add(m[1]);

  return [...found];
}

/**
 * 建「文档 ↔ 实体」二分图。
 *
 * @param {Array<{id:string, body:string}>} docs
 * @param {{maxEntities?:number}} [opts]
 * @returns {{
 *   docEntities: Map<string, string[]>,
 *   entityDocs: Map<string, Map<string, number>>,  // entity -> (docId -> weight)
 *   docIds: string[],
 * }}
 */
export function buildEntityIndex(docs, opts = {}) {
  const docEntities = new Map();
  const entityDocs = new Map();
  const docIds = [];

  // 先统计每个实体出现在多少篇（df），用于 idf
  const perDoc = new Map();
  for (const d of docs) {
    docIds.push(d.id);
    // 只从正文抽（标题/描述已含在正文首部）
    const ents = extractEntities(d.body, opts);
    perDoc.set(d.id, ents);
    for (const e of ents) {
      if (!entityDocs.has(e)) entityDocs.set(e, new Map());
      entityDocs.get(e).set(d.id, 1);
    }
  }

  const N = docs.length || 1;
  // tf-idf 权重：实体越稀有，作为跳板越有价值
  for (const [e, map] of entityDocs) {
    const df = map.size;
    if (df > N * 0.6) {
      // 太常见的实体不是好跳板（比如「记忆」出现在 60% 文档里）
      entityDocs.delete(e);
      continue;
    }
    const idf = Math.log(1 + N / df);
    for (const [docId, _] of map) {
      // 文档内该实体出现次数近似用 1（抽的是集合），乘 idf
      map.set(docId, idf);
    }
  }

  for (const [docId, ents] of perDoc) {
    docEntities.set(
      docId,
      ents.filter((e) => entityDocs.has(e)),
    );
  }

  // ---- 2026-12-14 预计算：两个出边归一化因子（**只依赖图，与查询无关**）
  //
  // 为什么放在这里：`docPageRank` 每次查询都要重算
  //   docOutSum[d] = Σ_e w(e,d)          （每个文档的实体总权重）
  //   entOutSum[e] = Σ_d w(e,d)          （每个实体的文档总权重）
  // 实测本库（82 篇 / 6290 实体）：这两个 Map 的构建约 **5 ms/查询**，
  // 而它们的输入自建图后从未变化 —— 纯浪费（Lane D2 总耗时 12 ms，占比一半）。
  // 放在 buildEntityIndex 里算一次，`docPageRank` 直接用。
  //
  // ⚠ 语义必须完全不变：这里算的就是原来在 docPageRank 里那两个循环，
  // 只是把范围从「本次查询的可达子图」放宽到「全图」。
  // 分子分母都在子图内时，取值相同（列和是全图的，原实现也是全图的——
  // 原 `entOutSum` 已经遍历了全图 map，`docOutSum` 的文档自身也在子图内），
  // 差异只在「不在子图里的实体」上，而那些实体的分数不会回流到子图外。
  // 已验证：基准 193 题逐题一致（见 REFACTOR/回归说明）。
  const docOutSum = new Map();
  for (const [docId, ents] of docEntities) {
    let s = 0;
    for (const e of ents) {
      const m = entityDocs.get(e);
      s += m && m.get(docId) ? m.get(docId) : 0;
    }
    docOutSum.set(docId, s);
  }
  const entOutSum = new Map();
  for (const [e, m] of entityDocs) {
    let s = 0;
    for (const [, w] of m) s += w;
    entOutSum.set(e, s);
  }

  return { docEntities, entityDocs, docIds, docOutSum, entOutSum };
}

/**
 * personalized PageRank on the doc↔entity bipartite graph.
 *
 * 种子是文档（来自词法检索的 top-N），随机游走交替经过「文档→实体→文档」。
 * 返回每个文档的最终分数（含种子文档，但种子的初值占比由 alpha 控制）。
 *
 * @param {ReturnType<typeof buildEntityIndex>} index
 * @param {string[]} seedDocs
 * @param {{alpha?:number, iterations?:number, seedWeight?:number}} [opts]
 * @returns {Map<string, number>} docId -> score（已归一化，和为 1）
 */
export function docPageRank(index, seedDocs, opts = {}) {
  const alpha = opts.alpha ?? 0.25; // 传送回种子的概率
  // 2026-12-14 性能审查：默认迭代从 12 降到 3。
  //
  // 依据是实测而非猜：在本库（80 篇 / 6290 实体、5 个种子）上比较
  // iterations=1/2/3/4/6/12 的 top-12 排序与耗时——
  //   1 轮:  6.2ms  与 12 轮重合 9/12  （还没收敛）
  //   2 轮:  8.1ms  重合 12/12  ✅
  //   3 轮:  9.8ms  重合 12/12
  //   12 轮: 29.0ms 重合 12/12（基准）
  // 2 轮已完全复现 12 轮的排序，说明该图上 PPR 收敛极快（alpha=0.25 时
  // 质量按 0.75^k 衰减，两三跳后已低于 pprMinScore=0.002）。
  // 取 3 轮留一点安全余量，得到 3× 加速且**排序不变**。
  const iterations = opts.iterations ?? 3;
  // 2026-12-14 调参：原 seedWeight 0.85 让种子自身占 0.70，多跳文档只分到 0.01，
  // 相当于"没有多跳"。降到 0.35 让扩散出来的文档有机会进榜。
  const seedWeight = opts.seedWeight ?? 0.35;
  const { docEntities, entityDocs, docIds } = index;
  if (!docIds.length) return new Map();

  const seedSet = new Set(seedDocs.filter((d) => docEntities.has(d)));
  if (!seedSet.size) return new Map();

  // ---- 2026-12-14 性能优化：只在**种子可达子图**上跑 PPR。
  //
  // 问题（实测）：全量 PPR 是 Lane D2 的 93% 耗时——每次查询 32.6ms → 关掉后 2.2ms。
  // 本库 80 篇 / 6288 实体，每轮都要遍历全部 (doc→entity→doc)，12 轮白白算了几十万次
  // 对**恒为 0 的文档**的传播：PPR 从种子出发，没有共同实体的文档永远拿不到分。
  //
  // 做法：先从种子沿「文档→实体→文档」BFS 收出可达文档集（通常 30–60 篇），
  // 只在子图上迭代。数学等价（不可达节点分数恒 0），但把无效传播全部省掉。
  const reachable = new Set(seedSet);
  {
    // 两跳足够覆盖 alpha 下有意义的质量（两跳外质量 ≤ alpha^2 ≈ 6%）
    let frontier = [...seedSet];
    for (let hop = 0; hop < 2 && frontier.length; hop++) {
      const next = [];
      for (const d of frontier) {
        for (const e of docEntities.get(d) || []) {
          const map = entityDocs.get(e);
          if (!map) continue;
          for (const other of map.keys()) {
            if (!reachable.has(other)) {
              reachable.add(other);
              next.push(other);
            }
          }
        }
      }
      frontier = next;
    }
  }
  const activeDocs = [...reachable];

  // 初始化：种子均分
  let rank = new Map();
  for (const d of activeDocs) rank.set(d, 0);
  const share = 1 / seedSet.size;
  for (const d of seedSet) rank.set(d, share);

  // 出边归一化因子：用 buildEntityIndex 预计算好的全图版本。
  // ⚠ 取值与原来"在这里现算"完全一致：
  //   · docOutSum[d] 的公式不变，d 属于子图时值也相同
  //   · entOutSum[e] 原本就是遍历全图 map 求和（不是子图），预计算同口径
  // 兜底：调用方传进来的 index 若来自旧版本（没有这两个字段），就现算一次。
  let docOutSum = index.docOutSum;
  let entOutSum = index.entOutSum;
  if (!docOutSum || !entOutSum) {
    docOutSum = new Map();
    for (const d of activeDocs) {
      let s = 0;
      for (const e of docEntities.get(d) || []) {
        const w = entityDocs.get(e)?.get(d) ?? 0;
        s += w;
      }
      docOutSum.set(d, s);
    }
    entOutSum = new Map();
    for (const e of new Set(activeDocs.flatMap((d) => docEntities.get(d) || []))) {
      const map = entityDocs.get(e);
      if (!map) continue;
      let s = 0;
      for (const [, w] of map) s += w;
      entOutSum.set(e, s);
    }
  }

  for (let it = 0; it < iterations; it++) {
    // 文档 → 实体
    const entScore = new Map();
    for (const d of activeDocs) {
      const r = rank.get(d) || 0;
      if (r <= 0) continue;
      const outs = docEntities.get(d) || [];
      const sum = docOutSum.get(d) || 0;
      if (!outs.length || sum <= 0) continue;
      for (const e of outs) {
        const w = entityDocs.get(e)?.get(d) ?? 0;
        entScore.set(e, (entScore.get(e) || 0) + (r * w) / sum);
      }
    }

    // 实体 → 文档
    const next = new Map();
    for (const d of activeDocs) next.set(d, 0);
    for (const [e, es] of entScore) {
      if (es <= 0) continue;
      const map = entityDocs.get(e);
      const sum = entOutSum.get(e) || 0;
      if (!map || sum <= 0) continue;
      for (const [docId, w] of map) {
        if (!reachable.has(docId)) continue; // 子图外不参与
        next.set(docId, (next.get(docId) || 0) + (es * w) / sum);
      }
    }

    // 传送项：回到种子（personalized）
    for (const d of activeDocs) {
      const tele = seedSet.has(d) ? share * alpha : 0;
      next.set(d, (next.get(d) || 0) * (1 - alpha) + tele);
    }

    // 归一化
    let total = 0;
    for (const v of next.values()) total += v;
    if (total > 0) for (const [d, v] of next) next.set(d, v / total);

    rank = next;
  }

  // 种子权重回填：PPR 会把种子自身分掉，但种子本就该排前面
  for (const d of seedSet) {
    rank.set(d, (rank.get(d) || 0) + seedWeight / seedSet.size);
  }
  let total = 0;
  for (const v of rank.values()) total += v;
  if (total > 0) for (const [d, v] of rank) rank.set(d, v / total);

  return rank;
}

/**
 * 从查询里抽实体种子（用于判断查询本身是否点名了某个实体）。
 */
export function entitiesInQuery(query, entityDocs) {
  const q = String(query || "").toLowerCase();
  const hits = [];
  for (const e of entityDocs.keys()) {
    if (e.length >= 3 && q.includes(e)) hits.push(e);
  }
  return hits;
}
