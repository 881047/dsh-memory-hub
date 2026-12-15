/**
 * test-v35-features.mjs — v3.5 鲁棒性 / 时效 / 一致性 回归
 *
 * 覆盖五件事：
 *   1. 查询侧证据分组：同一段文字切出来的多个切片只算一条证据（修误报）
 *   2. 模糊兜底：拼写错误的查询在 0 命中时用编辑距离找回
 *   3. 取值冲突扫描：同一 key 不同数值会被标出来
 *   4. 日期意图：点名完整日期时，同日记忆加权
 *   5. 正文哈希去重：摘要不同但正文逐字相同的副本会被折叠
 */
import {
  prepareRetrieval,
  contentTerms,
  editDistance,
  DEFAULT_RETRIEVAL,
} from "./lib/retrieval.mjs";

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

function prep(docs, opts = {}) {
  const indexRows = docs.map((d) => ({ file: d.id, title: d.title || d.id, summary: d.summary || "" }));
  const metaByFile = new Map(docs.map((d) => [d.id, { type: d.type || "project", lastVerified: d.date || "" }]));
  return prepareRetrieval({
    docs: docs.map((d) => ({ id: d.id, body: d.body, headings: d.headings || "" })),
    indexRows,
    triggers: [],
    metaByFile,
    retrieval: { ...DEFAULT_RETRIEVAL, ...opts },
  });
}

console.log("\n== 1. 查询侧证据分组 ==");

{
  const terms = contentTerms("帮我写一首关于秋天的诗", DEFAULT_RETRIEVAL);
  check("停用词整段挖掉后不再有「写一」「一首关于」", !terms.some((t) => t.includes("一首") || t === "写一"), terms.join("/"));
  check("保留真正的主题词「秋天的诗」", terms.includes("秋天的诗"), terms.join("/"));
}

{
  const p = prep([
    { id: "noise.md", body: "今天的天气很好，顺手写一条 warning 日志。" },
    { id: "poem.md", body: "秋天的诗写了三稿，最后一稿定在十月。" },
  ]);
  const r = p.search("帮我写一首关于秋天的诗");
  const files = r.hits.map((h) => h.file);
  check("只含「今天的 / 写一条」的文档不再误报", !files.includes("noise.md"), files.join(","));
  check("真正写了「秋天的诗」的文档仍然命中", files.includes("poem.md"), files.join(","));
}

console.log("\n== 2. 模糊兜底 ==");

{
  check("编辑距离基本正确", editDistance("记忉插件", "记忆插件") === 1 && editDistance("abc", "abc") === 0);
  const p = prep([{ id: "install.md", body: "记忆插件的安装步骤：先装依赖，再改配置。" }]);
  const exact = p.search("记忆插件怎么安装");
  check("精确查询仍走正常通道", exact.hits.length === 1 && exact.hits[0].lanes.join("") !== "F");
  const fuzzy = p.search("记忉插件的部署流程");
  check("错别字查询能被找回", fuzzy.hits.length === 1 && fuzzy.hits[0].file === "install.md", JSON.stringify(fuzzy.hits.map((h) => h.file)));
  check("标记为 F 通道并给出映射", fuzzy.hits[0] && fuzzy.hits[0].lanes.includes("F") && fuzzy.hits[0].fuzzy && fuzzy.hits[0].fuzzy[0][1] === "记忆插件", JSON.stringify(fuzzy.hits[0] && fuzzy.hits[0].fuzzy));
}

{
  const p = prep([{ id: "install.md", body: "记忆插件的安装步骤。" }], { enableFuzzy: false });
  const r = p.search("记忉插件的部署流程");
  check("enableFuzzy=false 时不做模糊兜底", r.hits.length === 0, JSON.stringify(r.hits.map((h) => h.file)));
}

console.log("\n== 3. 取值冲突扫描 ==");

{
  const p = prep([
    { id: "old.md", body: "回测基线：0.5\n这是旧口径。" },
    { id: "new.md", body: "回测基线：0.8\n这是新口径。" },
    { id: "same.md", body: "回测基线：0.8\n与 new 相同。" },
  ]);
  const r = p.search("回测基线");
  const oldHit = r.hits.find((h) => h.file === "old.md");
  const newHit = r.hits.find((h) => h.file === "new.md");
  check("旧篇被标出冲突", oldHit && oldHit.conflicts.length === 1 && oldHit.conflicts[0].key === "回测基线", JSON.stringify(oldHit && oldHit.conflicts));
  check("冲突对象指向取值不同的新篇", oldHit && oldHit.conflicts[0].others.some((o) => o.file === "new.md" && o.value === "0.8"), JSON.stringify(oldHit && oldHit.conflicts[0]));
  check("取值相同的两篇不算冲突", newHit && newHit.conflicts.every((c) => c.others.every((o) => o.value !== "0.8")), JSON.stringify(newHit && newHit.conflicts));
}

console.log("\n== 4. 日期意图 ==");

{
  const p = prep([
    { id: "d-2026-11-02.md", body: "卖出 600000 全部 300 股。", date: "2026-11-02" },
    { id: "d-2026-11-03.md", body: "卖出 600000 全部 300 股。", date: "2026-11-03" },
  ]);
  const r = p.search("2026-11-02 卖出 600000");
  check("点名日期的同日记忆排第一", r.hits[0] && r.hits[0].file === "d-2026-11-02.md", JSON.stringify(r.hits.map((h) => h.file)));
}

{
  const p = prep([
    { id: "d-2026-11-02.md", body: "卖出 600000 全部 300 股。", date: "2026-11-02" },
    { id: "d-2026-11-03.md", body: "卖出 600000 全部 300 股。", date: "2026-11-03" },
  ], { enableDateIntent: false });
  const r = p.search("2026-11-02 卖出 600000");
  check("enableDateIntent=false 时按原排序（不强制同日优先）", r.hits.length === 2, JSON.stringify(r.hits.map((h) => h.file)));
}

console.log("\n== 5. 正文哈希去重 ==");

{
  const longBody = "回测纪律：必须使用同一套数据口径。".repeat(80);
  const p = prep([
    { id: "copy-a.md", title: "副本 A", summary: "摘要完全不同 A", body: longBody },
    { id: "copy-b.md", title: "副本 B", summary: "摘要完全不同 B", body: longBody },
    { id: "other.md", title: "其他", summary: "别的内容", body: "完全无关的另一篇文档。" },
  ]);
  const r = p.search("回测纪律");
  const keeper = r.hits.find((h) => h.file === "copy-a.md" || h.file === "copy-b.md");
  check("正文相同的副本被折叠", r.hits.filter((h) => h.file.startsWith("copy-")).length === 1, JSON.stringify(r.hits.map((h) => h.file)));
  check("折叠清单记录了另一篇", keeper && keeper.duplicates.length === 1, JSON.stringify(keeper && keeper.duplicates));
}

console.log("\n== 6. 短关键词与共现扩展 ==");

{
  const p = prep([
    { id: "a.md", body: "止损纪律：单笔亏损超过 2% 必须离场。" },
    { id: "b.md", body: "仓位管理：单票不超过三成。" },
  ]);
  const r = p.search("止损");
  check("单个关键词「止损」不再返回 0 篇", r.hits.length >= 1 && r.hits[0].file === "a.md", JSON.stringify(r.hits.map((h) => h.file)));
}

{
  const p = prep([
    { id: "num.md", body: "给接口加了数字核对，结论只随响应返回。" },
    { id: "life.md", body: "目标是打造一个可以持续自我进化的数字生命。" },
  ]);
  const r = p.search("数字生命");
  const files = r.hits.map((h) => h.file);
  check("4 字关键词必须整词出现，只含「数字」的文档不再命中", !files.includes("num.md"), files.join(","));
  check("真正写了「数字生命」的文档仍然命中", files.includes("life.md"), files.join(","));
}

{
  const p = prep([
    { id: "obs.md", body: "本机部署 OBS Studio 33.0.0，用于录屏。" },
    { id: "mem.md", body: "记忆插件部署在 desktop profile 的 node_modules 下。" },
  ]);
  const r = p.search("记忆插件 部署");
  const files = r.hits.map((h) => h.file);
  check("多词查询只匹配到「部署」时不再靠单稀有词蒙混", !files.includes("obs.md"), files.join(","));
  check("真正写了「记忆插件 部署」的文档仍然命中", files.includes("mem.md"), files.join(","));
}

{
  const p = prep([
    { id: "noise.md", body: "今天的天气很好，顺手写一条 warning 日志。" },
    { id: "poem.md", body: "秋天的诗写了三稿，最后一稿定在十月。" },
  ]);
  const r = p.search("帮我写一首关于秋天的诗");
  const files = r.hits.map((h) => h.file);
  check("长句里的主题词仍命中真正写它的文档", files.includes("poem.md"), files.join(","));
  check("长句里的内部切片不再放行无关文档", !files.includes("noise.md"), files.join(","));
}

console.log("\n== 7. 否定词与时间意图 ==");

{
  const p = prep([
    { id: "noise.md", body: "不要另立容器表，也不要用裸名 + 递归猜。" },
    { id: "target.md", body: "不要用云盘同步文件，改用本地备份目录。" },
  ]);
  const r = p.search("不要用云盘同步文件");
  const files = r.hits.map((h) => h.file);
  check("否定词「不要」不再把无关文档当成证据", !files.includes("noise.md"), files.join(","));
  check("真正写「云盘同步」的文档仍然命中", files.includes("target.md"), files.join(","));
}

{
  const p = prep([
    { id: "old.md", date: "2026-10-01", body: "回测结论：A 版本年化 5%。" },
    { id: "new.md", date: "2026-12-01", body: "回测结论：B 版本年化 8%。" },
  ]);
  const r = p.search("最新的回测结论");
  check("问「最新」时优先返回日期更新的记忆", r.hits.length >= 2 && r.hits[0].file === "new.md", r.hits.map((h) => h.file).join(","));
}

console.log("\n" + "=".repeat(60));
if (fail === 0) console.log("全部通过：v3.5 鲁棒性 / 时效 / 一致性");
else console.log("失败 " + fail + " 项");
console.log("=".repeat(60));
process.exit(fail === 0 ? 0 : 1);

