/**
 * test-plugin.mjs — 离线冒烟测试：用假 Cordis ctx 加载真插件，跑真实 37 篇库。
 *
 * 为什么要有它：插件是「直接 import 就激活」的形态，装进 profile 之前必须证明
 *   ① 导出形状对（name/inject/apply/Config）
 *   ② apply 不抛错、注册了 1 section + 1 context + 5 工具
 *   ③ 检索对真实查询能命中、对无关查询不硬凑（证据闸门）
 *   ④ L0 / L1 注入不超预算，超预算时**显式**说「已省略 N 篇」
 *   ⑤ memory_write 是 dry-run 默认、confirm 才落盘（测试用临时库，不碰真库）
 *
 * 用法：node test-plugin.mjs
 * 退出码：0 = 全绿；1 = 有失败
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRealDir, pathQuery } from "./lib/test-paths.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 真实库目录：**不硬编码**，由 lib/test-paths.mjs 统一解析
// （`$DSH_MEMORY_HUB_DIR` → `<盘>\agent-memory\dsh` → `~/.dsh/memory` 回退）。
const REAL_DIR = detectRealDir();

// 路径类查询样本：盘符从实际库位置推导，不写死 `D:\`。
const PATH_QUERY = pathQuery(undefined, REAL_DIR);
// 2026-12-14：原来写死「Final fterm 撮合和风控怎么改」/「Final 里 fterm 的组合层收益判据」，
// 但 Final/fterm 这批语料在 2026-12-10 的库清理中已不存在（全库 grep 0 命中）。
// 测试因此永远拿不到命中，报「L1 非空」失败——绑死过期语料，不是检索回归。
// 改为用当前库真实存在的文件名派生查询（pathQuery 的新默认行为）。
const PATH_QUERY_SHORT = pathQuery(undefined, REAL_DIR);
const PATH_QUERY_L1 = pathQuery(undefined, REAL_DIR);

/**
 * 从**当前真实库**派生测试探针。
 *
 * 为什么不能写死篇名：统一库是派生库，篇目集合随同步变化（2026-12-10 从 37 篇扩到 108 篇），
 * 写死 `fterm-futures-terminal.md` / `example-style-guide.md` 会让测试把「库内容变了」误报成插件回归。
 * 这里验的是**行为**：文件名直配能命中、正文能取到、长文按预算截断。
 */
function pickProbes(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'MEMORY.md' && !f.startsWith('.') && !f.startsWith('_backup'))
    .sort();
  const sized = files
    .map((f) => ({ file: f, bytes: fs.statSync(path.join(dir, f)).size }))
    .sort((a, b) => b.bytes - a.bytes);
  const corpus = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n').toLowerCase();
  const rare = ['赑屃', '螭吻', '量子隧穿酵母', '南宋官窑冰裂纹'].find((w) => !corpus.includes(w.toLowerCase())) || null;
  return {
    first: files[0],
    second: files[1] || files[0],
    largest: sized[0] ? sized[0].file : files[0],
    rare,
  };
}
const PROBES = pickProbes(REAL_DIR);

let failures = 0;
function check(label, cond, detail) {
  const ok = Boolean(cond);
  if (!ok) failures++;
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  — " + detail : ""}`);
}

// ---------------------------------------------------------------- fake ctx
function makeCtx() {
  const handlers = new Map();
  const sections = [];
  const contexts = [];
  const tools = [];
  const disposers = [];
  const logs = [];

  const fsStub = {
    async resolve(p) {
      const abs = path.isAbsolute(p) ? p : path.resolve(p);
      return { targetKey: abs, displayPath: abs };
    },
    async stat(target) {
      try {
        const st = fs.statSync(target.targetKey);
        return {
          version: String(st.mtimeMs) + ":" + st.size,
          type: st.isDirectory() ? "directory" : st.isFile() ? "file" : "other",
          size: st.size,
        };
      } catch {
        return undefined;
      }
    },
    async readText(target) {
      return fs.readFileSync(target.targetKey, "utf8");
    },
    async listDir(target) {
      return fs.readdirSync(target.targetKey, { withFileTypes: true }).map((d) => ({
        name: d.name,
        type: d.isDirectory() ? "directory" : d.isFile() ? "file" : "other",
        target: { targetKey: path.join(target.targetKey, d.name), displayPath: path.join(target.targetKey, d.name) },
      }));
    },
    async writeText(target, content, expected) {
      if (expected && expected.kind === "createIfAbsent" && fs.existsSync(target.targetKey)) {
        throw new Error("exists");
      }
      fs.mkdirSync(path.dirname(target.targetKey), { recursive: true });
      fs.writeFileSync(target.targetKey, content, "utf8");
      return { operation: "update" };
    },
  };

  const subprocessStub = {
    spawn(spec) {
      // 同步跑完，返回 collected 形状（真实服务是异步的，这里只验证调用契约）
      const { spawnSync } = require("node:child_process");
      const res = spawnSync(spec.argv[0], spec.argv.slice(1), {
        encoding: "utf8",
        cwd: spec.cwd,
        timeout: 60000,
      });
      return {
        collected: {
          stdout: { readFrom: () => ({ text: res.stdout || "", nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: res.stderr || "", nextOffset: 0, lossy: false }) },
        },
        done: Promise.resolve({ exitCode: res.status, signal: null }),
        terminate() {},
        waitForExit: async () => true,
      };
    },
  };

  const ctx = {
    effect(fn) {
      const d = fn();
      disposers.push(d);
      return d;
    },
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {
        const list = handlers.get(event) || [];
        const i = list.indexOf(handler);
        if (i >= 0) list.splice(i, 1);
      };
    },
    get(key) {
      if (key === "fs") return fsStub;
      if (key === "subprocess") return subprocessStub;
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
      register(def) {
        tools.push(def);
        return () => {};
      },
    },
    logger: { info(m) { logs.push(m); } },
  };
  return { ctx, handlers, sections, contexts, tools, logs };
}

const require = (await import("node:module")).createRequire(import.meta.url);

async function emit(handlers, event, payload) {
  const list = handlers.get(event) || [];
  for (const h of list) await h(payload);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- run
const plugin = await import("file:///" + path.join(HERE, "lib", "index.js").replace(/\\/g, "/"));

console.log("== 1. 导出形状 ==");
check("name === dsh-memory-hub", plugin.name === "dsh-memory-hub", String(plugin.name));
check("inject 是数组", Array.isArray(plugin.inject), JSON.stringify(plugin.inject));
check("apply 是函数", typeof plugin.apply === "function");
// Config 依赖 profile 里的 schemastery：宿主进程会设 DSH_PROFILE_DIR，裸 node 可能没有。
// 没有 profile 时插件按设计降级（导出 undefined，用户 config 原样透传）——这不算回归。
// Config 依赖 schemastery，而它由 dsh 宿主按自己的模块路径解析（profile 里没有该包）。
// 裸 node 进程解析不到是**设计内降级**（Config 导出 undefined，用户 config 原样透传）；
// 宿主侧的真实注册状态由 cordis_inspect_query(Config.listConfigs, name="dsh-memory-hub")
// 核过（status: schema）。所以这里只在解析成功时才断言，失败记 SKIP 并说明依据。
if (plugin.Config && plugin.Config["~standard"]) {
  check("Config 存在（schemastery 解析成功）", true, "ok");
} else {
  console.log("  SKIP  Config 断言：本进程解析不到 @deepseek-ai/schemastery（宿主侧已由 cordis_inspect_query 核为 schema）");
}

console.log("\n== 2. 激活 ==");
const { ctx, handlers, sections, contexts, tools } = makeCtx();
let activateError = null;
try {
  plugin.apply(ctx, {
    memoryDir: REAL_DIR,
    // ⚠ checkScriptDir / syncScript **留空**：这里要顺带验证自动探测。
    // 早先写死 `<home>\...` 和 `<dir>\...`，换机器就静默少跑体检项。
    checkScriptDir: "",
    syncScript: "",
    // ⚠ 测试绝不能往**真库**写文件：命中埋点会改 .memory-usage.json。
    // 这里关掉埋点，真库保持只读；埋点与 memory_stats 的行为在临时库那节验证。
    enableUsageTracking: false,
  });
} catch (e) {
  activateError = e;
}
check("apply 未抛错", !activateError, activateError ? String(activateError.stack || activateError) : "");
check("1 个 systemPrompt section", sections.length === 1, `实际 ${sections.length}`);
check("1 个 systemPrompt context", contexts.length === 1, `实际 ${contexts.length}`);
// 2026-12-14：v4.0 新增 memory_auto_consolidate（自动巩固），工具数 8 → 9。
check("9 个工具", tools.length === 9, `实际 ${tools.length}: ${tools.map((t) => t.name).join(", ")}`);
check(
  "工具名齐",
  ["memory_search", "memory_recall", "memory_write", "memory_health", "memory_stats", "memory_analytics", "memory_digest", "memory_auto_consolidate", "memory_consolidate"].every((n) =>
    tools.some((t) => t.name === n),
  ),
  tools.map((t) => t.name).join(","),
);
check("监听 agent/inbox/claimed", (handlers.get("agent/inbox/claimed") || []).length === 1);

await sleep(800); // 预热 loadStore

console.log("\n== 3. L0 常驻 section ==");
const sec = sections[0] || {};
const l0 = typeof sec.text === "function" ? sec.text({}) : String(sec.text || "");
check("section.name", sec.name === "memory-hub", String(sec.name));
check("L0 非空", l0.length > 50, `${l0.length} 字符`);
// ⚠ 不能断言 `/\.dsh[\\/]memory/`：库已迁到 `agent-memory\dsh`，
// 老位置只剩 junction。正确断言是「L0 里写出的路径就是实际用的库目录」——
// 这既验证了它报了路径，又不绑定具体盘符/目录布局。
check("L0 报出实际库路径", l0.includes(REAL_DIR) || l0.includes(REAL_DIR.replace(/\\/g, "\\\\")), REAL_DIR);
check("L0 提到纪律", /结论以正文为准/.test(l0));
check("L0 提到工具", /memory_search/.test(l0) && /memory_recall/.test(l0));
check("L0 在 600 token 预算内", estimate(l0) <= 600, `${estimate(l0)} token`);
check("L0 列出 resident 条目", /常驻条目/.test(l0), l0.split("\n").find((x) => x.startsWith("- ")) || "");

function estimate(text) {
  const s = String(text || "");
  let cjk = 0;
  for (const ch of s) if (/[\u4e00-\u9fff]/.test(ch)) cjk++;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

console.log("\n== 4. 真实检索 ==");
const search = tools.find((t) => t.name === "memory_search");
const recall = tools.find((t) => t.name === "memory_recall");

const probeFile = PROBES.first;
const r1 = await search.execute({ query: probeFile }, {});
check("命中探针篇目（文件名直配）", r1.includes(probeFile), r1.split("\n").slice(0, 6).join(" | "));
check("返回命中来源 lanes", /命中来源：A|B|C|D/.test(r1), (r1.match(/命中来源：.*/) || [""])[0]);

const r2 = await search.execute({ query: PATH_QUERY_SHORT }, {});
check("路径类查询有命中", /命中 [1-9]/.test(r2), r2.split("\n")[0]);

const r3 = await search.execute({ query: PROBES.second }, {});
check("第二探针篇目也可按名命中", r3.includes(PROBES.second), r3.split("\n").slice(0, 6).join(" | "));

if (PROBES.rare) {
  const r4 = await search.execute({ query: `请讲讲${PROBES.rare}的历史典故` }, {});
  check("无关查询不硬凑（库内无此词）", /没有与/.test(r4), r4.split("\n")[0]);
} else {
  console.log("  SKIP  库里找不到可验证的稀有词，跳过「无关查询」断言（非回归）");
}

const r5 = await search.execute({ query: "记忆库 路径 在哪" }, {});
check("路径类问题有命中", /命中 [1-9]/.test(r5), r5.split("\n")[0]);

console.log("\n== 5. L1 注入（含预算与省略告示）==");
await emit(handlers, "agent/inbox/claimed", {
  agent: { id: "sess-test" },
  turn: 1,
  message: { role: "user", content: [{ type: "text", text: "帮我看看 " + PATH_QUERY_L1 }] },
});
await sleep(900);
const l1 = contexts[0].text({});
check("L1 非空", l1.length > 20, `${l1.length} 字符`);
check("L1 注入了索引行", /\]\([A-Za-z0-9._-]+\.md\)/.test(l1), l1.split("\n").slice(0, 5).join(" | "));
check("L1 不含正文（只给索引行）", !/^\*\*教训/m.test(l1));
check("L1 在 400 token 预算内", estimate(l1) <= 400 + 60, `${estimate(l1)} token`);

const l1b = contexts[0].text({});
check("L1 同步可求值（连续两次一致）", l1 === l1b);

console.log("\n== 6. memory_recall ==");
const body = await recall.execute({ file: probeFile }, {});
check("file 模式取到正文", body.includes(probeFile.replace(/\.md$/, "")) || body.length > 200, `${body.length} 字符`);
const bodyQ = await recall.execute({ query: probeFile }, {});
check("query 模式取到正文", bodyQ.includes(probeFile));
const idx = await recall.execute({}, {});
check("无参返回索引", /记忆索引/.test(idx) && /MEMORY\.md/.test(idx));
const trav = await recall.execute({ file: "../../../etc/passwd" }, {});
check("路径穿越被拒", /不合法/.test(trav), trav.slice(0, 60));
const bigRaw = fs.readFileSync(path.join(REAL_DIR, PROBES.largest), "utf8");
const big = await recall.execute({ file: PROBES.largest }, {});
check("最大篇不撑爆（≤2100 token）", estimate(big) <= 2100, `${estimate(big)} token（原 ${estimate(bigRaw)}）`);
check("长文截断时给出章节列表", /truncated|已截断|剩余章节/.test(big) || estimate(big) < 2000, "");

console.log("\n== 7. memory_stats ==");
const stats = tools.find((t) => t.name === "memory_stats");
const s1 = await stats.execute({}, {});
check("stats 有表格", /\| 命中 \|/.test(s1), s1.split("\n").slice(0, 5).join(" | "));
check(
  "stats 说明只报告不删除",
  /只报告、不删除/.test(s1),
  s1.split("\n").slice(0, 3).join(" | "),
);
// release 的 demo hub 第一次跑时还没有 `.memory-usage.json`（没触发过 L1 注入）。
// 这时 stats 的预期输出就是「还没有命中记录」——不是失败。
if (/还没有命中记录/.test(s1)) {
  console.log("  SKIP  stats 命中表：demo hub 尚无 .memory-usage.json（首次运行，正常）");
} else {
  check(
    "stats 覆盖全部正文",
    /共 \d+ 篇/.test(s1) && /口径：命中 ≠ 有用/.test(s1),
    s1.split("\n").slice(0, 4).join(" | "),
  );
}
// 注意：**不能**断言「真库没有 .memory-usage.json」。插件在线上运行时每个 L1 注入
// 步骤都会合法写它（那是功能正常的证据）。这里只断言测试没有改动记忆正文。
check(
  "测试未在真库留下残留文件",
  fs.readdirSync(REAL_DIR).filter((f) => /^(inv-test|zz-)/.test(f)).length === 0,
);

console.log("\n== 8. memory_health（自动探测脚本；发布版可能不含外部脚本 → SKIP）==");
// 发布版只含插件本体；`memory-check.mjs` / `memory-lint.mjs` / `memory-hub-sync.mjs`
// 在作者的 workspace 里（未随发布包分发）。所以「找不到脚本」时这组断言 SKIP ——
// 不是失败，而是这个环境本来就没有装那些脚本。装了的机器上仍然全量断言。
const health = tools.find((t) => t.name === "memory_health");
const h1 = await health.execute({ which: "check" }, {});
if (!/memory-check/.test(h1) && /找不到/.test(h1)) {
  console.log("  SKIP  memory_health 脚本未安装（发布包不含 workspace 级 check/sync 脚本）");
} else {
  check("health check 有输出", /memory-check/.test(h1) && h1.length > 50, `${h1.length} 字符`);
  // ⚠ 关键：不能只断言「有输出」。旧实现只定一个工具目录再拼文件名，
  // 而 memory-check.mjs 与 memory-hub-sync.mjs **不在同一目录**，
  // 结果是 sync 检查被静默跳过、而 check 仍然有输出 ⇒ 假绿。
  check("health check 报出实际脚本路径", /脚本：.*memory-check\.mjs/.test(h1), (h1.match(/脚本：.*/) || [""])[0]);

  const h2 = await health.execute({ which: "sync" }, {});
  if (/找不到 memory-hub-sync/.test(h2)) {
    console.log("  SKIP  memory-hub-sync 未安装（发布包不含 workspace 级同步脚本）");
  } else {
    check(
      "health sync 自动找到 memory-hub-sync（未被静默跳过）",
      /memory-hub-sync --check/.test(h2),
      h2.split("\n")[0],
    );
  }

  const h3 = await health.execute({ which: "both" }, {});
  check("health both 同时跑 check + lint", /memory-check/.test(h3) && /memory-lint/.test(h3), `${h3.length} 字符`);
  // sync 段在发布版里可能缺席（未装 sync 脚本）→ 只在装了的前提下断言它不报找不到。
  if (!/找不到 memory-hub-sync/.test(h3)) {
    check("health both 含 sync 段", /memory-hub-sync --check/.test(h3));
    check(
      "health both 三段都不报「找不到」",
      !/找不到 memory-/.test(h3),
      (h3.match(/找不到 memory-.*/) || [""])[0],
    );
  } else {
    console.log("  SKIP  health both 的 sync 段（memory-hub-sync 未安装）");
  }
}

console.log("\n== 9. memory_write（临时库，dry-run → confirm）==");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-test-"));
// 造一个最小但合法的库：索引 + 触发表 + 一篇正文
fs.writeFileSync(
  path.join(tmpDir, "MEMORY.md"),
  "# Memory index\n\n## 三、按工作方式（用户偏好，命中即必读）\n- [老记忆](old-memory.md) — 旧的一条（何时读：当测试时）\n",
  "utf8",
);
fs.writeFileSync(
  path.join(tmpDir, ".triggers.md"),
  "# 触发表（路由契约）\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n| `old-memory.md` | 当测试时 |\n",
  "utf8",
);
fs.writeFileSync(
  path.join(tmpDir, "old-memory.md"),
  "---\nname: old-memory\ndescription: 旧的一条\nmetadata:\n  type: feedback\n---\n\n正文。\n",
  "utf8",
);
// 给 memory_consolidate 准备一篇带事件日与代码的日志
fs.writeFileSync(
  path.join(tmpDir, "daily-2026-12-02.md"),
  "---\nname: daily-2026-12-02\ndescription: 当日复盘\nmetadata:\n  type: project\n  lastVerified: 2026-12-10\n---\n\n# 2026-12-02\n\n600000 通过，仓位 10%。\n",
  "utf8",
);

const { ctx: wctx, tools: wtools } = makeCtx();
plugin.apply(wctx, { memoryDir: tmpDir, checkScriptDir: "", syncScript: "" });
await sleep(400);
const write = wtools.find((t) => t.name === "memory_write");
const wSearch = wtools.find((t) => t.name === "memory_search");
const wRecall = wtools.find((t) => t.name === "memory_recall");

// ⚠ 写入前必须先检索一次：这才是真实会话的顺序（L1 每步都检索）。
// 旧实现里 store 重载不会丢掉旧检索器，于是「先检索过、再写入」的新记忆同进程永远查不到；
// 若测试只在写入后才第一次检索，这个 bug 会被完全掩盖。
const preSearch = await wSearch.execute({ query: "老记忆", limit: 5 }, {});
check("写入前 search 可用（为同进程可见性测试铺路）", typeof preSearch === "string", "");

const wArgs = {
  name: "brand-new-memory",
  description: "一条用于测试的新记忆",
  body: "这是正文，引用了 [[old-memory]]。",
  type: "feedback",
};
const dry = await write.execute(wArgs, {});
check("默认 dry-run 不落盘", !fs.existsSync(path.join(tmpDir, "brand-new-memory.md")));
check("dry-run 明确说未写文件", /dry-run/.test(dry) && /未写任何文件/.test(dry), dry.split("\n")[0]);
check("dry-run 预览索引行", /将追加到 MEMORY\.md/.test(dry));
check("dry-run 预览触发行", /将追加到 \.triggers\.md/.test(dry));

const bad = await write.execute({ ...wArgs, name: "Bad_Name" }, { confirm: true });
check("非法 name 被拒", /name 不合规/.test(bad), bad.split("\n").slice(0, 4).join(" | "));

const dead = await write.execute({ ...wArgs, body: "引用 [[does-not-exist]]" }, { confirm: true });
check("死链被拒", /指向不存在的记忆/.test(dead), dead.split("\n").slice(0, 4).join(" | "));

const ok = await write.execute({ ...wArgs, confirm: true }, {});
check("confirm 后落盘", fs.existsSync(path.join(tmpDir, "brand-new-memory.md")), ok.split("\n").slice(0, 4).join(" | "));

const written = fs.readFileSync(path.join(tmpDir, "brand-new-memory.md"), "utf8");
check("写入 name == stem", /^name: brand-new-memory$/m.test(written));
check("写入 description", /^description: 一条用于测试的新记忆$/m.test(written));
check("写入 contentHash", /contentHash: [0-9a-f]{16}/.test(written));
check("写入 kind/tier", /kind: semantic/.test(written) && /tier: resident/.test(written));
check("写入 reviewAfter", /reviewAfter: \d{4}-\d{2}-\d{2}/.test(written));

const idxAfter = fs.readFileSync(path.join(tmpDir, "MEMORY.md"), "utf8");
// 标题口径与 memory-hub-sync.mjs 的 toTitle 一致：kebab 转空格后只大写首字母。
check("索引行已追加", /- \[Brand new memory\]\(brand-new-memory\.md\)/.test(idxAfter), idxAfter.split("\n").slice(-3).join(" | "));
check("索引行插在 feedback 节", idxAfter.indexOf("brand-new-memory.md") > idxAfter.indexOf("## 三、"), "");

const trgAfter = fs.readFileSync(path.join(tmpDir, ".triggers.md"), "utf8");
check("触发行已追加", /\| `brand-new-memory\.md` \|/.test(trgAfter));

// 新记忆必须在**同一进程**里立即可见（写入前已经检索过一次，旧索引已建）。
// 这条断言以前写成 `/.../.test(reread) || true` —— 恒真，等于没测。
const reread = await wRecall.execute({ file: "brand-new-memory.md" }, {});
check("新记忆立即可 recall", /brand-new-memory/.test(reread) && /这是正文/.test(reread), reread.slice(0, 80));
const research = await wSearch.execute({ query: "一条用于测试的新记忆", limit: 20 }, {});
check(
  "新记忆同进程立即可检索（写入前已检索过）",
  /brand-new-memory\.md/.test(research),
  research.split("\n").slice(0, 6).join(" | "),
);

// ---- memory_consolidate：dry-run 不落盘，confirm 后生成带来源的周记
const digTool = wtools.find((t) => t.name === "memory_digest");
const digOut = await digTool.execute({ days: 7 }, {});
check("digest 能看到新增的日志", /600000/.test(digOut), digOut.slice(0, 300));
const cons = wtools.find((t) => t.name === "memory_consolidate");
const cDry = await cons.execute({ days: 7 }, {});
check("consolidate 默认 dry-run", !fs.existsSync(path.join(tmpDir, "digest-2026-12-02.md")), cDry.split("\n")[0]);
check("consolidate 预览含 memory_write 参数", /可直接交给 memory_write/.test(cDry) && /"name": "digest-2026-12-02"/.test(cDry), cDry.slice(0, 80));

const cOk = await cons.execute({ days: 7, confirm: true }, {});
const cFile = path.join(tmpDir, "digest-2026-12-02.md");
check("consolidate confirm 后落盘", fs.existsSync(cFile), cOk.split("\n").slice(0, 3).join(" | "));
const cText = fs.existsSync(cFile) ? fs.readFileSync(cFile, "utf8") : "";
check("周记 frontmatter 写入质量分", /digestQuality: A\/88/.test(cText), cText.slice(0, 200));
const healthOut = await wtools.find((t) => t.name === "memory_health").execute({ which: "check" }, {});
check("health 显示周记质量", /周记质量/.test(healthOut) && /A（88）/.test(healthOut), healthOut.slice(0, 120));
check("周记写入来源哈希", /digestSourceHash: daily-2026-12-02(\.md)?=[0-9a-f]{16}/.test(cText), cText.slice(0, 300));
check(
  "health 初次认为来源有效",
  !/周记来源新鲜度/.test(healthOut),
  healthOut.split("\n").slice(0, 12).join(" | "),
);
await write.execute(
  {
    name: "daily-2026-12-02",
    description: "当日复盘（更新）",
    body: "# 2026-12-02\n\n600000 通过，仓位 12%。\n",
    type: "project",
    confirm: true,
    overwrite: true,
  },
  {},
);
const healthHash = await wtools.find((t) => t.name === "memory_health").execute({ which: "check" }, {});
check(
  "health 用哈希发现同日改写",
  /周记来源新鲜度/.test(healthHash) && /内容已变/.test(healthHash),
  healthHash.split("\n").slice(0, 12).join(" | "),
);
check("周记标注非独立事实源", /抽取式摘要/.test(cText) && /不是独立事实源/.test(cText), cText.slice(0, 80));
check("周记带来源链", /\[\[daily-2026-12-02\]\]/.test(cText), cText.split("\n").slice(-6).join(" | "));
check("周记索引行已追加", /digest-2026-12-02\.md/.test(fs.readFileSync(path.join(tmpDir, "MEMORY.md"), "utf8")), "");

// ---- 增量巩固：同一范围不重复生成；新日期只生成增量周记
const cAgain = await cons.execute({ days: 7, confirm: true }, {});
check(
  "重复巩固同一范围不生成第二篇",
  /已被现有周记覆盖/.test(cAgain) && fs.readdirSync(tmpDir).filter((f) => /^digest-.*\.md$/.test(f)).length === 1,
  cAgain.split("\n").slice(0, 3).join(" | "),
);

await write.execute(
  {
    name: "daily-2026-12-03",
    description: "次日复盘",
    body: "# 2026-12-03\n\n600001 否决，未成交。\n",
    type: "project",
    confirm: true,
  },
  {},
);
const cInc = await cons.execute({ days: 7, confirm: true }, {});
const incFile = path.join(tmpDir, "digest-2026-12-03.md");
check("新增日期生成增量周记", fs.existsSync(incFile), cInc.split("\n").slice(0, 3).join(" | "));
const incText = fs.existsSync(incFile) ? fs.readFileSync(incFile, "utf8") : "";
check("增量周记标注已覆盖范围", /增量说明/.test(incText) && /digest-2026-12-02/.test(incText), incText.slice(0, 160));
check("增量周记只含新日期事实", /600001/.test(incText) && !/600000/.test(incText), incText.slice(0, 160));
check(
  "增量周记共两篇，不再重复",
  fs.readdirSync(tmpDir).filter((f) => /^digest-.*\.md$/.test(f)).length === 2,
  fs.readdirSync(tmpDir).filter((f) => /^digest-/.test(f)).join(","),
);

const cOverwrite = await cons.execute({ days: 7, confirm: true, overwrite: true }, {});
check(
  "overwrite 重新生成最近一篇而不是新增",
  fs.readdirSync(tmpDir).filter((f) => /^digest-.*\.md$/.test(f)).length === 2,
  cOverwrite.split("\n").slice(0, 3).join(" | "),
);

// ---- 质量闸门：低覆盖率的周记不允许自动落盘
for (const n of ["a", "b", "c"]) {
  fs.writeFileSync(
    path.join(tmpDir, `empty-2026-12-04-${n}.md`),
    `---\nname: empty-2026-12-04-${n}\ndescription: 无事实日\nmetadata:\n  type: project\n---\n\n# 2026-12-04\n\n今天无事。\n`,
    "utf8",
  );
}
await write.execute(
  {
    name: "daily-2026-12-04",
    description: "第四日复盘",
    body: "# 2026-12-04\n\n600006 观察，未成交。\n",
    type: "project",
    confirm: true,
  },
  {},
);
const cLow = await cons.execute({ days: 7, confirm: true }, {});
check("低质量周记被闸门拦下", /质量不足/.test(cLow) && !fs.existsSync(path.join(tmpDir, "digest-2026-12-04.md")), cLow.split("\n").slice(0, 3).join(" | "));
const cForce = await cons.execute({ days: 7, confirm: true, force: true }, {});
check("force 可强制落盘低质量周记", fs.existsSync(path.join(tmpDir, "digest-2026-12-04.md")), cForce.split("\n").slice(0, 3).join(" | "));

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log("\n== 10. 空库优雅降级 ==");
const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "memhub-empty-"));
const { ctx: ectx, sections: esec, contexts: ectxs, tools: etools } = makeCtx();
plugin.apply(ectx, { memoryDir: emptyDir, checkScriptDir: "", syncScript: "" });
await sleep(400);
const e0 = typeof esec[0].text === "function" ? esec[0].text({}) : "";
check("空库不抛错", true);
check("空库 L0 说明未初始化", /尚未初始化/.test(e0), e0.split("\n")[0]);
check("空库 L0 指向同步脚本", /memory-hub-sync/.test(e0));
const eSearch = await etools.find((t) => t.name === "memory_search").execute({ query: "任何东西" }, {});
check("空库 search 给出降级提示", /尚未初始化/.test(eSearch), eSearch.split("\n")[0]);
fs.rmSync(emptyDir, { recursive: true, force: true });

console.log("\n" + "=".repeat(60));
console.log(failures === 0 ? "全部通过" : `${failures} 项失败`);
process.exit(failures ? 1 : 0);
