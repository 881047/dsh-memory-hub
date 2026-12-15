/**
 * hybrid-vectors.mjs — 向量检索的存储与查询（离线可降级）。
 *
 * 设计原则（重要）：
 *   1. **不依赖第三方向量库**：本机没有 faiss/hnswlib，装不了就别硬上。
 *      78 篇 × 1024 维不过 320 KB，暴力点积 78 次 < 0.1ms，比 HNSW 更好维护。
 *      超过 5 千篇再考虑 HNSW（预留了接口）。
 *   2. **模型可选**：有 embedding 就跑，没有就返回 null，检索自动退回词法，
 *      **绝不让整个记忆库因为模型没下载完而不可用**（这是 2026-12-14 的教训：
 *      bge-m3 下到 447MB 触发配额，若硬依赖会让插件直接失效）。
 *   3. 向量存 sidecar 文件（`.vectors.json` + `.vectors.meta.json`），与正文分离，
 *      删了可重建，不污染记忆库。
 *
 * 对齐 2026 SOTA 的混合检索做法（BM25 + dense + RRF）：
 *   https://mem0.ai/blog/the-token-efficient-memory-algorithm
 *   https://www.thoughtworks.com/en-cn/radar/platforms/graphiti
 */

import { createHash } from "node:crypto";

export const VECTOR_STORE_VERSION = 1;

/** 余弦相似度（向量已归一化时点积即可，这里两者都兼容）。 */
export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 正文指纹：内容变了才需要重算向量。 */
export function docFingerprint(text) {
  return createHash("sha256").update(String(text)).digest("hex").slice(0, 16);
}

/**
 * 向量索引：file -> { fp, vec }。
 * 只对指纹变化的文档重算，模型换了整体重算（meta.model 不一致即视为失效）。
 */
export function createVectorIndex(options = {}) {
  const model = options.model || "unknown";
  const dim = options.dim || 0;
  const entries = new Map();
  for (const [file, e] of Object.entries(options.entries || {})) entries.set(file, e);

  return {
    version: VECTOR_STORE_VERSION,
    model,
    dim,
    entries,
    toJSON() {
      return {
        version: VECTOR_STORE_VERSION,
        model,
        dim,
        entries: Object.fromEntries(entries),
      };
    },
  };
}

export function loadVectorIndex(json) {
  if (!json || typeof json !== "object" || json.version !== VECTOR_STORE_VERSION) return null;
  return createVectorIndex({ model: json.model, dim: json.dim, entries: json.entries || {} });
}

/** 哪些文档需要（重新）算向量。 */
export function staleDocs(index, docs) {
  if (!index) return docs.slice();
  const out = [];
  for (const d of docs) {
    const e = index.entries.get(d.file);
    const fp = docFingerprint(d.body ?? d.raw ?? "");
    if (!e || e.fp !== fp) out.push(d);
  }
  return out;
}

/**
 * 把 embedding 函数的结果写回索引。
 * embedFn(texts: string[]) => Promise<number[][]>
 */
export async function updateVectors(index, docs, embedFn, opts = {}) {
  const stale = staleDocs(index, docs);
  if (!stale.length) return { updated: 0, index };
  const batchSize = opts.batchSize ?? 16;
  for (let i = 0; i < stale.length; i += batchSize) {
    const batch = stale.slice(i, i + batchSize);
    const texts = batch.map((d) => buildEmbedText(d, opts));
    const vecs = await embedFn(texts);
    for (let k = 0; k < batch.length; k++) {
      const v = vecs[k];
      if (!Array.isArray(v) || !v.length) continue;
      index.entries.set(batch[k].file, {
        fp: docFingerprint(batch[k].body ?? batch[k].raw ?? ""),
        vec: v,
      });
      if (!index.dim) index.dim = v.length;
    }
  }
  // 清理已删除文档的向量
  const live = new Set(docs.map((d) => d.file));
  for (const file of [...index.entries.keys()]) {
    if (!live.has(file)) index.entries.delete(file);
  }
  return { updated: stale.length, index };
}

/** 拼 embedding 输入：标题 + 描述 + 正文首段（比整篇更能代表主题，且快）。 */
export function buildEmbedText(doc, opts = {}) {
  const maxChars = opts.maxChars ?? 1200;
  const head = String(doc.body ?? doc.raw ?? "").slice(0, maxChars);
  const title = doc.title || doc.name || "";
  const desc = doc.description || "";
  return [title, desc, head].filter(Boolean).join("\n").slice(0, maxChars + 400);
}

/**
 * 向量检索：返回 [{file, score}]，score ∈ [0,1]。
 * 若 index 为空或查询向量缺失，返回 []（调用方据此退回词法）。
 */
export function vectorSearch(index, queryVec, opts = {}) {
  if (!index || !queryVec || !queryVec.length) return [];
  const minScore = opts.minScore ?? 0.25;
  const out = [];
  for (const [file, e] of index.entries) {
    if (!e || !Array.isArray(e.vec)) continue;
    const s = cosine(queryVec, e.vec);
    if (s >= minScore) out.push({ file, score: s });
  }
  out.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return out.slice(0, opts.limit ?? 50);
}

/**
 * 混合融合：把词法 RRF 与向量分用加权 RRF 合成。
 *
 * 为什么不用简单加权和：BM25 与 cosine 量纲完全不同（前者无上界，后者 0–1），
 * 直接相加会让某一路主导。RRF 只看秩，天然抗量纲差异。
 */
export function fuseHybrid(lexicalHits, vectorHits, opts = {}) {
  const k = opts.rrfK ?? 1;
  const wLex = opts.weightLexical ?? 1;
  const wVec = opts.weightVector ?? 1;
  const acc = new Map();
  const bump = (file, contribution, lane) => {
    if (!acc.has(file)) acc.set(file, { file, score: 0, lanes: [] });
    const e = acc.get(file);
    e.score += contribution;
    if (!e.lanes.includes(lane)) e.lanes.push(lane);
  };
  lexicalHits.forEach((h, i) => bump(h.file, wLex / (i + 1 + k), "L"));
  vectorHits.forEach((h, i) => {
    // 向量分同时作为置信度微调：同秩下更相关者略高
    const conf = 0.5 + 0.5 * Math.min(1, Math.max(0, h.score));
    bump(h.file, (wVec * conf) / (i + 1 + k), "V");
  });
  return [...acc.values()].sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
}
