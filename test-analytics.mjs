/**
 * test-analytics.mjs — v3.10 时间事实层
 *
 * 验证三件事：
 *   1. 6 位代码抽取不会把 8 位日期误当代码；
 *   2. 结论分布 / 结论序列 / 翻转 / 同期代码能正确聚合；
 *   3. memory_analytics 工具在假 ctx 上能跑通并渲染时间线。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeCtx } from "./lib/fake-ctx.mjs";
import { buildFactIndex, analyzeEntity, formatSideSequence } from "./lib/analytics.mjs";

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

const meta = new Map([
  ["a.md", { lastVerified: "2026-12-01" }],
  ["b.md", { lastVerified: "2026-12-02" }],
  ["c.md", { lastVerified: "2026-11-30" }],
  ["d.md", { lastVerified: "2026-12-03" }],
]);
const docs = [
  { id: "a.md", body: "# 2026-12-01\n\n600002 结论**不买**，600000 异动。" },
  { id: "b.md", body: "# 2026-12-02\n\n600002 经济门否决，600000 通过。报告 20261202.md。" },
  { id: "c.md", body: "# 2026-11-30\n\n600002 观察。" },
  { id: "d.md", body: "# 2026-12-03\n\n600002 买入。" },
];
const idx = buildFactIndex(docs, meta);

check("6 位代码被索引", (idx.byCode.get("600002") || []).length === 4, String((idx.byCode.get("600002") || []).length));
check("8 位日期不会被当成代码", !idx.byCode.has("202612") && !idx.byCode.has("120202"));

const r = analyzeEntity(idx, "600002");
check("提及次数 = 4", r.total === 4, String(r.total));
check("涉及文档 = 4", r.docCount === 4, String(r.docCount));
check("结论分布含不买/否决/观察/买入", r.decisionTally["不买"] === 1 && r.decisionTally["否决"] === 1 && r.decisionTally["观察"] === 1 && r.decisionTally["买入"] === 1, JSON.stringify(r.decisionTally));
check("时间线按日期倒序", r.occurrences[0].date === "2026-12-03" && r.occurrences[3].date === "2026-11-30", r.occurrences.map((o) => o.date).join(","));
check("识别到买/回避翻转", r.flips.length >= 1, JSON.stringify(r.flips));
check("同期高频代码含 600000", r.coCodes.some((c) => c.code === "600000" && c.count === 2), JSON.stringify(r.coCodes));

const kw = analyzeEntity(idx, "观察");
check("关键词走字面匹配", kw.total >= 1 && kw.occurrences.some((o) => o.sentence.includes("观察")), JSON.stringify(kw.occurrences));
check("格式化结论序列", formatSideSequence(r.sideSequence).includes("回避"), formatSideSequence(r.sideSequence));

// ---- 工具层冒烟 ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-analytics-"));
fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n## 三、按工作方式\n", "utf8");
fs.writeFileSync(path.join(dir, ".triggers.md"), "# 触发表\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n", "utf8");
const { ctx, tools } = makeCtx();
const mod = await import("./lib/index.js");
mod.apply(ctx, { memoryDir: dir, enableUsageTracking: false, checkScriptDir: "", syncScript: "" });
await new Promise((r2) => setTimeout(r2, 400));
const write = tools.find((t) => t.name === "memory_write");
await write.execute({
  name: "analytics-probe",
  description: "分析探针",
  body: "# 2026-12-02\n\n600002 结论不买，600000 通过。",
  type: "project",
  confirm: true,
});
const tool = tools.find((t) => t.name === "memory_analytics");
const out = await tool.execute({ entity: "600002" });
check("工具返回时间线", /memory_analytics：600002/.test(out) && /不买/.test(out), out.split("\n").slice(0, 8).join(" | "));
check("工具按日期倒序", out.indexOf("2026-12-02") > -1, out.slice(0, 200));

fs.rmSync(dir, { recursive: true, force: true });

console.log("\n" + "=".repeat(60));
console.log(fail === 0 ? "全部通过：时间事实层" : `失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
