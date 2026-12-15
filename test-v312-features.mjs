/**
 * test-v312-features.mjs — v3.12 实体别名（代码 ↔ 公司名）
 *
 * 场景：日志里同一标的有时写代码（600007），有时写名称（示例科技）。
 * 用户用名称查代码日志，或用代码查名称日志，词面都对不上。
 * v3.12 从正文自动抽取「6 位代码 + 带后缀公司名」，做双向查询扩展。
 */
import { buildEntityAliases, retrieve, DEFAULT_RETRIEVAL } from "./lib/retrieval.mjs";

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

const docs = [
  { id: "a.md", body: "600007 示例科技（主力 20 日 -19.4 亿）破例。", headings: "" },
  { id: "b.md", body: "600007 回调，封单塌陷。", headings: "" },
  { id: "c.md", body: "示例科技 今日回调，主力净流出。", headings: "" },
];
const al = buildEntityAliases(docs);
check("抽出 示例科技=600007", al.nameToCode.get("示例科技") === "600007", JSON.stringify([...al.nameToCode]));
check("不会把「被首窗记过」当公司名", !al.nameToCode.has("被首窗记过"), JSON.stringify([...al.nameToCode]));

const cfg = { ...DEFAULT_RETRIEVAL, enableEntityAliases: true };
// 名称查代码日志：b.md 只写 600007，没有「示例科技」
const r1 = retrieve({ docs, indexRows: [], triggers: [], metaByFile: new Map(), query: "示例科技 回调", retrieval: cfg });
check("名称查询能召回只写代码的文档", r1.hits.some((h) => h.file === "b.md"), JSON.stringify(r1.hits.slice(0, 3).map((h) => h.file)));

// 代码查名称日志：c.md 只写「示例科技」，没有 600007
const r2 = retrieve({ docs, indexRows: [], triggers: [], metaByFile: new Map(), query: "600007 回调", retrieval: cfg });
check("代码查询能召回只写名称的文档", r2.hits.some((h) => h.file === "c.md"), JSON.stringify(r2.hits.slice(0, 3).map((h) => h.file)));

// v3.13：人工别名表补自动抽取覆盖不到的映射（正文从未同句出现）
const manualDocs = [{ id: "d.md", body: "600000 冲高回落，量能放大。", headings: "" }];
const mal = buildEntityAliases(manualDocs, { "600000": ["示例甲", "示例集团"] });
check("人工别名被合并", mal.nameToCode.get("示例甲") === "600000" && mal.codeToNames.get("600000").includes("示例集团"), JSON.stringify([...mal.nameToCode]));
check("非法代码被忽略", buildEntityAliases([], { abc123: ["某公司"] }).nameToCode.size === 0, "不应注入");

const r3 = retrieve({
  docs: manualDocs,
  indexRows: [],
  triggers: [],
  metaByFile: new Map(),
  query: "示例甲 怎么走",
  retrieval: cfg,
  manualAliases: { "600000": ["示例甲"] },
});
check("人工别名让「示例甲」召回只写代码的文档", r3.hits.some((h) => h.file === "d.md"), JSON.stringify(r3.hits.map((h) => h.file)));

const r4 = retrieve({
  docs: manualDocs,
  indexRows: [],
  triggers: [],
  metaByFile: new Map(),
  query: "示例甲 怎么走",
  retrieval: cfg,
});
check("没有人工别名时「示例甲」仍召回不到", r4.hits.length === 0, JSON.stringify(r4.hits.map((h) => h.file)));

console.log("\n" + "=".repeat(60));
console.log(fail === 0 ? "全部通过：实体别名" : `失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
