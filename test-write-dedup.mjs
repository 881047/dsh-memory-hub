/**
 * test-write-dedup.mjs — v3.9 写入侧防重
 *
 * 同一段正文换一个文件名再写一遍，是重复记忆的主要来源（v3.7.1 清理时
 * 发现 7 组双上游副本）。这里验证：
 *   1. 默认拒绝正文完全相同的第二次写入；
 *   2. 显式 allowDuplicate: true 才放行；
 *   3. 正常写入（正文不同）不受影响。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeCtx } from "./lib/fake-ctx.mjs";

const mod = await import("./lib/index.js");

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-dedup-"));
fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n## 三、按工作方式\n", "utf8");
fs.writeFileSync(
  path.join(dir, ".triggers.md"),
  "# 触发表\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n",
  "utf8"
);

const { ctx, tools } = makeCtx();
mod.apply(ctx, { memoryDir: dir, enableUsageTracking: false, checkScriptDir: "", syncScript: "" });
await new Promise((r) => setTimeout(r, 500));

const write = tools.find((t) => t.name === "memory_write");
const body =
  "## 防重测试\n\n这是一段用于验证写入防重功能的正文，内容包含足够长度的句子，" +
  "以便近似重复检测能够稳定工作，而不是因为过短而被忽略。";

const a = await write.execute({ name: "dup-a", description: "防重测试 A", body, type: "project", confirm: true });
check("首次写入成功", /已写入/.test(a), a.split("\n").slice(0, 4).join(" | "));

const b = await write.execute({ name: "dup-b", description: "防重测试 B", body, type: "project", confirm: true });
check("正文完全相同的第二次写入被拒绝", /完全相同/.test(b) && !/已写入/.test(b), b.split("\n").slice(0, 5).join(" | "));
check("被拒绝的文件没有落盘", !fs.existsSync(path.join(dir, "dup-b.md")));

const c = await write.execute({
  name: "dup-c",
  description: "防重测试 C",
  body,
  type: "project",
  confirm: true,
  allowDuplicate: true,
});
check("allowDuplicate: true 时放行", /已写入/.test(c) && fs.existsSync(path.join(dir, "dup-c.md")));

const stats = tools.find((t) => t.name === "memory_stats");
const s = await stats.execute({});
check("memory_stats 能列出重复正文组", /重复正文组/.test(s) && /dup-a/.test(s), s.split("\n").slice(0, 10).join(" | "));

const d = await write.execute({
  name: "dup-d",
  description: "防重测试 D",
  body: body + "\n\n补充一行不同的内容。",
  type: "project",
  confirm: true,
});
check("正文不同不受防重影响", /已写入/.test(d) && fs.existsSync(path.join(dir, "dup-d.md")));

const e = await write.execute({
  name: "dup-e",
  description: "防重测试 E",
  body: body.replace("验证写入防重", "检验写入防重"),
  type: "project",
  confirm: true,
});
check(
  "高度相似的正文给出提示但仍可写入",
  /已写入/.test(e) && /高度相似/.test(e) && fs.existsSync(path.join(dir, "dup-e.md")),
  e.split("\n").slice(0, 6).join(" | ")
);

const f1 = await write.execute({
  name: "conflict-a",
  description: "冲突测试 A",
  body: "600002 结论不买。",
  type: "project",
  confirm: true,
});
check("冲突基线写入成功", /已写入/.test(f1));

const f2 = await write.execute({
  name: "conflict-b",
  description: "冲突测试 B",
  body: "600002 买入。",
  type: "project",
  confirm: true,
});
check(
  "相反结论给出冲突提示但仍可写入",
  /已写入/.test(f2) && /结论冲突/.test(f2) && /600002/.test(f2),
  f2.split("\n").slice(0, 8).join(" | ")
);

fs.rmSync(dir, { recursive: true, force: true });

console.log("\n" + "=".repeat(60));
console.log(fail === 0 ? "全部通过：写入侧防重" : `失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
