/**
 * test-v318-features.mjs — 周记（digest-*）检索降权与派生标注
 *
 * 场景：周记把多天的代码聚合在一篇里，BM25 词频天然高于任何单日日志。
 * 若不处理，查一个代码时周记会压过原始日志，模型读到的是二手摘要。
 * v3.18：digest-* 默认乘 digestPenalty，命中标注「摘要（派生）」并给出原文链接。
 */
import { retrieve, DEFAULT_RETRIEVAL } from "./lib/retrieval.mjs";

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
  {
    id: "quant-2026-12-02.md",
    body: "# 2026-12-02\n\n600000 通过，权重 10%。",
    headings: "",
  },
  {
    id: "digest-2026-12-02.md",
    body: "600000 通过。600000 观察。600010 否决。600001 跳过。\n\n来源：[[quant-2026-12-02]]",
    headings: "",
  },
];
const base = { docs, indexRows: [], triggers: [], metaByFile: new Map() };

const r = retrieve({ ...base, query: "600000" });
const files = r.hits.map((h) => h.file);
check("原始日志排在周记之前", files.indexOf("quant-2026-12-02.md") < files.indexOf("digest-2026-12-02.md"), JSON.stringify(files));
check("周记仍保留在结果里", files.includes("digest-2026-12-02.md"), JSON.stringify(files));

const dh = r.hits.find((h) => h.file === "digest-2026-12-02.md");
check("周记标记为派生摘要", dh && dh.derived === true, JSON.stringify(dh));
check("周记带原始日志来源", dh && dh.sources && dh.sources.includes("quant-2026-12-02"), JSON.stringify(dh && dh.sources));

const r1 = retrieve({ ...base, query: "600000", retrieval: { ...DEFAULT_RETRIEVAL, digestPenalty: 1 } });
const dh1 = r1.hits.find((h) => h.file === "digest-2026-12-02.md");
check("digestPenalty=1 时不降权", dh && dh1 && dh1.score > dh.score, `${dh && dh.score} vs ${dh1 && dh1.score}`);

console.log("\n" + "=".repeat(60));
console.log(fail === 0 ? "全部通过：周记降权" : `失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
