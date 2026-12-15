/**
 * test-acceptance-superset.mjs — SPEC §7.4 验收：
 *   插件 `memory_search` 对同一问题返回的结果集 ⊇ 旧 `dsh-memory-router` 的触发匹配结果。
 *
 * 怎么做到「可执行」而不是「看着像」：
 *   1. 从旧 router 源码里**原样摘出**它的匹配函数（parseTriggers / keywords / scoreTrigger /
 *      matchTriggers）——它们是纯函数，不依赖 ctx，所以能直接跑。
 *   2. 对同一批真实查询，算出旧 router 会返回的 file 集合（它的 limit 是 maxBodied=2，
 *      这里取**全部命中**，即比它实际注入的更多，是更严的对照）。
 *   3. 用新插件的 memory_search 跑同一查询，取它返回的**全部命中**（不是 top-3 显示）。
 *   4. 断言：旧集合 ⊆ 新集合。
 *
 * 为什么这个断言有意义：旧 router 只匹配 `.triggers.md`；新插件的 Lane A 就是同一个匹配，
 * 所以「旧集合 ⊆ 新集合」应当恒成立 —— 若不成立，说明 Lane A 被 RRF 的 minScore / 证据闸门
 * 吃掉了，那是真回归。
 *
 * 用法：node test-acceptance-superset.mjs
 * 退出码：0 = 每条查询都是超集；1 = 有回归
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectRealDir, pathQuery } from "./lib/test-paths.mjs";
import { contentTerms, DEFAULT_RETRIEVAL } from "./lib/retrieval.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * 真实库目录：**不硬编码**（老写法是 `~/.dsh/memory`，迁移后那里只是 junction）。
 * 由 lib/test-paths.mjs 统一解析：环境变量 → `<盘>\agent-memory\dsh` → 老位置回退。
 */
const REAL_DIR = detectRealDir();

/** 路径类查询样本的盘符从实际库位置推导，不写死 `D:\`。 */
const PATH_QUERY = pathQuery(undefined, REAL_DIR);

/**
 * v3.5 契约细化：旧 router 的命中里，**只靠停用词重叠**的那部分不再要求保留。
 *
 * 例：旧 router 用未过滤的 2 字切片，「看板 8792 端口是什么」会因为「什么」
 * 命中 `p-5a1ae3-2026-11-20.md`（触发行是「用户问「想用 AI 赚钱能做什么」」）。
 * 这不是召回，是模板噪声；保留它会让无关查询稳定返回十几篇。
 * 过滤口径与插件 `legacyHasContentTerm` 一致：触发行里至少要有一个内容词。
 */
function oldMatchHasContent(file, query) {
  const row = oldTriggers.find((r) => r.file === file);
  const hay = String((row && row.trigger) || "").toLowerCase();
  const terms = contentTerms(query, DEFAULT_RETRIEVAL);
  return terms.some((t) => t.length >= 2 && hay.indexOf(t) !== -1);
}

let failures = 0;
function check(label, cond, detail) {
  const ok = Boolean(cond);
  if (!ok) failures++;
  console.log(`${ok ? "  OK  " : "  FAIL"} ${label}${detail ? "  — " + detail : ""}`);
}

// ================================================================ 旧 router 的匹配逻辑（原样摘录）
// 出处：D:\dsh-plugins\dsh-memory-router\lib\index.js 第 68–123、234–248 行
// 注意：这几段是**纯函数**，只依赖入参，所以可以脱离 ctx 直接跑。

function parseTriggersOld(text) {
  var out = [];
  var lines = String(text || "").split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var m = lines[i].match(/^\|\s*`([A-Za-z0-9._-]+\.md)`\s*\|\s*(.+?)\s*\|\s*$/);
    if (m) out.push({ file: m[1], trigger: m[2] });
  }
  return out;
}

function keywordsOld(text) {
  var out = [];
  var cjk = String(text || "").match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (var i = 0; i < cjk.length; i++) {
    var run = cjk[i];
    var maxLen = Math.min(4, run.length);
    for (var len = maxLen; len >= 2; len--) {
      for (var s = 0; s + len <= run.length; s++) out.push(run.slice(s, s + len));
    }
  }
  var ascii = String(text || "").toLowerCase().match(/[a-z0-9_./\\-]{3,}/g) || [];
  for (var j = 0; j < ascii.length; j++) out.push(ascii[j]);
  return out;
}

function scoreTriggerOld(keys, trigger) {
  var lower = String(trigger || "").toLowerCase();
  var score = 0;
  var seen = Object.create(null);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (seen[k]) continue;
    seen[k] = 1;
    if (lower.indexOf(k) !== -1) score += k.length >= 6 ? 3 : k.length >= 4 ? 2 : 1;
  }
  return score;
}

/** 旧 router 的匹配（limit=Infinity 表示取全部命中，比它实际注入的 2 篇更严）。 */
function oldRouterMatches(triggers, requestText) {
  var keys = keywordsOld(requestText);
  if (!keys.length) return [];
  var scored = [];
  for (var i = 0; i < triggers.length; i++) {
    var row = triggers[i];
    var s = scoreTriggerOld(keys, row.trigger);
    if (s > 0) scored.push({ file: row.file, score: s });
  }
  scored.sort(function (a, b) {
    return b.score - a.score || (a.file < b.file ? -1 : 1);
  });
  return scored.map(function (x) {
    return x.file;
  });
}

// ================================================================ fake ctx（跑新插件）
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
    async writeText(t, content) {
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

// ================================================================ 真实查询集
// 查询集（通用示例主题，适配 demo hub；也可换成自己库里的真实问题）
const QUERIES = [
  "我上次说记忆要落在哪个库",
  PATH_QUERY,
  "怎么防止 git 对象丢失",
  "写 bat 文件路径会被吃掉怎么办",
  "计划任务弹窗怎么静默",
  "原子写 symlink 的坑",
  "硬编码路径为什么不行",
  "AlphaToken 是什么",
  "阈值从 12 变成 20",
  "LexicalNote 大小写敏感吗",
  "拒答的判据是什么",
  "示例指标最新值",
  "git reflog 怎么找回",
  "Windows 计划任务无窗",
  "wrscript 壳",
  "按字节写 bat",
  "大小写敏感的标识符",
  "两个实体 AlphaToken",
  "今天天气怎么样", // 无关查询：两边都应为空
  "帮我写个排序算法", // 无关查询
];

// ================================================================ run
console.log("== 0. 前置 ==");
check("真实库存在", fs.existsSync(REAL_DIR), REAL_DIR);
if (!fs.existsSync(REAL_DIR)) process.exit(1);

const triggersText = fs.readFileSync(path.join(REAL_DIR, ".triggers.md"), "utf8");
const oldTriggers = parseTriggersOld(triggersText);
check("解析到旧触发表行", oldTriggers.length > 0, `${oldTriggers.length} 行`);

const plugin = await import("file:///" + path.join(HERE, "lib", "index.js").replace(/\\/g, "/"));
const { ctx, tools } = makeCtx();
plugin.apply(ctx, { memoryDir: REAL_DIR, checkScriptDir: "", syncScript: "", enableUsageTracking: false });
await sleep(700);
const search = tools.find((t) => t.name === "memory_search");
check("插件已激活", Boolean(search));

/** 从 memory_search 的输出里抽出全部命中文件名（含未显示的 N 篇只给数字，所以 limit 调大）。 */
async function newPluginHits(query) {
  // limit 必须大于「旧 router 全部命中数」的最大值（实测 22），否则对照物会被显示上限截断。
  const out = await search.execute({ query, limit: 100 }, {});
  const files = new Set();
  for (const m of out.matchAll(/### \d+\. `([^`]+\.md)`/g)) files.add(m[1]);
  const noHit = /没有与/.test(out);
  return { files, noHit, out };
}

console.log("\n== 1. 逐查询：旧 router 命中 ⊆ 新插件命中 ==");
console.log("    （旧侧取全部触发命中，比它实际注入的 2 篇更严；新侧 limit=20）\n");

let checked = 0;
let supersetFails = 0;
for (const q of QUERIES) {
  const oldFiles = oldRouterMatches(oldTriggers, q).filter((f) => oldMatchHasContent(f, q));
  const { files: newFiles, noHit } = await newPluginHits(q);
  const missing = oldFiles.filter((f) => !newFiles.has(f));
  const ok = missing.length === 0;
  if (!ok) supersetFails++;
  checked++;
  const label = `「${q.length > 26 ? q.slice(0, 26) + "…" : q}」`;
  if (ok) {
    console.log(
      `  OK   ${label} 旧 ${oldFiles.length} 篇 / 新 ${newFiles.size} 篇` +
        (oldFiles.length === 0 && newFiles.size === 0 ? "（双方都无命中）" : ""),
    );
  } else {
    console.log(`  FAIL ${label} 旧 ${oldFiles.length} 篇 / 新 ${newFiles.size} 篇；**旧有但新缺**: ${missing.join(", ")}`);
  }
}

console.log("");
check(`全部 ${checked} 条查询都是超集（旧 ⊆ 新）`, supersetFails === 0, supersetFails ? `${supersetFails} 条回归` : "0 回归");

console.log("\n== 2. 新增召回（旧 router 检索不到、新插件能检索到）==");
// 正确口径：新命中集**严格大于**旧命中集的部分，就是新增召回。
// （不要写成「期望篇旧侧未命中」——旧 router 靠模板前缀的 2 字切片几乎总能「命中」期望篇，
//  但它是靠噪声命中的，排序不可信；真正的改进是**多了多少篇**，以及期望篇是否排在前面。）
const IMPROVED = [
  { q: "git reflog 怎么找回", expect: "git-object-loss-defense.md" },
  { q: "CREATE_NO_WINDOW 是什么", expect: "win-scheduled-tasks-silent.md" },
  { q: "阈值从 12 变成 20", expect: "example-update-metric.md" },
  { q: "原子写 rename symlink", expect: "feedback-atomic-write-breaks-symlinks.md" },
  { q: "环境变量 回退 解析链", expect: "feedback-no-hardcoded-paths.md" },
];
let improved = 0;
for (const it of IMPROVED) {
  const oldFiles = new Set(oldRouterMatches(oldTriggers, it.q));
  const { files: newFiles } = await newPluginHits(it.q);
  const gained = [...newFiles].filter((f) => !oldFiles.has(f));
  if (gained.length > 0) improved++;
  const rank = it.expect ? [...newFiles].indexOf(it.expect) + 1 : 0;
  console.log(
    `  ${gained.length > 0 ? "OK  " : "    "} 「${it.q}」 旧 ${oldFiles.size} 篇 / 新 ${newFiles.size} 篇；新增 ${gained.length} 篇` +
      (it.expect ? `；期望篇排第 ${rank || "未命中"}` : ""),
  );
}
check("至少 2 条查询证明新插件扩展了召回", improved >= 2, `${improved} 条`);

console.log("\n== 3. 无关查询双方都不命中 ==");
// 为什么不能沿用「今天天气怎么样 / 帮我写个排序算法」：
//   「排序」「算法」在量化/工程日志里是真词（操作记录里就有「排序」），
//   在 108 篇、跨 4 个 agent 的库上它们**不是无关查询**，命中是正确行为。
//   拿它们当反例只会把「库变全」误判成「检索变松」。
// 正确做法：从库正文里**现场验证**一个稀有词不存在，再用它构造查询；验证不了就跳过。
const corpus = fs
  .readdirSync(REAL_DIR)
  .filter((f) => f.endsWith(".md") && f !== "MEMORY.md" && !f.startsWith("."))
  .map((f) => fs.readFileSync(path.join(REAL_DIR, f), "utf8"))
  .join("\n")
  .toLowerCase();
const rare = ["赑屃", "螭吻", "量子隧穿酵母", "南宋官窑冰裂纹"].find((w) => !corpus.includes(w.toLowerCase()));
if (!rare) {
  console.log("  SKIP  库里找不到可验证的稀有词，跳过「无关查询」断言（非回归）");
} else {
  const unrelated = `请讲讲${rare}的历史典故与化学成分`;
  const oldFiles = oldRouterMatches(oldTriggers, unrelated);
  const { files: newFiles } = await newPluginHits(unrelated);
  check(
    `「${unrelated}」（经核验库内无此词）旧 ${oldFiles.length} 篇 / 新 ${newFiles.size} 篇`,
    newFiles.size === 0,
    newFiles.size ? [...newFiles].join(", ") : "",
  );
}

console.log("\n" + "=".repeat(60));
console.log(failures === 0 ? "全部通过：SPEC §7.4 超集验收成立" : `${failures} 项失败`);
process.exit(failures ? 1 : 0);
