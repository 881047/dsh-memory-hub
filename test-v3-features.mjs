/**
 * test-v3-features.mjs — v3.0 检索能力回归
 *
 * 覆盖：
 *   1. 显式别名扩展（示例域 → 文件名 stem）
 *   2. ASCII 多词拼接匹配（DEMO DOC → example-project）
 *   3. 近似副本折叠（同摘要两份只占一个坑，并标注已折叠）
 *   4. supersedes 失效链（旧篇降权 + 标注被谁取代）
 *   5. 命中片段 + 最相关小节
 *   6. memory_write 的 aliases / supersedes 落盘与回读
 *
 * 运行：node test-v3-features.mjs（只用临时库）
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { retrieve } from "./lib/retrieval.mjs";
import { makeCtx } from "./lib/fake-ctx.mjs";

const plugin = await import("./lib/index.js");
let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  console.log((ok ? "  OK   " : "  FAIL ") + name + (detail ? "  — " + String(detail).slice(0, 180) : ""));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const doc = (id, title, body) => ({ id, body, headings: "1|" + title });
const meta = (extra) => ({ type: "project", kind: "semantic", tier: "on-demand", ...(extra || {}) });

// ---------------------------------------------------------------- 1. 别名
console.log("\n== 1. 显式别名扩展 ==");
{
  const docs = [
    doc("example-project-strategy.md", "示例域策略", "# 示例域策略\n\n选股与风控的执行口径。"),
    doc("unrelated.md", "无关", "# 无关\n\n完全无关的内容。"),
  ];
  const indexRows = [
    { file: "example-project-strategy.md", title: "示例域策略", summary: "选股与风控" },
    { file: "unrelated.md", title: "无关", summary: "无关" },
  ];
  const metaByFile = new Map([
    ["example-project-strategy.md", meta({ aliases: ["示例域", "example-project"] })],
    ["unrelated.md", meta()],
  ]);
  const r = retrieve({ docs, indexRows, triggers: [], metaByFile, query: "示例域" });
  check("别名查询命中对应篇", r.hits.some((h) => h.file === "example-project-strategy.md"), r.hits.map((h) => h.file).join(","));
  check("别名命中走文件名通道", r.hits.find((h) => h.file === "example-project-strategy.md")?.lanes.includes("E"));
  check("别名不误伤无关篇", !r.hits.some((h) => h.file === "unrelated.md"));
}

// ---------------------------------------------------------------- 2. 多词拼接
console.log("\n== 2. ASCII 多词拼接匹配（DEMO DOC → example-project）==");
{
  const docs = [
    doc("demodoc-notes.md", "DEMO 纪律", "# DEMO 纪律\n\n校验口径与参数冻结。"),
    doc("noise-strong.md", "无关强匹配", "# 无关强匹配\n\ndemo doc ".repeat(20)),
  ];
  const indexRows = [
    { file: "demodoc-notes.md", title: "DEMO 纪律", summary: "DEMO DOC 项目的校验纪律" },
    { file: "noise-strong.md", title: "无关强匹配", summary: "demo doc 相关词很多但主题无关" },
  ];
  const metaByFile = new Map([
    ["demodoc-notes.md", meta()],
    ["noise-strong.md", meta()],
  ]);
  const r = retrieve({ docs, indexRows, triggers: [], metaByFile, query: "DEMO DOC" });
  check("跨空格匹配到 demodoc-notes", r.hits[0]?.file === "demodoc-notes.md", r.hits.map((h) => h.file).join(","));
  check("文件名通道确实命中", r.hits[0]?.lanes.includes("E"));
  check("精确意图加成压过词频噪声", r.hits[0]?.score > (r.hits[1]?.score || 0), `${r.hits[0]?.score} vs ${r.hits[1]?.score}`);
}

// ---------------------------------------------------------------- 3. 副本折叠
console.log("\n== 3. 近似副本折叠 ==");
{
  const docs = [
    doc("quant-a.md", "Quant 日志", "# Quant 日志\n\n同一天同一件事的详细记录。"),
    doc("d-quant-a.md", "Quant 日志", "# Quant 日志\n\n同一天同一件事的详细记录。"),
    doc("other-topic.md", "另一个主题", "# 另一个主题\n\n部署与回滚。"),
  ];
  const indexRows = [
    { file: "quant-a.md", title: "Quant 日志", summary: "同一天同一件事的详细记录" },
    { file: "d-quant-a.md", title: "Quant 日志", summary: "同一天同一件事的详细记录" },
    { file: "other-topic.md", title: "另一个主题", summary: "部署与回滚" },
  ];
  const metaByFile = new Map([
    ["quant-a.md", meta()],
    ["d-quant-a.md", meta()],
    ["other-topic.md", meta()],
  ]);
  const base = { docs, indexRows, triggers: [], metaByFile, query: "Quant 日志" };
  const on = retrieve(base);
  check("折叠后只剩 1 个 Quant 坑", on.hits.filter((h) => /quant-a/.test(h.file)).length === 1, on.hits.map((h) => h.file).join(","));
  const kept = on.hits.find((h) => /quant-a/.test(h.file));
  check("保留篇标注了被折叠的副本", kept && kept.duplicates.length === 1, JSON.stringify(kept?.duplicates));
  const off = retrieve({ ...base, retrieval: { enableDedup: false } });
  check("关掉开关后两份都返回", off.hits.filter((h) => /quant-a/.test(h.file)).length === 2, off.hits.map((h) => h.file).join(","));
}

// ---------------------------------------------------------------- 4. 失效链
console.log("\n== 4. supersedes 失效链 ==");
{
  const docs = [
    doc("old-baseline.md", "旧基线", "# 旧基线\n\n校验基线是 0.5。"),
    doc("new-baseline.md", "新基线", "# 新基线\n\n校验基线是 0.8。"),
  ];
  const indexRows = [
    { file: "old-baseline.md", title: "旧基线", summary: "旧的校验基线" },
    { file: "new-baseline.md", title: "新基线", summary: "新的校验基线" },
  ];
  const metaByFile = new Map([
    ["old-baseline.md", meta()],
    ["new-baseline.md", meta({ supersedes: ["old-baseline.md"] })],
  ]);
  const r = retrieve({ docs, indexRows, triggers: [], metaByFile, query: "校验基线" });
  const oldHit = r.hits.find((h) => h.file === "old-baseline.md");
  const newHit = r.hits.find((h) => h.file === "new-baseline.md");
  check("旧篇被标注取代者", oldHit?.supersededBy === "new-baseline.md", JSON.stringify(oldHit?.supersededBy));
  check("旧篇权重被降到 0.35", oldHit && Math.abs(oldHit.weight - 0.35) < 0.01, String(oldHit?.weight));
  check("新篇排在旧篇之前", r.hits.indexOf(newHit) < r.hits.indexOf(oldHit), r.hits.map((h) => h.file).join(","));
}

// ---------------------------------------------------------------- 5. 片段与小节
console.log("\n== 5. 命中片段与最相关小节 ==");
{
  const body = ["# 手册", "", "## 校验纪律", "", "校验必须使用同一套数据口径，禁止未来函数。", "", "## 部署流程", "", "先备份再发布。"].join("\n");
  const docs = [doc("handbook.md", "手册", body)];
  const indexRows = [{ file: "handbook.md", title: "手册", summary: "校验与部署" }];
  const metaByFile = new Map([["handbook.md", meta()]]);
  const r = retrieve({ docs, indexRows, triggers: [], metaByFile, query: "校验必须使用同一套数据口径" });
  const h = r.hits[0];
  check("返回命中片段", h && /数据口径/.test(h.snippet || ""), h?.snippet);
  check("定位到正确小节", h && h.section && /校验纪律/.test(h.section.title), h?.section?.title);
  check("小节带行号", h && h.section && h.section.line > 0, String(h?.section?.line));
}

// ---------------------------------------------------------------- 6. 写入回读
console.log("\n== 6. memory_write 的 aliases / supersedes ==");
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-v3-write-"));
  fs.writeFileSync(
    path.join(dir, "MEMORY.md"),
    "# Memory index\n\n## 二、按仓库（命中路径即必读）\n\n- [旧基线](old-baseline.md) — 旧基线（何时读：当问基线时）\n",
  );
  fs.writeFileSync(path.join(dir, "old-baseline.md"), "---\nname: old-baseline\ndescription: 旧基线\nmetadata:\n  type: project\n---\n\n# 旧基线\n\n校验基线是 0.5。\n");
  fs.writeFileSync(path.join(dir, ".triggers.md"), "# 触发表\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n| `old-baseline.md` | 当问基线时 |\n");
  const { ctx, tools } = makeCtx();
  plugin.apply(ctx, { memoryDir: dir, enableUsageTracking: false, checkScriptDir: "", syncScript: "" });
  await sleep(200);
  const write = tools.find((t) => t.name === "memory_write");
  const out = await write.execute({
    name: "new-baseline",
    description: "新基线",
    body: "# 新基线\n\n校验基线是 0.8。",
    type: "project",
    aliases: ["示例域"],
    supersedes: ["old-baseline.md"],
    confirm: true,
  });
  check("写入成功", /已写入/.test(out), out.split("\n").slice(-4).join(" | "));
  const saved = fs.readFileSync(path.join(dir, "new-baseline.md"), "utf8");
  check("frontmatter 写入 aliases", /aliases: \[/.test(saved), saved.split("\n").slice(0, 16).join(" / "));
  check("frontmatter 写入 supersedes", /supersedes: \[old-baseline\.md\]/.test(saved), "");
  const search = tools.find((t) => t.name === "memory_search");
  const s1 = await search.execute({ query: "示例域", limit: 5 });
  check("写入后别名可检索", /new-baseline\.md/.test(s1), s1.split("\n").filter((l) => l.startsWith("###")).join(" | "));
  const s2 = await search.execute({ query: "校验基线", limit: 5 });
  check("旧篇标注被取代", /已被 `new-baseline\.md` 取代/.test(s2), s2.split("\n").filter((l) => l.includes("取代")).join(" | "));
  const bad = await write.execute({
    name: "bad-supersede",
    description: "测试",
    body: "# 测试\n\n正文。",
    supersedes: ["ghost.md"],
    confirm: false,
  });
  check("supersedes 指向不存在的记忆会报错", /supersedes 指向不存在/.test(bad), bad.split("\n").slice(0, 4).join(" | "));
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log("\n" + "=".repeat(60));
console.log(failures === 0 ? "全部通过：v3 检索能力" : `${failures} 项失败`);
process.exit(failures ? 1 : 0);
