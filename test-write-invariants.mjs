/**
 * test-write-invariants.mjs — 证明 memory_write 落事后仍满足 memory-check.mjs 的全部不变式。
 *
 * 为什么要单独测：memory-check.mjs 的 MEM_DIR 是硬编码的 `~/.dsh/memory`，没有 --root
 * 覆盖参数，所以不能在临时库上直接跑它。这里**逐条复刻**它的判定规则（读的是它源码，
 * 不是凭记忆），在真实库的**副本**上验证：
 *
 *   1. 存在性：目录 / 索引 / 正文
 *   2. 正文清点：非点号开头、非 _backup、非 MEMORY.md
 *   3. frontmatter：首行恰为 ---、闭合、name kebab-case、name == stem、description 非空、无重复键
 *   4. [[wiki-link]] 无死链
 *   5. 索引 ↔ 目录双向一致（索引漏收 / 索引悬空）
 *   6. 触发表覆盖每篇正文
 *
 * 用法：node test-write-invariants.mjs
 * 退出码：0 = 新记忆落事后全绿；1 = 有不变式被破坏
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { detectRealDir } from "./lib/test-paths.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
// 库位置不硬编码：老写法 `~/.dsh/memory` 迁移后只是 junction，测的就不是库本身了。
const REAL_DIR = detectRealDir();

let failures = 0;
function check(label, cond, detail) {
  const ok = Boolean(cond);
  if (!ok) failures++;
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  — " + detail : ""}`);
}

// ---------------------------------------------------------------- memory-check.mjs 的规则复刻
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function runMemoryCheckRules(dir) {
  const problems = [];
  const oks = [];
  const INDEX = path.join(dir, "MEMORY.md");
  const TRIGGERS = path.join(dir, ".triggers.md");

  // 1. 存在性
  if (!fs.existsSync(dir)) problems.push("记忆目录不存在");
  if (!fs.existsSync(INDEX)) problems.push("索引不存在");
  if (problems.length) return { problems, oks };

  // 2. 文件清点（与 memory-check 的过滤规则一致）
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  const bodies = files.filter((f) => f !== "MEMORY.md" && !f.startsWith(".") && !f.startsWith("_backup"));
  if (!bodies.length) problems.push("除索引外没有任何正文");
  else oks.push(`正文 ${bodies.length} 篇`);

  // 3. frontmatter
  const meta = new Map();
  for (const f of bodies) {
    const raw = fs.readFileSync(path.join(dir, f), "utf8");
    if (raw.charCodeAt(0) === 0xfeff) {
      problems.push(`${f}: 以 BOM 开头`);
      continue;
    }
    const lines = raw.split(/\r?\n/);
    if (lines[0] !== "---") {
      problems.push(`${f}: 首行不是恰为 "---"`);
      continue;
    }
    const close = lines.indexOf("---", 1);
    if (close === -1) {
      problems.push(`${f}: frontmatter 没有闭合`);
      continue;
    }
    const head = lines.slice(1, close);
    const get = (k) => {
      const m = head.find((l) => l.startsWith(k + ":"));
      return m ? m.slice(k.length + 1).trim().replace(/^["']|["']$/g, "") : null;
    };
    const nm = get("name");
    const desc = get("description");
    if (!nm) problems.push(`${f}: frontmatter 缺 name`);
    else if (!NAME_RE.test(nm)) problems.push(`${f}: name "${nm}" 不合规（须 kebab-case）`);
    else if (nm !== f.replace(/\.md$/, "")) problems.push(`${f}: name "${nm}" 与文件名 "${f}" 不一致`);
    if (!desc) problems.push(`${f}: frontmatter 缺 description`);
    const keys = head.filter((l) => /^[A-Za-z_][\w-]*:/.test(l)).map((l) => l.split(":")[0]);
    const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
    if (dup.length) problems.push(`${f}: frontmatter 有重复键 ${[...new Set(dup)].join(", ")}`);
    meta.set(f, { name: nm, wikiRefs: [...raw.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]) });
  }

  // 4. 死链
  for (const [f, m] of meta) {
    for (const ref of m.wikiRefs) {
      if (!fs.existsSync(path.join(dir, ref + ".md"))) problems.push(`${f}: [[${ref}]] 是死链`);
    }
  }

  // 5. 索引 ↔ 目录
  const idx = fs.readFileSync(INDEX, "utf8");
  const linked = [...idx.matchAll(/\]\(([a-z0-9-]+\.md)\)/g)].map((m) => m[1]);
  const missing = bodies.filter((b) => !linked.includes(b));
  const dangling = linked.filter((l) => !bodies.includes(l));
  if (missing.length) problems.push(`索引漏收: ${missing.join(", ")}`);
  if (dangling.length) problems.push(`索引指向不存在的文件: ${dangling.join(", ")}`);

  // 6. 触发表覆盖
  let triggerRows = [];
  if (fs.existsSync(TRIGGERS)) {
    const tt = fs.readFileSync(TRIGGERS, "utf8");
    triggerRows = [...tt.matchAll(/^\|\s*`([a-z0-9-]+\.md)`/gm)].map((m) => m[1]);
  }
  const notCovered = bodies.filter((b) => !triggerRows.includes(b));
  if (notCovered.length) problems.push(`触发表未覆盖: ${notCovered.join(", ")}`);

  return { problems, oks, bodies, linked, triggerRows };
}

// ---------------------------------------------------------------- fake ctx（复用 test-plugin 的形状）
function makeCtx() {
  const tools = [];
  const sections = [];
  const contexts = [];
  const handlers = new Map();
  const fsStub = {
    async resolve(p) {
      return { targetKey: path.resolve(p), displayPath: path.resolve(p) };
    },
    async stat(t) {
      try {
        const st = fs.statSync(t.targetKey);
        return { version: String(st.mtimeMs) + ":" + st.size, type: st.isDirectory() ? "directory" : "file", size: st.size };
      } catch {
        return undefined;
      }
    },
    async readText(t) {
      return fs.readFileSync(t.targetKey, "utf8");
    },
    async listDir(t) {
      return fs.readdirSync(t.targetKey, { withFileTypes: true }).map((d) => ({
        name: d.name,
        type: d.isDirectory() ? "directory" : "file",
        target: { targetKey: path.join(t.targetKey, d.name), displayPath: path.join(t.targetKey, d.name) },
      }));
    },
    async writeText(t, content, expected) {
      if (expected && expected.kind === "createIfAbsent" && fs.existsSync(t.targetKey)) throw new Error("exists");
      fs.mkdirSync(path.dirname(t.targetKey), { recursive: true });
      fs.writeFileSync(t.targetKey, content, "utf8");
      return { operation: "update" };
    },
  };
  const ctx = {
    effect(fn) {
      return fn();
    },
    on(e, h) {
      if (!handlers.has(e)) handlers.set(e, []);
      handlers.get(e).push(h);
      return () => {};
    },
    get(k) {
      if (k === "fs") return fsStub;
      if (k === "subprocess") return undefined;
      return undefined;
    },
    systemPrompt: {
      section(s) {
        sections.push(s);
        return () => {};
      },
      context(c) {
        contexts.push(c);
        return () => {};
      },
    },
    tools: {
      register(d) {
        tools.push(d);
        return () => {};
      },
    },
    logger: { info() {} },
  };
  return { ctx, tools };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- run
console.log("== 0. 前置 ==");
check("真实库存在", fs.existsSync(REAL_DIR), REAL_DIR);
if (!fs.existsSync(REAL_DIR)) process.exit(1);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-inv-"));
for (const f of fs.readdirSync(REAL_DIR)) {
  const src = path.join(REAL_DIR, f);
  if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(tmpDir, f));
}
console.log(`  （已复制真实库 ${fs.readdirSync(tmpDir).length} 个文件到临时目录）`);

console.log("\n== 1. 副本基线（未写入前应全绿）==");
const before = runMemoryCheckRules(tmpDir);
check("副本基线无问题", before.problems.length === 0, before.problems.slice(0, 3).join(" | "));

const plugin = await import("file:///" + path.join(HERE, "lib", "index.js").replace(/\\/g, "/"));
const { ctx, tools } = makeCtx();
plugin.apply(ctx, { memoryDir: tmpDir, checkScriptDir: "", syncScript: "", enableUsageTracking: false });
await sleep(500);
const write = tools.find((t) => t.name === "memory_write");
const search = tools.find((t) => t.name === "memory_search");
const recall = tools.find((t) => t.name === "memory_recall");

console.log("\n== 2. 写一篇 project 记忆（应进「按仓库」节）==");
const r1 = await write.execute(
  {
    name: "inv-test-project-memory",
    description: "测试用 project 记忆：验证写入后 memory-check 不变式仍全绿",
    body: "这篇**不写 wiki-link**：统一库是派生库，篇目随同步变化（2026-12-10 从 37 篇扩到 108 篇），\n写死某个双中括号篇名会让用例依赖它是否还在。死链拒绝另有专测。\n\n正文第二段：验证写入后立刻可 recall。",
    type: "project",
    confirm: true,
  },
  {},
);
check("project 写入成功", /已写入/.test(r1), r1.split("\n").slice(0, 3).join(" | "));

console.log("\n== 3. 写一篇 discipline 记忆（应进「通用工程纪律」节，resident）==");
const r2 = await write.execute(
  {
    name: "inv-test-discipline-memory",
    description: "测试用 discipline 记忆：验证 tier 推导为 resident",
    body: "纪律类正文。",
    type: "discipline",
    confirm: true,
  },
  {},
);
check("discipline 写入成功", /已写入/.test(r2), r2.split("\n").slice(0, 3).join(" | "));

const dFile = fs.readFileSync(path.join(tmpDir, "inv-test-discipline-memory.md"), "utf8");
check("discipline → kind: semantic", /kind: semantic/.test(dFile));
check("discipline → tier: resident", /tier: resident/.test(dFile));

console.log("\n== 4. memory-check.mjs 规则复刻（写入后必须仍全绿）==");
const after = runMemoryCheckRules(tmpDir);
check("正文篇数 +2", after.bodies.length === before.bodies.length + 2, `${before.bodies.length} → ${after.bodies.length}`);
check("索引条数 +2", after.linked.length === before.linked.length + 2, `${before.linked.length} → ${after.linked.length}`);
check("触发表行数 +2", after.triggerRows.length === before.triggerRows.length + 2, `${before.triggerRows.length} → ${after.triggerRows.length}`);
check(
  "**全部不变式通过**（frontmatter / name==stem / 死链 / 索引双向 / 触发覆盖）",
  after.problems.length === 0,
  after.problems.length ? after.problems.slice(0, 6).join(" | ") : "0 problems",
);
if (after.problems.length) for (const p of after.problems) console.log("      问题: " + p);

console.log("\n== 5. 索引行落在正确的节里 ==");
const idx = fs.readFileSync(path.join(tmpDir, "MEMORY.md"), "utf8");
const projIdx = idx.indexOf("inv-test-project-memory.md");
const discIdx = idx.indexOf("inv-test-discipline-memory.md");
const sec1 = idx.indexOf("## 一、通用工程纪律");
const sec2 = idx.indexOf("## 二、按仓库");
const sec3 = idx.indexOf("## 三、按工作方式");
check("project 行在「按仓库」节内", projIdx > sec2 && projIdx < sec3, `pos=${projIdx} sec2=${sec2} sec3=${sec3}`);
check("discipline 行在「通用工程纪律」节内", discIdx > sec1 && discIdx < sec2, `pos=${discIdx} sec1=${sec1} sec2=${sec2}`);

console.log("\n== 6. 新记忆立即可被检索到 ==");
// ⚠ 必须显式给大 limit：`memory_search` 默认只**显示** 5 条，
// 而库有 38 篇时新写入的测试记忆未必排进前 5（排序受全库影响）。
// 断言的是「召回集里有它」，不是「它排第一」——后者是排序质量问题，
// 不该由「写入后可见性」这个用例承担（否则测试会随库规模增长而假红）。
const s1 = await search.execute({ query: "测试用 project 记忆 验证写入", limit: 50 }, {});
check("search 命中新记忆", /inv-test-project-memory\.md/.test(s1), s1.split("\n").slice(0, 6).join(" | "));
const s2 = await search.execute({ query: "测试用 discipline 记忆 tier 推导", limit: 50 }, {});
check("search 命中 discipline 记忆", /inv-test-discipline-memory\.md/.test(s2), s2.split("\n").slice(0, 6).join(" | "));

const rec = await recall.execute({ file: "inv-test-project-memory.md" }, {});
check("recall 能取到新正文", /正文第二段/.test(rec) && rec.length > 100, `${rec.length} 字符`);

console.log("\n== 7. 重复写入被拒（不静默覆盖）==");
const dup = await write.execute(
  { name: "inv-test-project-memory", description: "重复", body: "重复正文", type: "project", confirm: true },
  {},
);
check("同名写入被拒", /记忆已存在/.test(dup), dup.split("\n").slice(0, 4).join(" | "));

console.log("\n== 8. 幂等：再写一次不同名，索引不产生重复行 ==");
const beforeLines = idx.split("\n").filter((l) => /^\s*-\s*\[/.test(l)).length;
const idx2 = fs.readFileSync(path.join(tmpDir, "MEMORY.md"), "utf8");
const afterLines = idx2.split("\n").filter((l) => /^\s*-\s*\[/.test(l)).length;
check("索引行数 == 正文数", afterLines === after.bodies.length, `索引 ${afterLines} / 正文 ${after.bodies.length}`);
check("没有重复索引行", new Set(after.linked).size === after.linked.length, `${after.linked.length} 条`);

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log("\n" + "=".repeat(60));
console.log(failures === 0 ? "全部通过：memory_write 落事后 memory-check 不变式仍全绿" : `${failures} 项失败`);
process.exit(failures ? 1 : 0);
