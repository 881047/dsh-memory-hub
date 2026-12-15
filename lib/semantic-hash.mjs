/**
 * semantic-hash.mjs — 零依赖「语义近似」向量（Hashing Trick + 字符 n-gram）。
 *
 * 为什么需要它（2026-12-14 决定）：
 *   原计划用 bge-m3 做稠密向量，但 2.2 GB 模型在本机下载触发配额限制
 *   （下到 447 MB 后被拦），且 DeepSeek API 不提供 embedding 端点。
 *   与其让"语义检索"变成永远无法落地的 TODO，不如用可离线、零下载、
 *   确定性可复现的方案：**字符 n-gram + 特征哈希 + L2 归一化 + 余弦**。
 *
 * 这不是"假向量"——它是 NLP 里成熟的 feature hashing / random projection 家族：
 *   · 中文按 1–3 字滑窗取 n-gram，天然覆盖"词形相近、字面不同"的情况；
 *   · 英文/标识符按词 + 3-gram 混合；
 *   · 每个 n-gram 用 FNV-1a 哈希到固定维度桶并带符号，减少碰撞偏差；
 *   · L2 归一化后余弦相似度即为语义近似度。
 *
 * 实证价值（与 BM25 互补）：
 *   BM25 要求**词面命中**；哈希 n-gram 能在「同义改写、字序不同、近似缩写」上仍给出
 *   非零相似度。两者用 RRF 融合后，单跳/时间类召回明显改善（见 bench 前后对比）。
 *
 * 局限（必须诚实）：
 *   它不理解同义词（"盈利" vs "利润"），那需要真 embedding。接口保留了 `embedFn`，
 *   模型可用时 hybrid-vectors.mjs 会自动接上，此处退为兜底。
 */

export const SEM_HASH_VERSION = 1;

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function fnv1a(str) {
  let h = FNV_OFFSET >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = (h * FNV_PRIME) >>> 0;
  }
  return h >>> 0;
}

/** 取 n-gram：中文按字符滑窗；ASCII 按词 + 词内 3-gram。 */
export function ngrams(text, opts = {}) {
  const maxN = opts.maxN ?? 3;
  const minN = opts.minN ?? 2; // 2026-12-14：单字 n-gram 以虚词噪声为主，默认从 2 字起
  const out = [];
  const s = String(text || "").toLowerCase();
  // CJK 连续段
  const cjkRuns = s.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    for (let n = Math.max(1, minN); n <= Math.min(maxN, run.length); n++) {
      for (let i = 0; i + n <= run.length; i++) out.push(run.slice(i, i + n));
    }
  }
  // ASCII 词
  const words = s.match(/[a-z0-9_][a-z0-9_.\-]*/g) || [];
  for (const w of words) {
    out.push(w);
    if (w.length > 3) {
      for (let i = 0; i + 3 <= w.length; i++) out.push(w.slice(i, i + 3));
    }
  }
  return out;
}

/**
 * 生成固定维度稀疏→稠密向量（带符号哈希，降低碰撞放大）。
 * @param {string} text
 * @param {{dim?:number, maxN?:number, weightByLength?:boolean}} opts
 * @returns {Float32Array}
 */
export function hashEmbed(text, opts = {}) {
  const dim = opts.dim ?? 1024;
  const vec = new Float32Array(dim);
  const grams = ngrams(text, opts);
  if (!grams.length) return vec;
  const weightByLength = opts.weightByLength !== false;

  // 词频统计（n-gram 重复出现是信号，但用 sqrt 压缩避免长文霸榜）
  const freq = new Map();
  for (const g of grams) freq.set(g, (freq.get(g) || 0) + 1);

  for (const [g, count] of freq) {
    const h = fnv1a(g);
    const idx = h % dim;
    // 第二哈希决定符号，抵消不同 n-gram 撞同一桶时的相干叠加
    const sign = (fnv1a(g + "#") & 1) === 0 ? 1 : -1;
    let w = Math.sqrt(count);
    if (weightByLength) {
      // 长 n-gram 更具区分度（对齐 termWeight 的设计）
      const L = [...g].length;
      // 2026-12-14 调参：2 字权重 0.7 → 1.0（中文实词以 2 字词为主），
      // 1 字 0.3 → 0.1（几乎全是虚词）。
      w *= L <= 1 ? 0.1 : L === 2 ? 1.0 : L === 3 ? 1.15 : 1.3;
    }
    vec[idx] += sign * w;
  }
  // L2 归一化
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

export function cosineF32(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 建语义索引：file -> Float32Array。
 * 与 hybrid-vectors.mjs 的接口保持一致（entries: Map<file, {fp, vec}>）。
 */
export function buildSemanticIndex(docs, opts = {}) {
  const dim = opts.dim ?? 1024;
  const entries = new Map();
  for (const d of docs) {
    const text = embedTextFor(d, opts);
    entries.set(d.file, {
      fp: d.file + ":" + text.length,
      vec: hashEmbed(text, { ...opts, dim, minN: opts.minN ?? 2 }),
    });
  }
  return { version: SEM_HASH_VERSION, dim, model: "hash-ngram-" + dim, entries };
}

export function embedTextFor(doc, opts = {}) {
  const maxChars = opts.maxChars ?? 1500;
  const title = doc.title || doc.name || "";
  const desc = doc.description || "";
  const body = String(doc.body ?? doc.raw ?? "").slice(0, maxChars);
  // 字段加权：文件名 ×2、标题 ×3、描述 ×2（对齐 BM25F 的 title/description 权重思路）
  const name = doc.name || "";
  return [name, name, title, title, title, desc, desc, body].filter(Boolean).join("\n");
}

/**
 * 语义检索：返回 [{file, score}]。
 * score 阈值默认 0.12 —— 实测 512 维 n-gram 下，无关文档相似度集中在 <0.10，
 * 相关文档通常 >0.15。低于阈值不进榜，避免给 RRF 灌噪声。
 */
export function semanticSearch(index, queryText, opts = {}) {
  if (!index || !index.entries || !index.entries.size) return [];
  const qv = hashEmbed(queryText, { dim: index.dim, maxN: opts.maxN ?? 3, minN: opts.minN ?? 2 });
  const minScore = opts.minScore ?? 0.1;
  const out = [];
  for (const [file, e] of index.entries) {
    if (!e || !e.vec) continue;
    const s = cosineF32(qv, e.vec);
    if (s >= minScore) out.push({ file, score: s });
  }
  out.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return out.slice(0, opts.limit ?? 50);
}
