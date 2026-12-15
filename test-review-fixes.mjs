/**
 * test-review-fixes.mjs — 2026-12-10 代码审查发现的 4 个缺陷的回归测试
 *
 * 覆盖：
 *   1. 覆盖写入（overwrite）不再产生重复的索引行 / 触发行
 *   2. memory_recall 的 offset 分页：能翻到长文后半，页间不重不漏，末页有明确终点
 *   3. memory_recall 的 section 取节：按标题取、子节边界正确、找不到时列出可用标题
 *   4. summarizeSyncJson 能解析美化过的多行 JSON（旧实现摘要永远缺失）
 *
 * 运行：node test-review-fixes.mjs  （只用临时库，不碰真实记忆库）
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { makeCtx } from "./lib/fake-ctx.mjs";
import { truncateByBudget, truncateByBudgetPaged, retrieve } from "./lib/retrieval.mjs";

const plugin = await import("./lib/index.js");
const { summarizeSyncJson } = plugin;

let failures = 0;
function check(name, ok, detail) {
  if (!ok) failures++;
  console.log((ok ? "  OK   " : "  FAIL ") + name + (detail ? "  — " + String(detail).slice(0, 160) : ""));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tempLib() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-review-"));
  fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory index\n\n## 二、按仓库（命中路径即必读）\n\n- [占位](placeholder.md) — 占位（何时读：当测试时）\n");
  fs.writeFileSync(path.join(dir, "placeholder.md"), "---\nname: placeholder\ndescription: 占位\nmetadata:\n  type: project\n---\n\n# 占位\n");
  fs.writeFileSync(path.join(dir, ".triggers.md"), "# 触发表\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n| `placeholder.md` | 当测试时 |\n");
  return dir;
}

async function applyPlugin(dir) {
  const { ctx, tools } = makeCtx();
  plugin.apply(ctx, { memoryDir: dir, enableUsageTracking: false, checkScriptDir: "", syncScript: "" });
  await sleep(150);
  return { ctx, tools };
}

// ---------------------------------------------------------------- 1. overwrite 去重
console.log("\n== 1. 覆盖写入替换旧索引行 / 触发行 ==");
{
  const dir = tempLib();
  fs.writeFileSync(
    path.join(dir, "MEMORY.md"),
    "# Memory index\n\n## 二、按仓库（命中路径即必读）\n\n- [旧标题](dup-test.md) — 旧摘要（何时读：当测试时）\n",
  );
  fs.writeFileSync(
    path.join(dir, "dup-test.md"),
    "---\nname: dup-test\ndescription: 旧摘要\nmetadata:\n  type: project\n---\n\n# 旧正文\n",
  );
  fs.writeFileSync(path.join(dir, ".triggers.md"), "# 触发表\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n| `dup-test.md` | 当测试时 |\n");
  const { tools } = await applyPlugin(dir);
  const write = tools.find((t) => t.name === "memory_write");
  const r = await write.execute({
    name: "dup-test",
    description: "新摘要",
    body: "# 新正文\n\n内容已更新。",
    type: "project",
    overwrite: true,
    confirm: true,
  });
  const idx = fs.readFileSync(path.join(dir, "MEMORY.md"), "utf8");
  const trg = fs.readFileSync(path.join(dir, ".triggers.md"), "utf8");
  check("overwrite 写入成功", /已写入/.test(r), r.split("\n").slice(-4).join(" | "));
  check("索引里该文件只剩 1 行", (idx.match(/dup-test\.md/g) || []).length === 1, idx);
  check("索引行换成新标题/新摘要", /- \[Dup test\]\(dup-test\.md\) — 新摘要/.test(idx), idx);
  check("旧索引行已移除", !/旧标题/.test(idx), idx);
  check("触发表里该文件只剩 1 行", (trg.match(/dup-test\.md/g) || []).length === 1, trg);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 2. offset 分页
console.log("\n== 2. memory_recall offset 分页（长文 40 节）==");
{
  const dir = tempLib();
  const sections = [];
  for (let i = 1; i <= 40; i++) {
    sections.push(`## 第${i}节\n\n${("这是第" + i + "节的正文内容，用来把篇幅撑过单页预算。").repeat(12)}\n\nMARK-${String(i).padStart(2, "0")}\n`);
  }
  const body = sections.join("\n");
  fs.writeFileSync(
    path.join(dir, "long-doc.md"),
    "---\nname: long-doc\ndescription: 长文测试\nmetadata:\n  type: project\n---\n\n" + body,
  );
  const { tools } = await applyPlugin(dir);
  const recall = tools.find((t) => t.name === "memory_recall");

  const first = await recall.execute({ file: "long-doc.md" }, {});
  check("首页被截断并给出 nextOffset", /继续读：`memory_recall\(file="long-doc\.md", offset=\d+\)`/.test(first), first.slice(-160));
  check("首页含章节列表", /本文剩余章节/.test(first));

  // 顺着 nextOffset 翻到底，收集所有 MARK（首页也要算）
  const marks = [];
  for (const m of first.matchAll(/MARK-(\d{2})/g)) marks.push(m[1]);
  let offset = Number((/offset=(\d+)/.exec(first) || [])[1]);
  let pages = 0;
  let guard = 0;
  while (offset && guard++ < 100) {
    const page = await recall.execute({ file: "long-doc.md", offset }, {});
    pages++;
    for (const m of page.matchAll(/MARK-(\d{2})/g)) marks.push(m[1]);
    const next = /offset=(\d+)/.exec(page);
    if (!next) {
      check("末页明确说明已到正文末尾", /已到正文末尾/.test(page), page.slice(-80));
      break;
    }
    offset = Number(next[1]);
  }
  check("翻页能读到长文后半（第 40 节）", marks.includes("40"), `marks=${marks.length}`);
  check("页间不重复（MARK 唯一）", new Set(marks).size === marks.length, `marks=${marks.length}`);
  check("页间不漏节（40 个 MARK 全部出现）", marks.length === 40, `marks=${marks.length}`);
  check("翻页次数合理（< 40 页）", pages > 0 && pages < 40, `pages=${pages}`);

  // 直接跳到中后段
  const mid = await recall.execute({ file: "long-doc.md", offset: 20000 }, {});
  check("越界 offset 被夹到末尾并说明", /已到正文末尾/.test(mid) || /offset 12201–12201/.test(mid), mid.split("\n")[0]);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 3. section 取节
console.log("\n== 3. memory_recall section 按标题取节 ==");
{
  const dir = tempLib();
  fs.writeFileSync(
    path.join(dir, "sections.md"),
    [
      "---",
      "name: sections",
      "description: 章节测试",
      "metadata:",
      "  type: project",
      "---",
      "",
      "# 总标题",
      "",
      "## 回测纪律",
      "",
      "这是回测纪律的内容，包含独特的词：回测纪律正文标记。",
      "",
      "### 细则",
      "",
      "细则内容，包含：细则标记。",
      "",
      "## 部署流程",
      "",
      "部署流程内容，包含：部署标记。",
      "",
    ].join("\n"),
  );
  const { tools } = await applyPlugin(dir);
  const recall = tools.find((t) => t.name === "memory_recall");

  const s1 = await recall.execute({ file: "sections.md", section: "部署流程" }, {});
  check("按标题取到该节", /部署标记/.test(s1) && /回测纪律正文标记/.test(s1) === false, s1.slice(0, 120));
  check("节标题行被回报", /\*\*章节\*\*：部署流程/.test(s1), s1.split("\n").slice(0, 4).join(" | "));

  const s2 = await recall.execute({ file: "sections.md", section: "细则" }, {});
  check("子节在下一个同级/更高级标题前结束", /细则标记/.test(s2) && /部署标记/.test(s2) === false, s2.slice(0, 160));

  const s3 = await recall.execute({ file: "sections.md", section: "不存在的章节" }, {});
  check("找不到标题时列出可用标题", /可用标题/.test(s3) && /回测纪律/.test(s3), s3.slice(0, 160));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 4. 分页函数单元
console.log("\n== 4. truncateByBudgetPaged 单元行为 ==");
{
  const text = Array.from({ length: 200 }, (_, i) => `第${i}行内容`).join("\n");
  const a = truncateByBudgetPaged(text, 50, 0);
  check("首页截断且 nextOffset 落在行边界", a.truncated && text[a.nextOffset - 1] === "\n", `nextOffset=${a.nextOffset}`);
  const b = truncateByBudgetPaged(text, 50, a.nextOffset);
  check("第二页从上一页结束处开始", b.start === a.nextOffset, `start=${b.start}`);
  const c = truncateByBudgetPaged(text, 50, 7); // 行中间
  check("行中间的 offset 被对齐到行首", text[c.start - 1] === "\n" || c.start === 0, `start=${c.start}`);
  const d = truncateByBudgetPaged(text, 50, text.length + 100);
  check("越界 offset 返回空且 nextOffset=null", d.text === "" && d.nextOffset === null, JSON.stringify(d));
  const oneLine = "x".repeat(5000);
  const e = truncateByBudget(oneLine, 100);
  check(
    "首行超预算时硬切且 nextOffset 前进（不会死循环）",
    e.truncated && e.nextOffset > 0 && e.nextOffset < oneLine.length,
    `nextOffset=${e.nextOffset}`,
  );
}

// ---------------------------------------------------------------- 5. 体检摘要解析
console.log("\n== 5. summarizeSyncJson 解析美化 JSON ==");
{
  const pretty = JSON.stringify(
    { counts: { hubEntries: 108, upstreamEntries: 106, errors: 0, warnings: 2, orphans: 108 }, health: { score: 90 } },
    null,
    2,
  );
  const s1 = summarizeSyncJson(pretty);
  check("美化 JSON 能出摘要", /统一库 108 篇 \/ 上游 106 篇/.test(s1), s1);
  check("摘要含健康分", /健康分 90\/100/.test(s1), s1);
  const s2 = summarizeSyncJson("前面有日志行\n" + pretty + "\n后面还有尾巴");
  check("带前后噪声也能解析", /统一库 108 篇/.test(s2), s2);
  check("无法解析时返回 null", summarizeSyncJson("not json") === null);

  // 紧凑摘要：错误明细不能被巨大的 sources 段挤出输出（2026-12-10 真库 13 条错误全被截断）
  const { compactSyncJson } = plugin;
  const parsed = {
    counts: { hubEntries: 108, upstreamEntries: 93, errors: 13, warnings: 28 },
    health: { score: 90, checks: [{ id: "dead-links", level: "ok", count: 0 }, { id: "orphans", level: "warn", count: 108 }] },
    sources: { qoder: { dir: "x".repeat(9000) } },
    errors: Array.from({ length: 13 }, (_, i) => `no-upstream-source orphan-${i}.md`),
    warnings: ["push-pending 2 条"],
  };
  const compact = JSON.parse(compactSyncJson(parsed));
  check("紧凑摘要保留错误明细（前 8 条）", compact.errors.length === 8 && compact.errors[0].includes("orphan-0"), compact.errors[0]);
  check("紧凑摘要给出错误总数", compact.errorsTotal === 13 && compact.warningsTotal === 1, `${compact.errorsTotal}/${compact.warningsTotal}`);
  check("紧凑摘要列出非 ok 检查项", compact.health.nonOk.length === 1 && compact.health.nonOk[0].id === "orphans", JSON.stringify(compact.health.nonOk));
  check("紧凑摘要丢掉 sources 大段", compact.sources === undefined, `keys=${Object.keys(compact).join(",")}`);
}

// ---------------------------------------------------------------- 6. 引用闸门只针对问句
console.log("\n== 6. 整句引用闸门：名词短语不误杀，问句反例仍挡住 ==");
{
  const docs = [
    { id: "topic.md", body: "# 验收标准\n\n验收标准是本项目判定通过的依据，包含阈值与口径。", headings: "1|验收标准" },
    { id: "trap.md", body: "# 检索反例\n\n比如「今天天气怎么样」这种查询不该命中任何记忆。", headings: "1|检索反例" },
  ];
  const indexRows = [
    { file: "topic.md", title: "验收标准", summary: "验收标准的判定依据" },
    { file: "trap.md", title: "检索反例", summary: "反例说明" },
  ];
  const metaByFile = new Map([
    ["topic.md", { type: "project", kind: "semantic", tier: "on-demand" }],
    ["trap.md", { type: "project", kind: "semantic", tier: "on-demand" }],
  ]);
  const base = { docs, indexRows, triggers: [], metaByFile };
  const r1 = retrieve({ ...base, query: "验收标准" });
  check(
    "名词短语整句出现在正文里 ⇒ 不被引用闸门误杀",
    r1.hits.some((h) => h.file === "topic.md"),
    r1.hits.map((h) => h.file).join(","),
  );
  const r2 = retrieve({ ...base, query: "今天天气怎么样" });
  check(
    "问句被正文当反例引用 ⇒ 仍被挡住",
    !r2.hits.some((h) => h.file === "trap.md"),
    r2.hits.map((h) => h.file).join(","),
  );
}

console.log("\n" + "=".repeat(60));
console.log(failures === 0 ? "全部通过：审查修复回归" : `${failures} 项失败`);
process.exit(failures ? 1 : 0);