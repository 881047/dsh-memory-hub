/**
 * test-usage-tracking.mjs — 命中埋点专项测试。
 *
 * 为什么单独测：埋点是**最容易静默失效**的部分（写失败被 catch 吞掉、某条工具路径忘了调用）。
 * 2026-10-17 线上实测就踩到两个：
 *   ① `memory_search` 根本没调 `recordUsage`（只有自动注入和 memory_recall 调了）
 *   ② 写失败完全静默，`.memory-usage.json` 不出现却没有任何线索
 *
 * ⚠ 测试隔离：每节都在**独立的库副本**（临时目录）上跑。
 *   首版直接共用真库，结果前一节排队的异步写会在后一节 reset 之后落盘，
 *   造成「关闭埋点却仍生成文件」这类假失败 —— 那是测试的竞态，不是插件的问题。
 *   真库全程只读，不会被污染。
 *
 * 覆盖：
 *   1. 自动注入（agent/inbox/claimed）→ 落盘
 *   2. memory_search → 落盘（线上漏掉的那条）
 *   3. memory_recall(query) → 落盘；memory_recall(file) 不计入
 *   4. 计数累加
 *   5. 并发 10 次不写坏（串行化）
 *   6. 写失败：检索仍正常 + 失败可见
 *   7. enableUsageTracking:false → 完全不写
 *
 * 用法：node test-usage-tracking.mjs
 * 退出码：0 = 全绿；1 = 有失败
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRealDir } from "./lib/test-paths.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 库位置不硬编码：老写法 `~/.dsh/memory` 迁移后只是 junction，测的就不是库本身了。
const REAL_DIR = detectRealDir();

let failures = 0;
function check(label, cond, detail) {
  const ok = Boolean(cond);
  if (!ok) failures++;
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  — " + detail : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeCtx(failWrites) {
  const handlers = new Map();
  const tools = [];
  const warns = [];
  const fsStub = {
    async resolve(p) {
      return { targetKey: path.resolve(p), displayPath: path.resolve(p) };
    },
    async stat(t) {
      try {
        const s = fs.statSync(t.targetKey);
        return { version: "v" + s.mtimeMs + ":" + s.size, type: s.isDirectory() ? "directory" : "file", size: s.size };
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
      if (failWrites) throw new Error('cannot write "' + t.displayPath + '": file access denied under workspace-write mode');
      if (expected && expected.kind === "createIfAbsent" && fs.existsSync(t.targetKey)) throw new Error("exists");
      fs.mkdirSync(path.dirname(t.targetKey), { recursive: true });
      fs.writeFileSync(t.targetKey, content, "utf8");
      return { operation: "update" };
    },
  };
  const ctx = {
    effect: (f) => f(),
    on(e, h) {
      if (!handlers.has(e)) handlers.set(e, []);
      handlers.get(e).push(h);
      return () => {};
    },
    get: (k) => (k === "fs" ? fsStub : undefined),
    systemPrompt: { section: () => () => {}, context: () => () => {} },
    tools: {
      register: (d) => {
        tools.push(d);
        return () => {};
      },
    },
    logger: { info() {}, warn(m) { warns.push(String(m)); } },
  };
  return { ctx, handlers, tools, warns };
}

async function emit(handlers, event, payload) {
  for (const h of handlers.get(event) || []) await h(payload);
}

const plugin = await import("file:///" + path.join(HERE, "lib", "index.js").replace(/\\/g, "/"));

/**
 * 在独立的库副本上跑一节测试，结束后删掉临时目录（真库全程只读）。
 *
 * ⚠ 必须**排除机制产物**（2026-10-17 实测踩到）：
 * 插件一旦在线上运行，每个 L1 注入步骤都会合法地写 `~/.dsh/memory/.memory-usage.json`。
 * 早先这里无条件复制真库全部文件，于是每个用例都带着线上累计的计数开始 ——
 * 「count 恰好 = 2」「关闭后不生成」这类断言必然假红，而插件其实完全正确。
 * 机制产物（点号开头）不进副本：它们描述的是「真库现在的使用情况」，
 * 不是被测记忆内容，也不是任何用例的前置条件。
 */
async function isolated(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-usage-"));
  for (const f of fs.readdirSync(REAL_DIR)) {
    if (f.startsWith(".")) continue; // .memory-usage.json / .memory-health.json 等机制产物
    const src = path.join(REAL_DIR, f);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(dir, f));
  }
  const usageFile = path.join(dir, ".memory-usage.json");
  try {
    return await fn({ dir, usageFile });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 从库副本里挑一个**探针篇目**，并给它一个只在该篇出现的查询词。
 *
 * 为什么不能写死篇名：统一库是派生库，篇目集合随同步变化（2026-12-10 从 37 篇扩到 108 篇）。
 * 测试要验证的是「埋点能记录检索命中」，不是「某篇记忆还在」。
 * 查询用**文件名**：Lane E 有文件名直配，能保证稳定命中，不受语料漂移影响。
 */
function pickProbe(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'MEMORY.md' && !f.startsWith('.') && !f.startsWith('_backup'))
    .sort();
  return { file: files[0] || '', query: files[0] || '记忆' };
}

function readUsage(usageFile) {
  try {
    return JSON.parse(fs.readFileSync(usageFile, "utf8"));
  } catch {
    return null;
  }
}

console.log("== 1. 自动注入 → 落盘 ==");
await isolated(async ({ dir, usageFile }) => {
  const { ctx, handlers } = makeCtx(false);
  plugin.apply(ctx, { memoryDir: dir });
  await sleep(700);
  const probe = pickProbe(dir);
  await emit(handlers, "agent/inbox/claimed", {
    agent: { id: "sess-usage" },
    turn: 1,
    message: { role: "user", content: [{ type: "text", text: "记忆 " + probe.query }] },
  });
  await sleep(900);
  const u = readUsage(usageFile);
  check("自动注入后 usage 文件出现", Boolean(u), u ? `${Object.keys(u.files).length} 篇` : "未生成");
  if (u) {
    const files = Object.keys(u.files);
    check("记录了被注入的探针篇目", files.includes(probe.file), files.slice(0, 4).join(","));
    const rec = u.files[probe.file];
    check("count ≥ 1", rec && rec.count >= 1, String(rec && rec.count));
    check("lastAt 是 ISO", rec && /^\d{4}-\d{2}-\d{2}T/.test(rec.lastAt), rec && rec.lastAt);
    check("记录 lastLanes", rec && Array.isArray(rec.lastLanes) && rec.lastLanes.length > 0, JSON.stringify(rec && rec.lastLanes));
    check("记录 lastQuery", rec && typeof rec.lastQuery === "string" && rec.lastQuery.length > 0, rec && rec.lastQuery);
  }
});

console.log("\n== 2. memory_search → 落盘（线上漏掉的那条）==");
await isolated(async ({ dir, usageFile }) => {
  const { ctx, tools } = makeCtx(false);
  plugin.apply(ctx, { memoryDir: dir });
  await sleep(700);
  const search = tools.find((t) => t.name === "memory_search");
  const probe = pickProbe(dir);
  await search.execute({ query: probe.query, limit: 3 }, {});
  await sleep(700);
  const u = readUsage(usageFile);
  check("memory_search 后 usage 文件出现", Boolean(u));
  if (u) {
    const files = Object.keys(u.files);
    check("记录了被显示的命中", files.includes(probe.file), files.slice(0, 4).join(","));
    check("search 的 lastLanes 有值", ((u.files[probe.file] || {}).lastLanes || []).length > 0);
  }
});

console.log("\n== 3. memory_recall(query) 落盘；memory_recall(file) 不计入 ==");
await isolated(async ({ dir, usageFile }) => {
  const { ctx, tools } = makeCtx(false);
  plugin.apply(ctx, { memoryDir: dir });
  await sleep(700);
  const recall = tools.find((t) => t.name === "memory_recall");
  const probe = pickProbe(dir);
  await recall.execute({ file: probe.file }, {});
  await sleep(600);
  check("recall(file) 不产生埋点（file 模式没有检索命中语义）", readUsage(usageFile) === null);
  await recall.execute({ query: probe.query }, {});
  await sleep(800);
  const u = readUsage(usageFile);
  check("recall(query) 产生埋点", Boolean(u), u ? Object.keys(u.files).length + " 篇" : "未生成");
});

console.log("\n== 4. 计数累加（同一篇命中两次 → count=2）==");
await isolated(async ({ dir, usageFile }) => {
  const { ctx, tools } = makeCtx(false);
  plugin.apply(ctx, { memoryDir: dir });
  await sleep(700);
  const search = tools.find((t) => t.name === "memory_search");
  const probe = pickProbe(dir);
  await search.execute({ query: probe.query, limit: 1 }, {});
  await sleep(600);
  await search.execute({ query: probe.query, limit: 1 }, {});
  await sleep(800);
  const u = readUsage(usageFile);
  const rec = u && u.files[probe.file];
  check("count 累加到 2", rec && rec.count === 2, String(rec && rec.count));
});

console.log("\n== 5. 并发 10 次不写坏（串行化验证）==");
await isolated(async ({ dir, usageFile }) => {
  const { ctx, tools } = makeCtx(false);
  plugin.apply(ctx, { memoryDir: dir });
  await sleep(700);
  const search = tools.find((t) => t.name === "memory_search");
  const probe = pickProbe(dir);
  const qs = Array.from({ length: 10 }, (_, i) => probe.query + " #" + i);
  await Promise.all(qs.map((q) => search.execute({ query: q, limit: 1 }, {})));
  await sleep(2500);
  const u = readUsage(usageFile);
  check("并发后 JSON 仍可解析", Boolean(u));
  const rec = u && u.files[probe.file];
  check("并发 10 次后 count 恰好 = 10（没有丢写）", rec && rec.count === 10, String(rec && rec.count));
  if (u) {
    const bad = Object.entries(u.files).filter(([, r]) => !r || typeof r.count !== "number");
    check("没有写坏的条目", bad.length === 0, bad.length ? JSON.stringify(bad.slice(0, 2)) : "");
  }
});

console.log("\n== 6. 写失败：检索仍正常 + 失败可见 ==");
await isolated(async ({ dir }) => {
  const { ctx, tools, warns } = makeCtx(true); // writeText 全部抛错
  plugin.apply(ctx, { memoryDir: dir });
  await sleep(700);
  const search = tools.find((t) => t.name === "memory_search");
  const stats = tools.find((t) => t.name === "memory_stats");
  const sr = await search.execute({ query: pickProbe(dir).query, limit: 3 }, {});
  check("写失败时检索仍正常返回", /memory_search：命中/.test(sr), sr.split("\n")[0]);
  await sleep(700);
  check("写失败时产生 logger.warn", warns.length > 0, warns[0] ? warns[0].slice(0, 100) : "(无)");
  const s = await stats.execute({}, {});
  check("memory_stats 显示埋点失败原因", /最近一次埋点写入失败/.test(s), s.split("\n").slice(0, 6).join(" | "));
});

console.log("\n== 7. enableUsageTracking:false → 完全不写 ==");
await isolated(async ({ dir, usageFile }) => {
  const { ctx, tools } = makeCtx(false);
  plugin.apply(ctx, { memoryDir: dir, enableUsageTracking: false });
  await sleep(700);
  const search = tools.find((t) => t.name === "memory_search");
  await search.execute({ query: pickProbe(dir).query, limit: 3 }, {});
  await sleep(700);
  check("关闭后不生成 usage 文件", readUsage(usageFile) === null);
  const stats = tools.find((t) => t.name === "memory_stats");
  const s = await stats.execute({}, {});
  check("memory_stats 说明埋点已关闭", /埋点已关闭/.test(s), s.split("\n").slice(0, 5).join(" | "));
});

console.log("\n== 8. 真库未被测试污染 ==");
// 注意：**不能**断言「真库没有 .memory-usage.json」。插件在线上运行时，
// 每个 L1 注入步骤都会合法地写它 —— 那是功能正常的证据，不是污染。
// 也不能硬编码篇数（库会随正常使用增长）。真正要断言的是**不变式**：
//   · 没有测试残留文件
//   · 索引 ↔ 触发表 ↔ 正文 三者行数一致
const realBodies = fs
  .readdirSync(REAL_DIR)
  .filter((f) => f.endsWith(".md") && f !== "MEMORY.md" && !f.startsWith("."));
check(
  "真库没有测试残留文件（inv-test / zz- 前缀）",
  fs.readdirSync(REAL_DIR).filter((f) => /^(inv-test|zz-)/.test(f)).length === 0,
);
check(
  "索引 / 触发表 / 正文 三者行数一致",
  (() => {
    const idx = fs.readFileSync(path.join(REAL_DIR, "MEMORY.md"), "utf8").match(/\]\([a-z0-9-]+\.md\)/g) || [];
    const trg = fs.readFileSync(path.join(REAL_DIR, ".triggers.md"), "utf8").match(/^\|\s*`[A-Za-z0-9._-]+\.md`/gm) || [];
    return idx.length === trg.length && idx.length === realBodies.length && realBodies.length > 0;
  })(),
);

console.log("\n" + "=".repeat(60));
console.log(failures === 0 ? "全部通过" : `${failures} 项失败`);
process.exit(failures ? 1 : 0);
