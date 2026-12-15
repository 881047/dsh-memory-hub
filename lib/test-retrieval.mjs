/**
 * test-retrieval.mjs — 用真实统一库验证四路召回
 * 运行：node test-retrieval.mjs
 *
 * 库位置不硬编码：由 test-paths.mjs 统一解析
 * （`$DSH_MEMORY_HUB_DIR` → `<盘>\agent-memory\dsh` → `~/.dsh/memory` 回退）。
 */
import fs from "node:fs";
import path from "node:path";
import { retrieve, prepareRetrieval, parseTriggers, parseIndex, extractHeadings, estimateTokens, truncateByBudget, tokenize, DEFAULT_RETRIEVAL } from "./retrieval.mjs";
import { detectRealDir, pathQuery } from "./test-paths.mjs";

const HUB = detectRealDir();

/**
 * 路径类查询样本：盘符从**实际库位置**推导，不写死 `D:\`。
 * 语义不变（带绝对路径的提问也能命中项目记忆），但换事后仍然成立。
 */
const PATH_QUERY = pathQuery(undefined, HUB);

function read(p) {
  try { return fs.readFileSync(p, "utf8"); } catch { return ""; }
}

const indexText = read(path.join(HUB, "MEMORY.md"));
const triggerText = read(path.join(HUB, ".triggers.md"));
const manifest = JSON.parse(read(path.join(HUB, ".hub-manifest.json")) || "{}");

const indexRows = parseIndex(indexText);
const triggers = parseTriggers(triggerText);
const metaByFile = new Map((manifest.entries || []).map((e) => [e.file, e]));

const docs = [];
for (const f of fs.readdirSync(HUB)) {
  if (!f.endsWith(".md") || f === "MEMORY.md" || f.startsWith(".") || f.startsWith("_backup")) continue;
  const raw = read(path.join(HUB, f));
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const body = m ? raw.slice(m[0].length) : raw;
  const headings = extractHeadings(body).map((h) => h.slice(h.indexOf("|") + 1)).join("\n");
  docs.push({ id: f, body, headings, fields: {} });
}
/** 本机库是派生库，篇目集合随上游漂移：断言只在目标篇目存在时才判定（SKIP 不算失败）。 */
const haveIds = new Set(docs.map((d) => d.id));

console.log("=== 库统计 ===");
console.log("docs:", docs.length, "| indexRows:", indexRows.length, "| triggers:", triggers.length, "| manifest:", metaByFile.size);
console.log("总字节:", docs.reduce((a, d) => a + Buffer.byteLength(d.body), 0));
console.log("总 token 估算:", docs.reduce((a, d) => a + estimateTokens(d.body), 0));

const QUERIES = [
  "我上次说记忆要落在哪个库",
  PATH_QUERY,
  "DEMO DOC 改前端要注意什么",
  "怎么防止 git 对象丢失",
  "验收基线应该怎么定",
  "写 bat 文件路径会被吃掉怎么办",
  "测试基线到底是多少 passed",
  "计划任务弹窗怎么静默",
  "今天天气怎么样",
];

let failures = 0;
console.log("\n=== 检索结果 ===");
for (const q of QUERIES) {
  const t0 = performance.now();
  const { hits, laneCounts } = retrieve({ docs, triggers, indexRows, metaByFile, query: q });
  const ms = (performance.now() - t0).toFixed(1);
  const top = hits.slice(0, 3);
  console.log(`\n【${q}】 ${ms}ms  lanes=${JSON.stringify(laneCounts)}  hits=${hits.length}`);
  if (!top.length) {
    console.log("  （无命中）");
  } else {
    for (const h of top) {
      console.log(`  ${h.score}  [${h.lanes.join("")}]  ${h.file}  (${h.type}/${h.tier})${h.needsReview ? " NEEDS_REVIEW" : ""}`);
    }
  }
}

// ---- 断言：关键查询必须命中正确的篇目
console.log("\n=== 断言 ===");
const CASES = [
  { q: "我上次说记忆要落在哪个库", expect: "feedback-memory-sync-goes-to-global-store.md" },
  { q: PATH_QUERY, expect: "fterm-futures-terminal.md" },
  { q: "怎么防止 git 对象丢失", expect: "git-object-loss-defense.md" },
  { q: "写 bat 文件路径会被吃掉怎么办", expect: "write-bat-byte-safety.md" },
  { q: "计划任务弹窗怎么静默", expect: "win-scheduled-tasks-silent.md" },
];
for (const c of CASES) {
  const { hits } = retrieve({ docs, triggers, indexRows, metaByFile, query: c.q });
  const top3 = hits.slice(0, 3).map((h) => h.file);
  if (!haveIds.has(c.expect)) {
    console.log(`SKIP  「${c.q}」 → 本机库无 ${c.expect}（派生库篇目随上游漂移，非回归）`);
    continue;
  }
  const ok = top3.includes(c.expect);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  「${c.q}」 → top3=${JSON.stringify(top3)}  期望含 ${c.expect}`);
}

// ---- 断言：无关查询不该有高分命中
{
  const { hits } = retrieve({ docs, triggers, indexRows, metaByFile, query: "今天天气怎么样" });
  const strong = hits.filter((h) => h.score > 0.2);
  const ok = strong.length === 0;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  无关查询「今天天气怎么样」强命中数=${strong.length}（应为 0）`);
}

// ---- 断言：101KB 长文不能靠体量霸榜（对无关查询）
{
  const { hits } = retrieve({ docs, triggers, indexRows, metaByFile, query: "Python 装饰器怎么写" });
  const first = hits[0];
  const ok = !first || first.file !== "example-style-guide.md";
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  长文封顶：无关查询首条=${first ? first.file : "(无)"}（不应是 example-style-guide.md）`);
}

// ---- 断言：图邻接能带回「答案在链接里」的篇目
{
  const { hits } = retrieve({ docs, triggers, indexRows, metaByFile, query: "DEMO DOC 改动纪律" });
  const dLane = hits.filter((h) => h.lanes.includes("D"));
  console.log(`INFO  图邻接补充 ${dLane.length} 篇: ${dLane.slice(0, 3).map((h) => h.file).join(", ") || "(无)"}`);
}

// ---- 断言：截断器行为
{
  const big = docs.find((d) => d.id === "example-style-guide.md");
  if (!big) {
    console.log("SKIP  截断器：本机库无 example-style-guide.md（长文样本缺失，非回归）");
  } else {
    const r = truncateByBudget(big.body, 2000);
    const ok = r.truncated && estimateTokens(r.text) < estimateTokens(big.body);
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  截断器：原文 ${estimateTokens(big.body)} token → 返回 ${estimateTokens(r.text)} token，truncated=${r.truncated}`);
  }
}

// ---- 断言：中文切片确实产出 2–4 字
{
  const t = tokenize("记忆库");
  const ok = t.includes("记忆") && t.includes("记忆库") && t.includes("忆库");
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  中文切片: ${JSON.stringify(t)}`);
}

// ---- 断言：Lane E（文件名直配）
//
// 为什么这条必须存在：`tokenize("feedback-no-hardcoded-paths")` 把整个 kebab 串
// 当成**一个 token**，而正文里不存在这个字面串 ⇒ A/B/C 全 0、闸门判「库里没有」。
// 实测过：拿完整文件名 `memory_search` 返回「没有相关记忆」，但
// `memory_recall(file=...)` 明明能取到。这是**少了一条召回通道**，不是闸门太严。
{
  const cases = [
    "feedback-no-hardcoded-paths",
    "feedback-no-hardcoded-paths.md",
    "feedback-atomic-write-breaks-symlinks",
    "cross-project-example",
    "example-style-guide",
  ].filter((q) => haveIds.has(q.replace(/\.md$/i, "") + ".md"));
  if (!cases.length) {
    console.log("SKIP  Lane E 文件名直配：本机库无上述样本篇目（非回归）");
  }
  let bad = 0;
  const detail = [];
  for (const q of cases) {
    const stem = q.replace(/\.md$/i, "");
    const { hits } = retrieve({ docs, triggers, indexRows, metaByFile, query: q });
    const top = hits[0];
    const ok = Boolean(top && top.file === stem + ".md");
    if (!ok) {
      bad++;
      detail.push(`${q} → ${top ? top.file : "(无)"}`);
    }
  }
  if (bad) failures++;
  if (cases.length) {
    console.log(
      `${bad === 0 ? "PASS" : "FAIL"}  Lane E 文件名直配：${cases.length} 条查询全部首条命中` +
        (bad ? `（失败 ${bad}: ${detail.join("; ")}）` : ""),
    );
  }

  // 反向：文件名 Lane 不能把无关查询也拉进来
  const { hits: h2 } = retrieve({ docs, triggers, indexRows, metaByFile, query: "今天天气怎么样" });
  const ok2 = !h2.some((h) => h.lanes.includes("E"));
  if (!ok2) failures++;
  console.log(`${ok2 ? "PASS" : "FAIL"}  Lane E 不误触发（无关查询无 E 命中）`);

  // 文件名命中必须绕过证据闸门（否则这条 Lane 等于白加）
  const gateFile = "feedback-no-hardcoded-paths.md";
  if (!haveIds.has(gateFile)) {
    console.log("SKIP  Lane E 绕过闸门：本机库无 feedback-no-hardcoded-paths.md（非回归）");
  } else {
    const { hits: h3 } = retrieve({ docs, triggers, indexRows, metaByFile, query: "feedback-no-hardcoded-paths" });
    const ok3 = h3.some((h) => h.file === gateFile && h.lanes.includes("E"));
    if (!ok3) failures++;
    console.log(`${ok3 ? "PASS" : "FAIL"}  文件名命中绕过证据闸门且标注 E lane`);
  }
}

// ---- 断言：retrieve() 与 prepareRetrieval().search() 完全同形同值（自包含语料，不依赖本机库）
//
// 这条是本次性能重构的核心契约：`retrieve()` 只是 `prepareRetrieval(...).search(...)` 的薄封装。
// 用一段 8 篇的合成语料，覆盖 A 触发表 / B 索引行 / C 正文 / D wiki-link / E 文件名五条 Lane。
{
  const fxDocs = [
    { id: "alpha-memory.md", headings: "标题 小节", body: "记忆库 写在 统一 全局 位置\n参见 [[beta-memory.md]] 。\n检索 记忆 测试 基线" },
    { id: "beta-memory.md", headings: "标题 小节", body: "检索 算法 融合 RRF 排序\n参见 [[gamma-notes.md]] 。\n记忆 检索 测试 基线" },
    { id: "gamma-notes.md", headings: "标题 小节", body: "测试 基线 passed 数量 验收\n参见 [[alpha-memory.md]] 。\n记忆 检索 测试 基线" },
    { id: "delta-workbuddy.md", headings: "标题 小节", body: "workbuddy 用户 画像 记忆 同步\n记忆 检索 测试 基线" },
    { id: "epsilon-git.md", headings: "标题 小节", body: "git 对象 丢失 防御 备份 bat 路径\n记忆 检索 测试 基线" },
    { id: "zeta-schedule.md", headings: "标题 小节", body: "计划任务 弹窗 静默 隐藏\n记忆 检索 测试 基线" },
    { id: "eta-quant.md", headings: "标题 小节", body: "量化 示例集 阈值 活跃度 纪律\n参见 [[beta-memory.md]] 。\n记忆 检索 测试 基线" },
    { id: "theta-no-hardcoded-paths.md", headings: "标题 小节", body: "硬编码 路径 反模式 绝对路径\n记忆 检索 测试 基线" },
  ];
  const now = Date.UTC(2026, 11, 10, 7, 15, 7);
  const fxMeta = new Map(
    fxDocs.map((d, i) => [
      d.id,
      {
        file: d.id,
        type: ["project", "feedback", "discipline"][i % 3],
        kind: "semantic",
        tier: i % 2 ? "resident" : "on-demand",
        lastVerified: new Date(now - i * 40 * 86400000).toISOString(),
        reviewAfter: i % 3 === 0 ? new Date(now - 86400000).toISOString() : new Date(now + 86400000).toISOString(),
      },
    ]),
  );
  const fxRows = fxDocs.map((d, i) => ({ file: d.id, title: d.id.replace(/\.md$/, ""), summary: i % 2 ? "索引摘要 git 任务 量化" : "索引摘要 记忆 检索 融合" }));
  const fxTriggers = fxDocs.map((d, i) => ({ file: d.id, trigger: `当任务命中 记忆 检索 项目 时；典型场景：${i % 2 ? "计划任务 静默" : "记忆库 位置"} 第${i}行` }));
  const fxInput = { docs: fxDocs, metaByFile: fxMeta, indexRows: fxRows, triggers: fxTriggers };
  const fxQueries = ["记忆库 位置", "alpha-memory", "theta-no-hardcoded-paths.md", "git 对象丢失", "计划任务 静默", "量化 阈值 活跃度", "完全不相关 的 查询 xyz"];

  const round6 = (v) => (typeof v === "number" ? Number(v.toFixed(6)) : v);
  const canon = (r) => ({
    laneCounts: r.laneCounts,
    hits: r.hits.map((h) => {
      const o = {};
      for (const k of Object.keys(h).sort()) o[k] = Array.isArray(h[k]) ? h[k].slice() : round6(h[k]);
      return o;
    }),
  });

  let bad = 0;
  let sameIdentityHits = 0;
  for (const q of fxQueries) {
    const direct = canon(retrieve({ ...fxInput, query: q, nowMs: now }));
    const prepared = prepareRetrieval(fxInput);
    const viaPrep = canon(prepared.search(q, now));
    if (JSON.stringify(direct) !== JSON.stringify(viaPrep)) {
      bad++;
      console.log(`  FAIL 等价性 q="${q}": retrieve 与 prepared 不一致`);
    }
    // 同一 prepared 对象重复查询必须稳定（无跨查询状态泄漏）
    if (JSON.stringify(viaPrep) !== JSON.stringify(canon(prepared.search(q, now)))) {
      bad++;
      console.log(`  FAIL 等价性 q="${q}": 同一 prepared 重复查询结果漂移`);
    }
    sameIdentityHits += direct.hits.length;
  }
  if (bad) failures++;
  console.log(
    `${bad === 0 ? "PASS" : "FAIL"}  retrieve() ≡ prepareRetrieval().search()：${fxQueries.length} 条查询逐字段一致（hits=${sameIdentityHits}）`,
  );

  // needsReview / 时间衰减必须按传入 search 的 nowMs 现算
  {
    const p = prepareRetrieval(fxInput);
    const sig = (r) => r.hits.map((h) => `${h.file}:${h.needsReview}`).join(",");
    const early = p.search("git 对象丢失", now - 400 * 86400000);
    const late = p.search("git 对象丢失", now + 400 * 86400000);
    const ok = early.hits.length > 0 && sig(early) !== sig(late) && p.search("git 对象丢失", now + 400 * 86400000).hits.every((h) => h.needsReview === true);
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  needsReview 按传入 nowMs 现算：${sig(early)} → ${sig(late)}`);
  }

  // 配置覆盖走的是各自的 prepared（指纹进缓存键，不串味）
  {
    const base = retrieve({ ...fxInput, query: "阈值 活跃度", nowMs: now });
    const tuned = canon(retrieve({ ...fxInput, retrieval: { rrfK: 2 }, query: "阈值 活跃度", nowMs: now }));
    const p = prepareRetrieval({ ...fxInput, retrieval: { rrfK: 2 } });
    const ok = JSON.stringify(tuned) === JSON.stringify(canon(p.search("阈值 活跃度", now)));
    const changed = JSON.stringify(canon(base)) !== JSON.stringify(tuned);
    if (!ok || !changed) failures++;
    console.log(`${ok && changed ? "PASS" : "FAIL"}  配置覆盖（rrfK=2）各自预构建、结果与 retrieve 一致`);
  }
}

console.log(`\n=== ${failures === 0 ? "全部通过" : failures + " 项失败"} ===`);
process.exit(failures === 0 ? 0 : 1);
