/**
 * dsh-memory-hub — 把统一记忆库（~/.dsh/memory/）按需路由进每个会话，并提供读写工具。
 *
 * 与旧 `dsh-memory-router` 的差别（这是本次升级的全部意义）：
 *   旧：只匹配 `.triggers.md` 触发表，索引行与正文完全不参与检索，命中就把整篇正文
 *       截断注入 ⇒ 遇到 100 KB 的 example-style-guide.md 会撑爆，且触发表没写到的记忆永远
 *       检索不到。
 *   新：四路召回（触发表 / 索引行 BM25F / 正文 BM25 / wiki-link 1 跳邻接）+ RRF 融合，
 *       参数见 research/github-memory-systems.md §4 P1/P2/P4/P7 与本包 retrieval.mjs。
 *
 * 三类贡献（SPEC §6）：
 *   1. `ctx.systemPrompt.section()`  L0 常驻：库路径 + 纪律 + tier:resident 条目一行摘要
 *      （≤ residentBudgetTokens，默认 600 token）。
 *   2. `ctx.systemPrompt.context()`  L1 每步：检索 top-N 的**索引行原文**（不含正文），
 *      ≤ perTurnBudgetTokens（默认 400 token）。超预算显式告知「已省略 N 篇」，绝不静默截断。
 *   3. `ctx.tools.register()`        八件工具：
 *      memory_search（只列命中+来源）、memory_recall（取正文，L2 预算）、
 *      memory_write（dry-run 预览 → confirm 落盘，自动维护索引行与触发行）、
 *      memory_health（跑 memory-check / memory-lint / memory-hub-sync --check）、
 *      memory_stats（读 .memory-usage.json 的命中次数与最后命中时间）。
 *      memory_analytics（按代码/关键词聚合时间线、结论分布与翻转）。
 *      memory_digest（按日期范围生成抽取式摘要，保留来源）。
 *      memory_consolidate（把摘要整理成周记提案，默认 dry-run，确认后走同一写入链）。
 *
 * 契约（全部用 cordis_inspect_query 对**运行中的** Harness 核过，不是凭印象）：
 *   - `systemPrompt.section({name, order, text})` / `.context({name, order, text})`：
 *     `text` 可以是 `(ctx) => string`，在 assembly 时**同步**求值 ⇒ 异步数据必须提前备好。
 *   - `tools.register({name, description, parameters, output:{schema, render}, execute})`：
 *     `parameters` 是 JSON Schema（`{type:'object', properties, required}`），不是 defineTool DSL。
 *   - `fs.resolve(path)` → FsTarget；`fs.stat(target)` → `{version, type, size}|undefined`；
 *     `fs.readText(target)`；`fs.listDir(target)` → `FsDirEntry[]`（`type: 'file'|'directory'|'other'`）；
 *     `fs.writeText(target, content, expected?)`，expected 为
 *     `{kind:'createIfAbsent'}` 或 `{kind:'replaceIfVersion', version}`。
 *   - `subprocess.spawn({argv, cwd, stdio, graceMs, signal})` → handle；`handle.done` 解析
 *     `{exitCode, signal}`；`handle.collected.stdout.readFrom(0).text`（偏移式、非消费）。
 *   - `agent/inbox/claimed` 是 emit 事件，payload `{agent, message, turn}`。
 *   - `agent/created` / `agent/disposed` 是 emit 事件，payload `{agent}`。
 *
 * ⚠ Config 为什么是「动态解析 + 可能 undefined」：
 *   插件以 link/file 方式安装时，真实路径在 profile 之外（如 D:\...\pkg\dsh-memory-hub），
 *   裸 `import "@deepseek-ai/schemastery"` 会 `ERR_MODULE_NOT_FOUND`（实测确认）。
 *   所以这里用 `createRequire(DSH_PROFILE_DIR/package.json)` 去 profile 里解析；解析不到就
 *   导出 undefined —— Cordis 的 `resolveConfig` 在没有 Config 时原样返回用户 config，
 *   插件照常工作（只是没有 schema 校验与 UI 表单）。基线插件同样一个 import 都没有，同因。
 */

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_RETRIEVAL,
  retrieve,
  prepareRetrieval,
  parseTriggers,
  parseIndex,
  extractHeadings,
  estimateTokens,
  truncateByBudget,
  truncateByBudgetPaged,
  extractSection,
  contentTerms,
  evidenceQuality,
} from "./retrieval.mjs";
import { buildFactIndex, analyzeEntity, formatSideSequence, draftConflicts } from "./analytics.mjs";
import { buildDigest } from "./digest.mjs";
import { buildEntityIndex } from "./entity-graph.mjs";
import { planConsolidation } from "./consolidation.mjs";

var name = "dsh-memory-hub";
var inject = ["systemPrompt", "tools"];

/** 在一方 guidance 之后；环境后缀从 10000 开始。 */
var SECTION_ORDER = 9500;
var CONTEXT_ORDER = 9600;

var INDEX_FILE = "MEMORY.md";
var TRIGGERS_FILE = ".triggers.md";
var MANIFEST_FILE = ".hub-manifest.json";
var ALIASES_FILE = ".entity-aliases.json";
var HEALTH_FILE = ".memory-health.json";
var USAGE_FILE = ".memory-usage.json";

  var NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
  // 2026-12-14 安全审查补充：
  // ① 长度上限——原校验无上限，一个 300 字符的 name 能落盘成功，
  //    但 Windows 路径上限 260 与某些工具的列宽都会出问题；且索引行会被撑爆。
  // ② Windows 保留设备名——`aux`/`con`/`prn`/`nul`/`com1`/`lpt1` 等**能通过**
  //    NAME_RE（都是合法的小写字母串），写入后 `existsSync` 还返回 true
  //    （实测：写 aux.md 后 existsSync=true 但 Test-Path=false），
  //    会让"是否已存在"的判断错乱，后续 overwrite 逻辑可能覆盖到设备。
  var NAME_MAX_LEN = 80;
  var WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  function nameInvalidReason(rawName) {
    var s = String(rawName || "");
    if (!s) return "缺 name";
    if (!NAME_RE.test(s)) return 'name 不合规："' + s + '"（只允许小写字母/数字/连字符）';
    if (s.length > NAME_MAX_LEN) return 'name 过长（' + s.length + ' > ' + NAME_MAX_LEN + "）";
    if (WIN_RESERVED.test(s)) return 'name 是 Windows 保留设备名："' + s + '"（会与系统设备冲突）';
    return "";
  }

/** 与 memory-hub-sync.mjs 的 TYPE_SECTIONS 保持一致（memory_write 要往正确的节里插行）。 */
var TYPE_SECTIONS = [
  ["## 一、通用工程纪律（命中即必读）", ["discipline"]],
  ["## 二、按仓库（命中路径即必读）", ["project"]],
  ["## 三、按工作方式（用户偏好，命中即必读）", ["user", "feedback"]],
  ["## 四、Reference（去哪找东西）", ["reference"]],
  ["## 五、Profile（用户画像，按需注入）", ["profile"]],
];

var TYPE_TRIGGER = {
  feedback: "当要按用户已确认的工作方式做事、或要避免同类返工时",
  user: "当要判断用户偏好 / 沟通与交付口径时",
  project: "当任务命中该项目 / 仓库 / 路径时",
  reference: "当要查事实落点、清单、外部位置时",
  discipline: "当改代码 / 跑测试 / 做工程决策前",
  profile: "当需要用户背景 / 画像上下文时",
};
var TYPE_TRIGGER_FALLBACK = "当命中该主题时";

/**
 * 触发表行的正文：**不写类型前缀**，只放这一行真正独有的路由条件。
 *
 * 为什么（2026-10-17 实测缺陷）：早先每行都写成
 *   `当任务命中该项目 / 仓库 / 路径时；典型场景：<具体内容>`
 * 于是「任务」「命中」「场景」覆盖了全部 37 行 —— 任何含「任务」的查询都会命中
 * 所有 project 类记忆（`计划任务弹窗怎么静默` 因此返回 14 篇噪声，其中 4 篇纯属前缀命中）。
 *
 * `type` 已经写在 frontmatter 与 MEMORY.md 分节里，不需要在触发行重复。
 * 与 `memory-hub-sync.mjs` 的 `triggerTextFor()` 保持同一口径，否则同步回来的
 * 触发行与插件新写的触发行风格不一致。
 */
function triggerTextFor(type, description) {
  var scene = firstClause(description, 80);
  return scene || TYPE_TRIGGER[type] || TYPE_TRIGGER_FALLBACK;
}

var KIND_BY_TYPE = {
  feedback: "semantic",
  discipline: "semantic",
  user: "semantic",
  profile: "semantic",
  project: "episodic",
  reference: "semantic",
};
var TIER_BY_TYPE = {
  feedback: "resident",
  discipline: "resident",
  user: "resident",
  profile: "resident",
  project: "on-demand",
  reference: "on-demand",
};
var REVIEW_MONTHS = { feedback: 12, discipline: 12, user: 12, profile: 12, project: 3, reference: 6 };
var DEFAULT_REVIEW_MONTHS = 6;

var ALLOWED_TYPES = ["feedback", "project", "reference", "user", "discipline", "profile"];

// ============================================================ 0. 小工具

function isNum(v) {
  return typeof v === "number" && Number.isFinite(v);
}

function clampNum(v, lo, hi, fallback) {
  var n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function clampInt(v, lo, hi, fallback) {
  return Math.trunc(clampNum(v, lo, hi, fallback));
}

/** 把参数归一成去重、限长的字符串数组（aliases / supersedes 用）。 */
function listOfArg(v, limit) {
  var arr = Array.isArray(v) ? v : String(v == null ? "" : v).split(/[,，]/);
  var out = [];
  var cap = limit || 20;
  for (var i = 0; i < arr.length; i++) {
    var s = String(arr[i]).trim();
    if (s && out.indexOf(s) === -1) out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

function strOf(v) {
  return typeof v === "string" ? v : "";
}

function joinPath(dir, file) {
  var d = String(dir == null ? "" : dir).replace(/[\\/]+$/, "");
  if (!d) return String(file);
  return d + "\\" + file;
}

function dirOf(p) {
  return String(p == null ? "" : p).replace(/[\\/][^\\/]+$/, "");
}

function truncate(text, max) {
  var t = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  if (max <= 1) return t.slice(0, max);
  return t.slice(0, max - 1).replace(/\s+$/, "") + "…";
}

function firstClause(text, max) {
  var t = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  if (!t) return "";
  var m = /^(.{1,300}?)[，。；;,.!?！？、]/.exec(t);
  return truncate(m ? m[1] : t, max == null ? 60 : max);
}

function toTitle(rawName) {
  var words = String(rawName || "")
    .replace(/\.md$/, "")
    .split("-")
    .filter(Boolean);
  if (!words.length) return String(rawName || "");
  var joined = words.join(" ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

function nowIso() {
  return new Date().toISOString();
}

function isoDate(d) {
  return String(d).slice(0, 10);
}

/**
 * 本地日历日期（YYYY-MM-DD）。
 *
 * ⚠ 2026-12-14 审计 P2-8：`lastVerified` 原来用 `isoDate(nowIso())`，而 `nowIso()`
 * 是 **UTC**（`toISOString()`）。北京时间的 00:00–07:59 属于 UTC 的前一天，
 * 于是这个时段写入的记忆会把 `lastVerified` 记成"昨天"，`reviewAfter`
 * （按 +3/6/12 月算）整体错一天，与 `.memory-health.json` 的日期口径也会混。
 * 判据：`lastVerified` 语义是"人什么时候核过"= **本地日历日**，不是时刻。
 */
function localIsoDate(d) {
  var dt = d instanceof Date ? d : new Date();
  if (Number.isNaN(dt.getTime())) return isoDate(String(d));
  var y = dt.getFullYear();
  var m = String(dt.getMonth() + 1).padStart(2, "0");
  var day = String(dt.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}

function addMonths(iso, months) {
  var d = new Date(String(iso) + "T00:00:00Z");
  if (Number.isNaN(d.getTime())) return String(iso);
  var day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  var last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return isoDate(d.toISOString());
}

function reviewAfterFor(type, lastVerified) {
  var months = REVIEW_MONTHS[type] == null ? DEFAULT_REVIEW_MONTHS : REVIEW_MONTHS[type];
  return addMonths(lastVerified, months);
}

function sha16(s) {
  return createHash("sha256").update(String(s), "utf8").digest("hex").slice(0, 16);
}

/** 来源哈希专用：归一化换行与行尾空白，避免纯格式改动触发「来源已变」。 */
function hashBody(s) {
  var normalized = String(s == null ? "" : s)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n+$/, "");
  return sha16(normalized);
}

/** 正文 4-gram 集合：用于写入时的近似重复提示（只提示，不阻断）。 */
function bodyTokenSet(s) {
  var t = String(s || "")
    .toLowerCase()
    .replace(/\s+/g, "");
  var out = new Set();
  for (var i = 0; i + 4 <= t.length; i++) out.add(t.slice(i, i + 4));
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  var inter = 0;
  for (var x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function normalizeBody(text) {
  return String(text == null ? "" : text).replace(/\r\n?/g, "\n").replace(/^\s+|\s+$/g, "");
}

function sectionHeadingFor(type) {
  for (var i = 0; i < TYPE_SECTIONS.length; i++) {
    if (TYPE_SECTIONS[i][1].indexOf(type) !== -1) return TYPE_SECTIONS[i][0];
  }
  return TYPE_SECTIONS[0][0];
}

function splitFrontmatter(raw) {
  var text = String(raw == null ? "" : raw).replace(/^\uFEFF/, "");
  var lines = text.split(/\r?\n/);
  if (lines[0] !== "---") return { hasFm: false, head: "", body: text };
  var close = -1;
  for (var i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      close = i;
      break;
    }
  }
  if (close === -1) return { hasFm: false, head: "", body: text };
  return { hasFm: true, head: lines.slice(1, close).join("\n"), body: lines.slice(close + 1).join("\n") };
}

/** 只认本插件需要的几个键：name/description（顶层）与 type/kind/tier/lastVerified/reviewAfter（metadata 内）。 */
function parseFrontmatterMeta(head) {
  var out = {
    name: "",
    description: "",
    type: "",
    kind: "",
    tier: "",
    lastVerified: "",
    reviewAfter: "",
    aliases: [],
    supersedes: [],
    digestQuality: "",
    digestSourceHash: "",
  };
  var lines = String(head || "").split(/\r?\n/);
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var m = /^([ \t]*)([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (!m) continue;
    var indented = m[1].length > 0;
    var key = m[2];
    var val = String(m[3] || "").trim().replace(/^["']|["']$/g, "");
    // v3：aliases / supersedes 是列表字段，支持行内 [a, b] 与块列表两种写法。
    if (key === "aliases" || key === "supersedes") {
      var arr = out[key] || (out[key] = []);
      if (val === "" || val === "[" || val === "|") {
        for (var k = i + 1; k < lines.length; k++) {
          var lm = /^\s*-\s*(.+)$/.exec(lines[k]);
          if (!lm) break;
          arr.push(lm[1].trim().replace(/^["']|["']$/g, ""));
          i = k;
        }
      } else {
        var inner = val.replace(/^\[/, "").replace(/\]$/, "");
        var segs = inner.split(/[,，]/);
        for (var si = 0; si < segs.length; si++) {
          var sv = segs[si].trim().replace(/^["']|["']$/g, "");
          if (sv) arr.push(sv);
        }
      }
      continue;
    }
    if (!indented) {
      if (key === "name") out.name = val;
      else if (key === "description") out.description = val;
      continue;
    }
    if (key === "type") out.type = val;
    else if (key === "kind") out.kind = val;
    else if (key === "tier") out.tier = val;
    else if (key === "lastVerified") out.lastVerified = val;
    else if (key === "reviewAfter") out.reviewAfter = val;
    else if (key === "digestQuality") out.digestQuality = val;
    else if (key === "digestSourceHash") out.digestSourceHash = val;
  }
  return out;
}

/** 从消息 content 里取纯文本（UserMessage.content 可能是字符串或 ContentBlock[]）。 */
function textOf(message) {
  if (!message) return "";
  var content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    var parts = [];
    for (var i = 0; i < content.length; i++) {
      var c = content[i];
      if (c && typeof c.text === "string") parts.push(c.text);
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * 解析 `memory-hub-sync.mjs --check --json` 的输出（纯函数，模块级便于单测）。
 * 输出可能带前后噪声，所以先整段解析，失败再截首个 `{` 到最后一个 `}`。
 */
function parseSyncJson(output) {
  var raw = String(output == null ? "" : output);
  var candidates = [raw];
  var first = raw.indexOf("{");
  var last = raw.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  for (var ci = 0; ci < candidates.length; ci++) {
    try {
      var o = JSON.parse(candidates[ci]);
      if (o && typeof o === "object" && o.counts) return o;
    } catch (e) {
      /* 试下一个候选 */
    }
  }
  return null;
}

/**
 * 从 `memory-hub-sync.mjs --check --json` 的输出里取一句人话摘要。
 *
 * ⚠ 不能「只保留以 `{` 开头的行再拼起来」（旧实现）：该脚本输出的是
 * `JSON.stringify(payload, null, 2)` —— **美化过的多行 JSON**，只有第一行是 `{`，
 * 拼起来变成 `"{"`，`JSON.parse` 必然失败 ⇒ 摘要永远缺失，模型只能自己啃整段 JSON。
 * 2026-12-10 审查实测确认（旧输出里只有标题没有摘要行）。
 */
function summarizeSyncJson(output) {
  var o = parseSyncJson(output);
  if (!o) return null;
  var c = o.counts;
  var health = isNum(o.health && o.health.score) ? o.health.score : null;
  return (
    "统一库 " +
    (c.hubEntries == null ? "?" : c.hubEntries) +
    " 篇 / 上游 " +
    (c.upstreamEntries == null ? "?" : c.upstreamEntries) +
    " 篇；errors " +
    (c.errors == null ? "?" : c.errors) +
    "，warnings " +
    (c.warnings == null ? "?" : c.warnings) +
    (c.orphans ? "，orphans " + c.orphans : "") +
    (health !== null ? "；健康分 " + health + "/100" : "") +
    // 2026-12-13：orphans 全部来自 no-upstream-source（上游库不在本机）时，
    // errors 计数会让人以为记忆库坏了。这里显式说明口径，避免误判。
    (function () {
      var errs = Array.isArray(o.errors) ? o.errors : [];
      if (errs.length === 0) return "";
      var orphanOnly = 0;
      for (var i = 0; i < errs.length; i++) {
        var e = errs[i];
        var code = e && typeof e === "object" ? String(e.code || "") : "";
        if (code === "no-upstream-source") orphanOnly++;
      }
      if (orphanOnly === 0) return "";
      if (orphanOnly === errs.length) {
        return "（errors 全部是 no-upstream-source：上游 Qoder/ZCode/WorkBuddy 库不在本机，记忆正文本身仍可读；不要据此删记忆）";
      }
      return "（其中 " + orphanOnly + " 条是 no-upstream-source：上游库不在本机）";
    })()
  );
  }

  /**
   * 从 sync 的 errors 里统计 no-upstream-source 的 sources 分布，并附一句可操作诊断。
   *
   * 典型场景：上游（qoder / workbuddy / zcode）库整体不在本机时，统一库里的条目全部变成
   * orphan。这**不是记忆库损坏**，但原输出只写「--prune 可删」，读者容易把仍在用的正文删掉。
   */
  function orphanSourceBreakdown(o) {
    var errs = o && Array.isArray(o.errors) ? o.errors : [];
    var bySource = {};
    for (var i = 0; i < errs.length; i++) {
      var e = errs[i];
      if (!e || typeof e !== "object") continue;
      if (String(e.code || "") !== "no-upstream-source") continue;
      var m = /sources \[([^\]]+)\]/.exec(String(e.message || ""));
      var list = m ? m[1].split(",") : ["?"];
      for (var k = 0; k < list.length; k++) {
        var s = list[k].trim();
        if (!s) continue;
        bySource[s] = (bySource[s] || 0) + 1;
      }
    }
    var keys = Object.keys(bySource).sort();
    if (keys.length === 0) return null;
    return {
      bySource: bySource,
      text: keys
        .map(function (s) {
          return s + " " + bySource[s] + " 篇";
        })
        .join(" / "),
    };
  }

/**
 * 把 sync 的 JSON 压成「模型真正需要的那几项」。
 *
 * 为什么不直接丢原始 JSON：`sources` 段会列出全部 store 路径（几千字符），
 * 而错误明细排在它后面 —— 2026-12-10 实测，原样截断到 6000 字符时
 * **13 条 `no-upstream-source` 错误一条都看不到**，只看得到一堆路径。
 * 体检工具的价值在于「哪里坏了」，不在于「路径长什么样」。
 */
function compactSyncJson(o) {
  var checks = o.health && Array.isArray(o.health.checks) ? o.health.checks : [];
  var nonOk = [];
  for (var i = 0; i < checks.length; i++) {
    var c = checks[i] || {};
    if (c.level && c.level !== "ok") nonOk.push({ id: c.id, level: c.level, count: c.count });
  }
  var errors = Array.isArray(o.errors) ? o.errors : [];
  var warnings = Array.isArray(o.warnings) ? o.warnings : [];
  var clip = function (s) {
    var t = String(s == null ? "" : s);
    return t.length > 300 ? t.slice(0, 299) + "…" : t;
  };
  // 2026-12-13 修复：sync 的 errors/warnings 是对象数组（{code, message, file?}），
  // 旧实现直接 String() 每个元素 ⇒ 全部变成 "[object Object]"，memory_health 无法诊断。
  var fmtIssue = function (item) {
    if (item == null) return "";
    if (typeof item === "string") return clip(item);
    if (typeof item !== "object") return clip(String(item));
    var code = item.code == null ? "" : String(item.code);
    var message = item.message == null ? "" : String(item.message);
    var file = item.file == null ? "" : String(item.file);
    var head = code ? "[" + code + "] " : "";
    if (!message && file) message = file;
    return clip(head + message);
  };
  var orphanInfo = orphanSourceBreakdown(o);
  return JSON.stringify(
    {
      counts: o.counts,
      health: { score: o.health ? o.health.score : undefined, checks: checks.length, nonOk: nonOk },
      orphanSources: orphanInfo ? orphanInfo.bySource : undefined,
      errors: errors.slice(0, 8).map(fmtIssue),
      warnings: warnings.slice(0, 8).map(fmtIssue),
      errorsTotal: errors.length,
      warningsTotal: warnings.length,
    },
    null,
    2,
  );
}

/**
 * 定位 profile 目录的候选列表。
 *
 * ⚠ 为什么不能只读 `DSH_PROFILE_DIR`（2026-10-17 线上实测）：
 *   `DSH_PROFILE_DIR` 是 **shell-env 插件在每次工具执行时注入给 shell 的**变量
 *   （`dsh-shell-env` 的 `collect()`：`values[DSH_PROFILE_DIR_KEY] = profile.dir`），
 *   它**不在 Host 进程自己的 `process.env` 里**。所以在插件 `apply()` 里读它永远是空，
 *   于是 `Config` 导出成 `undefined`，`Config.listConfigs` 报 `status: "absent"`。
 *   （对照：`dsh-connect-workbuddy` 的 Config 是静态 `import z from "@deepseek-ai/schemastery"`，
 *     它装在 profile 的 node_modules 里所以能解析；我们是 link 安装，解析不到。）
 *
 * 所以按「从最可靠到最不可靠」列锚点：
 *   1. `DSH_HOME/profiles/<DSH_PROFILE>` —— Host 里 `DSH_HOME` 通常有值（实测有）
 *   2. `DSH_HOME/profiles` 下唯一/第一个含 node_modules 的 profile 目录（兜底扫描）
 *   3. `DSH_PROFILE_DIR` —— 在 shell 里跑测试时它反而有值，保留
 *   4. `DSH_HOME/package.json` —— 某些部署把依赖装在这里
 */
function profileAnchors() {
  var out = [];
  var dshHome = strOf(process.env.DSH_HOME).trim();
  var profileName = strOf(process.env.DSH_PROFILE).trim();
  var profileDir = strOf(process.env.DSH_PROFILE_DIR).trim();

  // ⚠ **最可靠的锚点**：不依赖 env，也不依赖插件自己的物理位置。
  //
  // 2026-10-17 两轮实测教训：
  //   ① Host 进程的 `process.env` 里**一个 DSH_* 变量都没有** —— 那些变量是
  //      dsh-shell-env 注入给「工具执行环境」的，不是 Host 自己的。基于 env 的锚点全落空。
  //   ② `import.meta.url` 也不能用：`install_bundle` 把包以 **symlink** 装进 profile，
  //      Node 按真实路径解析 ⇒ `import.meta.url` 指向**源目录**
  //      （实测 `file:///D:/%E6%9D%82%E7%89%A9/.../pkg/dsh-memory-hub/lib/index.js`），
  //      上溯出来的不是 profile。这是符号链接安装下的必然结果，不是偶发。
  //
  // 真正稳定的事实只有两个，按可靠性排序：
  //   1. **默认 DSH_HOME = `<homedir>/.dsh`** —— 与 env 无关，DSH 自己的
  //      `resolveDshHome()` 也是这个默认值。
  //   2. profile 目录 = `<dshHome>/profiles/<name>`；名字未知时扫 `profiles/*`，
  //      取含 node_modules 且有 `dsh-profile-*` package.json 的那个。
  //
  // env 里如果**有**值仍然优先用（shell 里跑测试、或将来 Host 注入时）。
  var home = "";
  try {
    home = strOf(process.env.USERPROFILE) || strOf(process.env.HOME);
  } catch (e) {
    home = "";
  }
  var defaultDshHome = home ? joinPath(home, ".dsh") : "";
  var effectiveDshHome = dshHome || defaultDshHome;

  // 候选 profile 名：env 给的优先，否则扫目录
  var candidateNames = [];
  if (profileName) candidateNames.push(profileName);
  try {
    var scanned = fsListDirSync(joinPath(effectiveDshHome, "profiles"));
    for (var si = 0; si < scanned.length; si++) {
      var sn = scanned[si];
      if (sn.charAt(0) === "." || sn === "node_modules") continue;
      if (candidateNames.indexOf(sn) === -1) candidateNames.push(sn);
    }
  } catch (e) {
    /* 扫不到就只靠 env 给的名字 */
  }

  for (var ci = 0; ci < candidateNames.length; ci++) {
    var pdir = joinPath(joinPath(effectiveDshHome, "profiles"), candidateNames[ci]);
    // 优先「装了依赖 + 是 dsh profile」的目录
    var pkgJson = joinPath(pdir, "package.json");
    if (fsExistsSync(joinPath(pdir, "node_modules"))) out.push(pkgJson);
    else if (fsExistsSync(pkgJson)) out.push(pkgJson);
  }

  if (profileDir) out.push(joinPath(profileDir, "package.json"));
  if (dshHome) out.push(joinPath(dshHome, "package.json"));
  if (defaultDshHome) out.push(joinPath(defaultDshHome, "package.json"));

  // 去重，保持顺序
  var seen = Object.create(null);
  var uniq = [];
  for (var ui = 0; ui < out.length; ui++) {
    var key = String(out[ui]).toLowerCase();
    if (seen[key]) continue;
    seen[key] = 1;
    uniq.push(out[ui]);
  }
  return uniq;
}

/** 取父目录（不依赖 node:path，保持模块加载期可用）。 */
function dirnamePath(p) {
  var s = String(p).replace(/[\\/]+$/, "");
  var i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  return i <= 0 ? s : s.slice(0, i);
}

/** 极小的同步 fs 辅助（这里只用来定位路径，不走 ctx.fs —— apply() 是同步的）。 */
function fsListDirSync(dir) {
  try {
    return require$2("node:fs").readdirSync(dir);
  } catch (e) {
    return [];
  }
}

function fsExistsSync(p) {
  try {
    return require$2("node:fs").existsSync(p);
  } catch (e) {
    return false;
  }
}

/** 同步 require（Config 在模块加载期求值，不能 await）。 */
var require$2 = createRequire(import.meta.url);

function loadSchemastery() {
  var anchors = profileAnchors();
  var tried = [];
  for (var i = 0; i < anchors.length; i++) {
    try {
      var req = createRequire(anchors[i]);
      var mod = req("@deepseek-ai/schemastery");
      var z = mod && mod.default ? mod.default : mod;
      if (z && typeof z.object === "function") {
        lastSchemaAnchor = anchors[i];
        return z;
      }
      tried.push(anchors[i] + ": 解析到了但没有 object()");
    } catch (e) {
      tried.push(anchors[i] + ": " + String((e && e.code) || (e && e.message) || e));
    }
  }
  lastSchemaError = tried.join(" | ");
  // 诊断：把真实失败原因写进 stderr 一次（只在解析失败时，不影响正常路径）。
  try {
    if (typeof process !== "undefined" && process.stderr && process.env.DSH_MEMORY_HUB_DEBUG) {
      process.stderr.write(
        "[dsh-memory-hub] schemastery 解析失败\n" +
          "  import.meta.url = " + String(import.meta.url) + "\n" +
          "  anchors(" + anchors.length + ") = " + JSON.stringify(anchors, null, 2) + "\n" +
          "  tried = " + JSON.stringify(tried, null, 2) + "\n",
      );
    }
  } catch (e) {
    /* ignore */
  }
  return null;
}

/** 诊断用：schemastery 是从哪个锚点解析到的 / 为什么失败。 */
var lastSchemaAnchor = null;
var lastSchemaError = null;

function buildConfigSchema() {
  var z = loadSchemastery();
  if (!z) return undefined;
  try {
    return z.object({
      // ---- 路径 ----
      memoryDir: z.string().default(""),
      checkScriptDir: z.string().default(""),
      syncScript: z.string().default(""),
      pythonPath: z.string().default(""),

      // ---- 检索（research §4 P1/P2/P7）----
      rrfK: z.number().default(1),
      bm25K1: z.number().default(1.2),
      bm25B: z.number().default(0.75),
      weightTitle: z.number().default(3),
      weightDescription: z.number().default(1.5),
      weightHeadings: z.number().default(2),
      weightBody: z.number().default(1),
      bodyTermCap: z.number().default(20),
      graphSeeds: z.number().default(3),
      exactIntentBoost: z.number().default(2),
      graphHopDecay: z.number().default(0.5),
      minScore: z.number().default(0.12),
      minContentTerms: z.number().default(2),
      minStrongTermLength: z.number().default(4),

      // ---- v3 检索质量 ----
      enableAliasExpansion: z.boolean().default(true),
      enableDedup: z.boolean().default(true),
      dedupSim: z.number().default(0.82),
      enableMmr: z.boolean().default(true),
      mmrLambda: z.number().default(0.8),
      mmrPool: z.number().default(24),
      supersededPenalty: z.number().default(0.35),
      digestPenalty: z.number().default(0.75),

      // ---- v3.5 鲁棒性 / 时效 / 一致性 ----
      enableFuzzy: z.boolean().default(true),
      enableDateIntent: z.boolean().default(true),
      dateMatchBoost: z.number().default(1.6),
      enableConflictScan: z.boolean().default(true),
      conflictScanLimit: z.number().default(8),

      // ---- 三档预算（research §4 P4）----
      residentBudgetTokens: z.number().default(600),
      residentMaxLines: z.number().default(10),
      perTurnBudgetTokens: z.number().default(400),
      recallBudgetTokensPerDoc: z.number().default(2000),
      recallBudgetTokensTotal: z.number().default(6000),
      indexBudgetTokens: z.number().default(3000),

      // ---- 行为 ----
      maxHits: z.number().default(3),
      storeCacheTtlMs: z.number().default(15000),
      enableTriggerMatch: z.boolean().default(true),
      enableUsageTracking: z.boolean().default(true),
      enableHealthNote: z.boolean().default(true),
      healthNoteMinScore: z.number().default(90),
    });
  } catch (e) {
    return undefined;
  }
}

var Config = buildConfigSchema();

// ============================================================ 2. apply

function apply(ctx, config) {
  var cfg = config && typeof config === "object" ? config : {};

  // ---- 配置归一（全部 clamp，配置写错也不能让插件挂掉）----
  var storeCacheTtlMs = clampInt(cfg.storeCacheTtlMs, 1000, 600000, 15000);
  var residentBudget = clampInt(cfg.residentBudgetTokens, 200, 4000, 600);
  var residentMaxLines = clampInt(cfg.residentMaxLines, 0, 40, 10);
  var perTurnBudget = clampInt(cfg.perTurnBudgetTokens, 120, 4000, 400);
  var recallPerDoc = clampInt(cfg.recallBudgetTokensPerDoc, 200, 20000, 2000);
  var recallTotal = clampInt(cfg.recallBudgetTokensTotal, 400, 60000, 6000);
  var indexBudget = clampInt(cfg.indexBudgetTokens, 400, 40000, 3000);
  var maxHits = clampInt(cfg.maxHits, 1, 10, 3);
  var healthNoteMinScore = clampNum(cfg.healthNoteMinScore, 0, 100, 90);

  var enableTriggerMatch = cfg.enableTriggerMatch !== false;
  var enableUsageTracking = cfg.enableUsageTracking !== false;
  var enableHealthNote = cfg.enableHealthNote !== false;

  function getFs() {
    try {
      return ctx.get("fs") || null;
    } catch (e) {
      return null;
    }
  }

  function getSubprocess() {
    try {
      return ctx.get("subprocess") || null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 统一告警入口。降级可以，但**不能无声**：埋点那边已经踩过一次「静默 return null
   * 导致线上无从定位」的坑（见 doRecordUsage），检索是更热的路径，同样适用。
   */
  function warnLog(message, err) {
    try {
      if (ctx.logger && typeof ctx.logger.warn === "function") {
        ctx.logger.warn(
          "dsh-memory-hub: " + message + (err ? ": " + String((err && err.stack) || (err && err.message) || err) : ""),
        );
      }
    } catch (e) {
      /* 日志失败绝不能阻断主流程 */
    }
  }

  // ------------------------------------------------------------ 2.1 路径

  /**
   * 统一库位置解析（**不硬编码盘符**）。
   *
   * 2026-10-17 迁移到 D 盘时这里曾写死 `<memoryDir>`。
   * 硬编码的问题不是「写错了」，而是**换机器 / 换盘 / 用户改目录时必须改代码**，
   * 而且漏改就静默走错库。现在改成按优先级探测，路径从「常量」变成「配置 + 探测」。
   *
   * 解析优先级（高 → 低）：
   *   1. `config.memoryDir`         —— profile patch 显式配置（生产推荐，最可控）
   *   2. `$DSH_MEMORY_HUB_DIR`      —— 环境变量（临时换库 / 测试）
   *   3. `$DSH_MEMORY_ROOT/dsh`     —— 根目录环境变量（与 tools/memory-paths.mjs 同口径）
   *   4. 配置文件 `%APPDATA%\dsh-memory\paths.json` 的 `hubDir` / `root`
   *   5. **自动探测**：找名为 `agent-memory` 的根目录
   *        · 本插件安装盘根目录下
   *        · `$DSH_HOME` 同盘根目录下
   *        · 其它存在的盘符（仅 Windows，按盘符顺序找）
   *   6. `$DSH_HOME/memory`         —— 老默认位置
   *   7. `~/.dsh/memory`            —— 兜底
   *
   * 第 5 条带「存在性检查」是刻意的：库被删 / 换机器时插件必须**自动回退**，
   * 搬家不能让插件哑掉。
   */
  var ROOT_DIR_NAME = "agent-memory";
  var HUB_SUBDIR = "dsh";

  /** 读用户级配置文件（不存在 / 坏了都返回 null，不抛错）。 */
  function readPathsConfig() {
    try {
      var fsMod = require$2("node:fs");
      var candidates = [];
      var explicit = strOf(process.env.DSH_MEMORY_CONFIG).trim();
      if (explicit) candidates.push(explicit);
      var appData = strOf(process.env.APPDATA).trim();
      if (appData) candidates.push(joinPath(joinPath(appData, "dsh-memory"), "paths.json"));
      var up = strOf(process.env.USERPROFILE).trim() || strOf(process.env.HOME).trim();
      if (up) candidates.push(joinPath(joinPath(up, ".dsh"), "memory-paths.json"));
      for (var i = 0; i < candidates.length; i++) {
        try {
          if (!fsMod.existsSync(candidates[i])) continue;
          var o = JSON.parse(fsMod.readText ? fsMod.readText(candidates[i]) : fsMod.readFileSync(candidates[i], "utf8"));
          if (o && typeof o === "object") return o;
        } catch (e) {
          /* 单个候选坏掉就试下一个 */
        }
      }
    } catch (e) {
      /* 配置读取失败不影响默认逻辑 */
    }
    return null;
  }

  /** 从某个绝对路径上溯找 `agent-memory` 根目录。 */
  function detectRootFrom(absPath) {
    try {
      var fsMod = require$2("node:fs");
      var p = String(absPath || "").replace(/[\\/]+$/, "");
      // 取盘符根（C:\ / D:\ ...）
      var m = p.match(/^([A-Za-z]:)[\\/]/);
      if (m) {
        var driveRoot = m[1] + "\\";
        var candidate = joinPath(driveRoot, ROOT_DIR_NAME);
        if (dirExistsSync(candidate)) return candidate;
      }
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  /** 扫描所有盘符找 `agent-memory`（仅 Windows；非 Windows 返回 null）。 */
  function scanDrivesForRoot() {
    try {
      if (process.platform !== "win32") return null;
      var fsMod = require$2("node:fs");
      for (var c = 65; c <= 90; c++) {
        var driveRoot = String.fromCharCode(c) + ":\\";
        try {
          if (!fsMod.existsSync(driveRoot)) continue;
        } catch (e) {
          continue;
        }
        var candidate = joinPath(driveRoot, ROOT_DIR_NAME);
        if (dirExistsSync(candidate)) return candidate;
      }
    } catch (e) {
      /* ignore */
    }
    return null;
  }

  // DSH_HOME 本身**就是** `.dsh` 目录；USERPROFILE/HOME 是它的父目录。
  // 无条件拼 `.dsh` 会得到 `~\.dsh\.dsh\memory`（基线代码实测踩过，别回退）。
  function homeDshDir() {
    var env = strOf(process.env.DSH_HOME).trim();
    if (env) return env;
    var up = strOf(process.env.USERPROFILE).trim() || strOf(process.env.HOME).trim();
    return up ? joinPath(up, ".dsh") : null;
  }

  /** 同步判断一个路径是否是可读目录（模块加载期也会调用，不能用 async fs 服务）。 */
  function dirExistsSync(p) {
    try {
      return !!(p && require$2("node:fs").existsSync(p));
    } catch (e) {
      return false;
    }
  }

  /** 探测「记忆根目录」（不含 hub 子目录）。返回 { root, source }。 */
  function detectRoot() {
    var envRoot = strOf(process.env.DSH_MEMORY_ROOT).trim();
    if (envRoot && dirExistsSync(envRoot)) return { root: envRoot, source: "环境变量 DSH_MEMORY_ROOT" };

    var c = readPathsConfig();
    if (c) {
      if (typeof c.root === "string" && c.root.trim() && dirExistsSync(c.root.trim())) {
        return { root: c.root.trim(), source: "配置文件 root" };
      }
      if (typeof c.hubDir === "string" && c.hubDir.trim()) {
        // 给了 hubDir 就直接当库目录用（下面 memoryDir 会优先用它）
        return { root: null, source: "配置文件 hubDir" };
      }
    }

    // 本插件安装盘 → DSH_HOME 盘 → 全盘扫描
    var bySelf = detectRootFrom(strOf(process.env.DSH_PROFILE_DIR).trim() || strOf(process.env.DSH_HOME).trim());
    if (bySelf) return { root: bySelf, source: "插件安装盘探测" };
    var byDsh = detectRootFrom(homeDshDir());
    if (byDsh) return { root: byDsh, source: "DSH_HOME 同盘探测" };
    var byScan = scanDrivesForRoot();
    if (byScan) return { root: byScan, source: "全盘扫描" };

    return { root: null, source: "未探测到" };
  }

  function memoryDir() {
    // 1) 显式配置
    var custom = strOf(cfg.memoryDir).trim();
    if (custom) return custom;

    // 2) 环境变量：库目录优先，其次根目录
    var envHub = strOf(process.env.DSH_MEMORY_HUB_DIR).trim();
    if (envHub) return envHub;

    // 3) 配置文件 hubDir
    var c = readPathsConfig();
    if (c && typeof c.hubDir === "string" && c.hubDir.trim()) return c.hubDir.trim();

    // 4) 探测根目录 → <root>/dsh
    var d = detectRoot();
    if (d.root) return joinPath(d.root, HUB_SUBDIR);

    // 5) 老位置回退
    var dsh = homeDshDir();
    return dsh ? joinPath(dsh, "memory") : null;
  }

  /** 取父目录（不依赖 node:path，保持模块加载期可用）。 */
  function dirnameOf(p) {
    var s = String(p || "").replace(/[\\/]+$/, "");
    var i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
    return i <= 0 ? "" : s.slice(0, i);
  }

  /** 判断是否是一个存在的**文件**（脚本定位用，目录不算）。 */
  function fileExistsSync(p) {
    try {
      if (!p) return false;
      return require$2("node:fs").statSync(p).isFile();
    } catch (e) {
      return false;
    }
  }

  /** 本模块的真实路径（link 安装时指向源仓库，正好能用来找同仓库的 tools/）。 */
  function moduleDir() {
    try {
      return dirnameOf(fileURLToPath(import.meta.url));
    } catch (e) {
      return "";
    }
  }

  /**
   * 体检 / 同步脚本的**候选目录**（按优先级，全部由配置或探测推导，无绝对路径字面量）。
   *
   * 为什么是「候选目录列表」而不是「一个工具目录」：
   *   `memory-check.mjs` / `memory-lint.mjs` 随 DSH 工作区走，
   *   `memory-hub-sync.mjs` 在 memory-upgrade 仓库的 `tools/` 下 —— **两者不在同一目录**。
   *   旧实现 `detectToolDir()` 先定一个目录再拼文件名，注定只能找到其中一边，
   *   而找不到的那一边是**静默跳过**（memory_health 少跑一项，界面上看不出来）。
   *   现在改成「收集候选目录 → 按脚本名各自查找」。
   *
   * 探测顺序：
   *   1. `config.checkScriptDir`（显式配置，最高优先级）
   *   2. 环境变量 `DSH_MEMORY_SCRIPT_DIR` / `DSH_MEMORY_TOOLS_DIR`
   *   3. 配置文件 `%APPDATA%\dsh-memory\paths.json` 的 `checkScriptDir` / `toolsDir` / `scriptDir`
   *   4. 从本模块真实路径上溯 6 层，每层看自身与 `tools/` `scripts/` `bin/` 子目录
   *      （仓库内布局：`<repo>/pkg/dsh-memory-hub/lib/index.js` → `<repo>/tools/`）
   *   5. 记忆根目录附近（库和工具常一起搬）：`<root>` 的父目录、`<root>/tools`
   *   6. 用户 home 下常见工程目录的有界扫描（只扫 2 层，不递归全盘）
   */
  function scriptDirCandidates() {
    var out = [];
    var push = function (p) {
      var s = strOf(p).trim();
      if (!s) return;
      s = s.replace(/[\\/]+$/, "");
      if (out.indexOf(s) < 0) out.push(s);
    };

    // 1) 显式配置
    push(cfg.checkScriptDir);

    // 2) 环境变量
    push(process.env.DSH_MEMORY_SCRIPT_DIR);
    push(process.env.DSH_MEMORY_TOOLS_DIR);

    // 3) 配置文件
    var c = readPathsConfig();
    if (c) {
      push(c.checkScriptDir);
      push(c.toolsDir);
      push(c.scriptDir);
    }

    // 4) 本模块真实路径上溯（symlink 安装 ⇒ 指向源仓库，能找到 tools/）
    var dir = moduleDir();
    for (var i = 0; dir && i < 6; i++) {
      push(dir);
      push(joinPath(dir, "tools"));
      push(joinPath(dir, "scripts"));
      push(joinPath(dir, "bin"));
      var up = dirnameOf(dir);
      if (!up || up === dir) break;
      dir = up;
    }

    // 5) 记忆根目录附近
    var md = memoryDir();
    if (md) {
      var root = dirnameOf(md);
      if (root) {
        push(dirnameOf(root));
        push(root);
        push(joinPath(root, "tools"));
      }
    }

    // 6) 用户 home 下常见工程目录（有界：只看一层子目录 + 其常见工作区子目录）
    try {
      var fsMod = require$2("node:fs");
      var home = strOf(process.env.USERPROFILE).trim() || strOf(process.env.HOME).trim();
      var bases = home ? [joinPath(home, "Documents"), joinPath(home, "source"), joinPath(home, "code"), joinPath(home, "dev"), joinPath(home, "projects")] : [];
      for (var b = 0; b < bases.length; b++) {
        var kids = [];
        try {
          kids = fsMod.readdirSync(bases[b]);
        } catch (e2) {
          continue;
        }
        for (var k = 0; k < kids.length && k < 60; k++) {
          var kidDir = joinPath(bases[b], kids[k]);
          push(kidDir);
          push(joinPath(kidDir, "default-workspace"));
          push(joinPath(kidDir, "workspace"));
          push(joinPath(kidDir, "scripts"));
          push(joinPath(kidDir, "tools"));
        }
      }
    } catch (e) {
      /* 扫描失败只是少几个候选，不影响其它来源 */
    }

    return out;
  }

  /**
   * 按脚本名查找真实文件路径，找不到返回 ""。
   *
   * 显式配置可以是**文件**也可以是**目录**（历史上 patch 里两种都出现过）。
   */
  function findScript(basename, explicit) {
    var e = strOf(explicit).trim();
    if (e) {
      if (fileExistsSync(e)) return e;
      var joined = joinPath(e, basename);
      if (fileExistsSync(joined)) return joined;
    }
    var dirs = scriptDirCandidates();
    for (var i = 0; i < dirs.length; i++) {
      var cand = joinPath(dirs[i], basename);
      if (fileExistsSync(cand)) return cand;
    }
    return "";
  }

  /**
   * 诊断用：返回「找不到脚本时，试过哪些目录」。
   * 让 memory_health 的提示能直接告诉用户该配什么，而不是只说「未配置」。
   */
  function scriptSearchHint(basename) {
    var dirs = scriptDirCandidates();
    var shown = dirs.slice(0, 8).join("\n    ");
    return (
      "找不到 " + basename + "。已试过 " + dirs.length + " 个候选目录（前 8 个）：\n    " + shown +
      "\n  修法（任一）：config.checkScriptDir / 环境变量 DSH_MEMORY_SCRIPT_DIR / " +
      "配置文件 %APPDATA%\\dsh-memory\\paths.json 的 checkScriptDir"
    );
  }

  /** 兼容旧调用：返回第一个能找到 memory-check.mjs 的目录（找不到回退第一个存在的候选）。 */
  function checkScriptDir() {
    var f = findScript("memory-check.mjs", cfg.checkScriptDir);
    if (f) return dirnameOf(f);
    var dirs = scriptDirCandidates();
    for (var i = 0; i < dirs.length; i++) if (dirExistsSync(dirs[i])) return dirs[i];
    return "";
  }

  /** 同步工具路径：显式配置 → 配置文件 → 按名查找。 */
  function syncScriptPath() {
    var explicit = strOf(cfg.syncScript).trim();
    if (explicit && fileExistsSync(explicit)) return explicit;
    var c = readPathsConfig();
    if (c && typeof c.syncScript === "string" && c.syncScript.trim() && fileExistsSync(c.syncScript.trim())) {
      return c.syncScript.trim();
    }
    return findScript("memory-hub-sync.mjs", explicit);
  }

  // ------------------------------------------------------------ 2.2 文件读写

  async function readTextOrNull(absPath) {
    var fs2 = getFs();
    if (!fs2) return null;
    try {
      var target = await fs2.resolve(absPath);
      var info = await fs2.stat(target);
      if (!info || info.type !== "file") return null;
      return await fs2.readText(target);
    } catch (e) {
      return null;
    }
  }

  /**
   * 记忆库写入的沙箱策略。
   *
   * ⚠ 为什么必须显式传（2026-10-17 实测，源码 `dsh-fs-sandbox/lib/index.js:154`）：
   * `checkedTarget()` 里写的是 `const policy = sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()`。
   * 插件不传第 5 个参数时，后端用**会话当前策略**兜底 —— 默认 `workspace-write`
   * + 会话 cwd 作根。记忆库在 `~/.dsh/memory/`，几乎总在会话工作区之外，于是：
   *   `cannot write "...\.dsh\memory\x.md": file access denied under workspace-write mode`
   * 这不是 bug，是沙箱按会话边界正常生效。
   *
   * 解法：记忆库是**用户级全局库**，不属于任何会话工作区，写它必须用全局权限。
   * 所以这里显式给 `danger-full-access`。
   *
   * 安全边界（必须有，否则等于把整个 FS 的写权限交给模型可控路径）：
   * 调用方 `writeTextFile` 先过 `assertInsideMemoryDir()`，只允许写 memoryDir 之内。
   * 提升只对这一棵子树生效。
   */
  function memoryWritePolicy() {
    return { mode: "danger-full-access", workspaceRoot: "" };
  }

  /** 写前硬校验：目标必须落在 memoryDir 之内，否则抛错。 */
  function assertInsideMemoryDir(absPath) {
    var dir = memoryDir();
    if (!dir) throw new Error("无法解析记忆库目录");
    var norm = function (p) {
      return String(p).replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
    };
    var base = norm(dir);
    var target = norm(absPath);
    if (target !== base && target.indexOf(base + "/") !== 0) {
      throw new Error("拒绝写入记忆库之外的路径：" + absPath);
    }
  }

  async function writeTextFile(absPath, text, opts) {
    var fs2 = getFs();
    if (!fs2) throw new Error("fs 服务不可用，无法写入记忆库");
    assertInsideMemoryDir(absPath);
    var options = opts || {};
    var target = await fs2.resolve(absPath);
    var info = await fs2.stat(target);
    if (info && info.type !== "file") throw new Error("目标不是普通文件：" + absPath);
    var policy = memoryWritePolicy();
    if (options.createOnly) {
      if (info) throw new Error("文件已存在：" + absPath);
      await fs2.writeText(target, text, { kind: "createIfAbsent" }, undefined, policy);
      return { operation: "create" };
    }
    if (info) {
      if (options.cas === false) {
        await fs2.writeText(target, text, undefined, undefined, policy);
        return { operation: "update" };
      }
      await fs2.writeText(
        target,
        text,
        { kind: "replaceIfVersion", version: info.version },
        undefined,
        policy,
      );
      return { operation: "update" };
    }
    await fs2.writeText(target, text, { kind: "createIfAbsent" }, undefined, policy);
    return { operation: "create" };
  }

  async function listMarkdownFiles(dir) {
    var fs2 = getFs();
    if (!fs2) return [];
    try {
      var target = await fs2.resolve(dir);
      var info = await fs2.stat(target);
      if (!info || info.type !== "directory") return [];
      var entries = await fs2.listDir(target);
      var out = [];
      if (!entries || typeof entries.length !== "number") return out;
      for (var i = 0; i < entries.length; i++) {
        var e = entries[i] || {};
        var nm = strOf(e.name);
        if (!nm || !/\.md$/i.test(nm)) continue;
        if (nm === INDEX_FILE) continue;
        if (nm.charAt(0) === "." || nm.indexOf("_backup") === 0) continue;
        if (e.type === "directory") continue;
        out.push(nm);
      }
      out.sort(function (a, b) {
        return a < b ? -1 : a > b ? 1 : 0;
      });
      return out;
    } catch (e) {
      return [];
    }
  }

  // ------------------------------------------------------------ 2.3 库缓存

  var store = {
    at: 0,
    loaded: false,
    missing: false,
    dir: null,
    indexText: "",
    triggersText: "",
    indexRows: [],
    triggers: [],
    docs: [],
    metaByFile: new Map(),
    manifest: null,
    fileSet: new Set(),
    manualAliases: null,
    retrieval: null,
    // 与当前 docs 绑定的预构建检索器。**必须随 store 重置**：
    // 它内部持有建索引时的 docs / indexRows / metaByFile 引用，store 重载后若继续
    // 复用旧实例，检索就永远停在旧语料上（2026-12-10 审查实测：写入新记忆后
    // 同进程内 memory_search 查不到，必须重启 Host 才可见）。
    retriever: null,
    residentText: "",
    healthNote: "",
    // 进行中的加载 promise：并发调用必须 await 它，不能返回半成品 store
    // （2026-12-14 审计 P1-2；见 loadStore 注释）
    loading: null,
    // 按 store 生命周期缓存的重型派生结构（2026-12-14 审计 P2-14）。
    // 实测 buildFactIndex 25.5 ms、buildEntityIndex 16.2 ms，都在同步路径上；
    // 两者只依赖 (docs, metaByFile)，随 store 一起失效即可。
    factIndex: null,
    entityIndex: null,
  };

  function resetStore() {
    store.at = 0;
    store.loaded = false;
    store.missing = false;
    store.dir = null;
    store.indexText = "";
    store.triggersText = "";
    store.indexRows = [];
    store.triggers = [];
    store.docs = [];
    store.metaByFile = new Map();
    store.manifest = null;
    store.fileSet = new Set();
    store.manualAliases = null;
    store.retrieval = null;
    store.retriever = null;
    store.residentText = "";
    store.healthNote = "";
    // 重型派生缓存必须随 store 一起失效（否则检索/巩固会停在旧语料上）
    store.factIndex = null;
    store.entityIndex = null;
  }

  /** 把 Config 与 manifest.retrieval 叠到 DEFAULT_RETRIEVAL 上；嵌套对象必须补全（retrieve 是浅合并）。 */
  function buildRetrievalConfig() {
    var out = {
      rrfK: DEFAULT_RETRIEVAL.rrfK,
      bm25: { k1: DEFAULT_RETRIEVAL.bm25.k1, b: DEFAULT_RETRIEVAL.bm25.b },
      fieldWeights: {
        title: DEFAULT_RETRIEVAL.fieldWeights.title,
        description: DEFAULT_RETRIEVAL.fieldWeights.description,
        headings: DEFAULT_RETRIEVAL.fieldWeights.headings,
        body: DEFAULT_RETRIEVAL.fieldWeights.body,
      },
      graphHopDecay: DEFAULT_RETRIEVAL.graphHopDecay,
      graphSeeds: DEFAULT_RETRIEVAL.graphSeeds,
      exactIntentBoost: DEFAULT_RETRIEVAL.exactIntentBoost,
      phraseBoost: DEFAULT_RETRIEVAL.phraseBoost,
      phraseWindow: DEFAULT_RETRIEVAL.phraseWindow,
      exactPhraseBoost: DEFAULT_RETRIEVAL.exactPhraseBoost,
      bodyTermCap: DEFAULT_RETRIEVAL.bodyTermCap,
      topN: DEFAULT_RETRIEVAL.topN,
      termLengthWeight: DEFAULT_RETRIEVAL.termLengthWeight,
      minScore: DEFAULT_RETRIEVAL.minScore,
      minContentTerms: DEFAULT_RETRIEVAL.minContentTerms,
      minStrongTermLength: DEFAULT_RETRIEVAL.minStrongTermLength,
      minQueryCoverage: DEFAULT_RETRIEVAL.minQueryCoverage,
      stopwords: DEFAULT_RETRIEVAL.stopwords,
      typeWeight: DEFAULT_RETRIEVAL.typeWeight,
      recencyMaxBoost: DEFAULT_RETRIEVAL.recencyMaxBoost,
      recencyHalfLifeDays: DEFAULT_RETRIEVAL.recencyHalfLifeDays,
      noDecayTypes: DEFAULT_RETRIEVAL.noDecayTypes,
      enableAliasExpansion: DEFAULT_RETRIEVAL.enableAliasExpansion,
      enableEntityAliases: DEFAULT_RETRIEVAL.enableEntityAliases,
      aliasMinLength: DEFAULT_RETRIEVAL.aliasMinLength,
      enableDedup: DEFAULT_RETRIEVAL.enableDedup,
      dedupSim: DEFAULT_RETRIEVAL.dedupSim,
      enableMmr: DEFAULT_RETRIEVAL.enableMmr,
      mmrLambda: DEFAULT_RETRIEVAL.mmrLambda,
      mmrPool: DEFAULT_RETRIEVAL.mmrPool,
      supersededPenalty: DEFAULT_RETRIEVAL.supersededPenalty,
      digestPenalty: DEFAULT_RETRIEVAL.digestPenalty,
      enableFuzzy: DEFAULT_RETRIEVAL.enableFuzzy,
      fuzzyMaxEdits: DEFAULT_RETRIEVAL.fuzzyMaxEdits,
      fuzzyMaxRatio: DEFAULT_RETRIEVAL.fuzzyMaxRatio,
      fuzzyMinTerm: DEFAULT_RETRIEVAL.fuzzyMinTerm,
      enableDateIntent: DEFAULT_RETRIEVAL.enableDateIntent,
      dateMatchBoost: DEFAULT_RETRIEVAL.dateMatchBoost,
      enableConflictScan: DEFAULT_RETRIEVAL.enableConflictScan,
      conflictScanLimit: DEFAULT_RETRIEVAL.conflictScanLimit,
    };

    // Config 层（用户可在 cordis.patch.yml 里改）
    if (isNum(cfg.rrfK)) out.rrfK = cfg.rrfK;
    if (isNum(cfg.bm25K1)) out.bm25.k1 = cfg.bm25K1;
    if (isNum(cfg.bm25B)) out.bm25.b = cfg.bm25B;
    if (isNum(cfg.weightTitle)) out.fieldWeights.title = cfg.weightTitle;
    if (isNum(cfg.weightDescription)) out.fieldWeights.description = cfg.weightDescription;
    if (isNum(cfg.weightHeadings)) out.fieldWeights.headings = cfg.weightHeadings;
    if (isNum(cfg.weightBody)) out.fieldWeights.body = cfg.weightBody;
    if (isNum(cfg.bodyTermCap)) out.bodyTermCap = cfg.bodyTermCap;
    if (isNum(cfg.graphSeeds)) out.graphSeeds = cfg.graphSeeds;
    if (isNum(cfg.exactIntentBoost)) out.exactIntentBoost = cfg.exactIntentBoost;
    if (isNum(cfg.graphHopDecay)) out.graphHopDecay = cfg.graphHopDecay;
    if (isNum(cfg.minScore)) out.minScore = cfg.minScore;
    if (isNum(cfg.minContentTerms)) out.minContentTerms = cfg.minContentTerms;
    if (isNum(cfg.minStrongTermLength)) out.minStrongTermLength = cfg.minStrongTermLength;
    if (isNum(cfg.minQueryCoverage)) out.minQueryCoverage = cfg.minQueryCoverage;
    if (typeof cfg.enableAliasExpansion === "boolean") out.enableAliasExpansion = cfg.enableAliasExpansion;
    if (typeof cfg.enableDedup === "boolean") out.enableDedup = cfg.enableDedup;
    if (isNum(cfg.dedupSim)) out.dedupSim = cfg.dedupSim;
    if (typeof cfg.enableMmr === "boolean") out.enableMmr = cfg.enableMmr;
    if (isNum(cfg.mmrLambda)) out.mmrLambda = cfg.mmrLambda;
    if (isNum(cfg.mmrPool)) out.mmrPool = cfg.mmrPool;
    if (isNum(cfg.supersededPenalty)) out.supersededPenalty = cfg.supersededPenalty;
    if (isNum(cfg.digestPenalty)) out.digestPenalty = cfg.digestPenalty;
    if (typeof cfg.enableFuzzy === "boolean") out.enableFuzzy = cfg.enableFuzzy;
    if (typeof cfg.enableDateIntent === "boolean") out.enableDateIntent = cfg.enableDateIntent;
    if (isNum(cfg.dateMatchBoost)) out.dateMatchBoost = cfg.dateMatchBoost;
    if (typeof cfg.enableConflictScan === "boolean") out.enableConflictScan = cfg.enableConflictScan;
    if (isNum(cfg.conflictScanLimit)) out.conflictScanLimit = cfg.conflictScanLimit;

    // manifest 层（同步工具写入，优先于 Config，便于不改配置就调参）
    var mr = store.manifest && typeof store.manifest === "object" ? store.manifest.retrieval : null;
    if (mr && typeof mr === "object") {
      if (isNum(mr.rrfK)) out.rrfK = mr.rrfK;
      if (mr.bm25 && typeof mr.bm25 === "object") {
        if (isNum(mr.bm25.k1)) out.bm25.k1 = mr.bm25.k1;
        if (isNum(mr.bm25.b)) out.bm25.b = mr.bm25.b;
      }
      if (mr.fieldWeights && typeof mr.fieldWeights === "object") {
        var fw = mr.fieldWeights;
        if (isNum(fw.title)) out.fieldWeights.title = fw.title;
        if (isNum(fw.description)) out.fieldWeights.description = fw.description;
        if (isNum(fw.headings)) out.fieldWeights.headings = fw.headings;
        if (isNum(fw.body)) out.fieldWeights.body = fw.body;
      }
      if (isNum(mr.graphHopDecay)) out.graphHopDecay = mr.graphHopDecay;
      if (isNum(mr.graphSeeds)) out.graphSeeds = mr.graphSeeds;
      if (isNum(mr.bodyTermCap)) out.bodyTermCap = mr.bodyTermCap;
      if (isNum(mr.minScore)) out.minScore = mr.minScore;
      if (isNum(mr.minContentTerms)) out.minContentTerms = mr.minContentTerms;
      if (isNum(mr.minStrongTermLength)) out.minStrongTermLength = mr.minStrongTermLength;
      if (Array.isArray(mr.stopwords)) out.stopwords = mr.stopwords;
      if (mr.typeWeight && typeof mr.typeWeight === "object") out.typeWeight = mr.typeWeight;
      if (mr.recencyHalfLifeDays && typeof mr.recencyHalfLifeDays === "object") {
        out.recencyHalfLifeDays = mr.recencyHalfLifeDays;
      }
      if (Array.isArray(mr.noDecayTypes)) out.noDecayTypes = mr.noDecayTypes;
      if (isNum(mr.recencyMaxBoost)) out.recencyMaxBoost = mr.recencyMaxBoost;
      if (typeof mr.enableFuzzy === "boolean") out.enableFuzzy = mr.enableFuzzy;
      if (typeof mr.enableDateIntent === "boolean") out.enableDateIntent = mr.enableDateIntent;
      if (isNum(mr.dateMatchBoost)) out.dateMatchBoost = mr.dateMatchBoost;
      if (typeof mr.enableConflictScan === "boolean") out.enableConflictScan = mr.enableConflictScan;
      if (isNum(mr.conflictScanLimit)) out.conflictScanLimit = mr.conflictScanLimit;
    }

    return out;
  }

  /**
   * 载入库。**并发安全**：
   *
   * ⚠ 2026-12-14 审计 P1-2（真实竞态）：原实现一进来就 `store.loaded = true`，
   * 而真正的读取在后面的 `await` 里。TTL 过期后两个并发调用（例如两个 agent
   * 同时触发 `agent/inbox/claimed` → `recomputeRecall`）中，第二个会在入口
   * 命中「已加载」并**立刻返回半成品 store**（docs=[]、fileSet 空）——
   * `runRetrieval` 于是返回 `{hits:[]}`，该步静默不注入，
   * 与「库里真的没有」完全不可区分。这正是本项目最怕的那类失败。
   *
   * 修法：把进行中的加载存成共享 promise，并发方 await 它；
   * `loaded/at` 留到**构建完成之后**才置位。
   */
  async function loadStore(force) {
    var now = Date.now();
    if (!force && store.loaded && now - store.at < storeCacheTtlMs) return store;
    // 已有进行中的加载：复用同一个 promise（不要重复读盘，也不要返回半成品）
    if (store.loading) {
      try {
        await store.loading;
      } catch {
        /* 由发起方处理错误；这里只等它结束 */
      }
      return store;
    }
    store.loading = doLoadStore();
    try {
      await store.loading;
    } finally {
      store.loading = null;
    }
    return store;
  }

  async function doLoadStore() {
    var now = Date.now();

    var dir = memoryDir();
    // healthNote 与 residentText 一样要跨 resetStore 存活（见 refreshHealthNote 注释）
    var prevResident = store.residentText;
    var prevHealthNote = store.healthNote;

    resetStore();
    store.dir = dir;
    store.at = now;

    if (!dir) {
      store.missing = true;
      store.residentText = buildResidentText(store);
      store.healthNote = prevHealthNote;
      store.loaded = true;
      return store;
    }

    var indexText = await readTextOrNull(joinPath(dir, INDEX_FILE));
    var triggersText = await readTextOrNull(joinPath(dir, TRIGGERS_FILE));
    var manifestText = await readTextOrNull(joinPath(dir, MANIFEST_FILE));
    var aliasesText = await readTextOrNull(joinPath(dir, ALIASES_FILE));
    var files = await listMarkdownFiles(dir);

    if (indexText == null && !files.length) {
      store.missing = true;
      store.residentText = buildResidentText(store);
      store.healthNote = prevHealthNote;
      store.loaded = true;
      return store;
    }

    var manifest = null;
    if (manifestText) {
      try {
        manifest = JSON.parse(manifestText);
      } catch (e) {
        manifest = null;
      }
    }
    store.manifest = manifest;
    store.manualAliases = null;
    if (aliasesText) {
      try {
        var parsedAliases = JSON.parse(aliasesText);
        if (parsedAliases && typeof parsedAliases === "object" && !Array.isArray(parsedAliases)) {
          store.manualAliases = parsedAliases;
        }
      } catch (e) {
        store.manualAliases = null;
      }
    }
    store.indexText = indexText || "";
    store.triggersText = triggersText || "";
    store.indexRows = parseIndex(store.indexText);
    store.triggers = parseTriggers(store.triggersText);
    if (!enableTriggerMatch) store.triggers = [];

    var entryByFile = new Map();
    if (manifest && Array.isArray(manifest.entries)) {
      for (var i = 0; i < manifest.entries.length; i++) {
        var e = manifest.entries[i] || {};
        var ef = strOf(e.file) || (strOf(e.name) ? e.name + ".md" : "");
        if (ef) entryByFile.set(ef, e);
      }
    }

    var loaded = await Promise.all(
      files.map(async function (file) {
        var raw = await readTextOrNull(joinPath(dir, file));
        if (raw == null) return null;
        var fm = splitFrontmatter(raw);
        var meta = parseFrontmatterMeta(fm.head);
        var headings = extractHeadings(fm.body)
          .map(function (h) {
            return h.slice(h.indexOf("|") + 1);
          })
          .join("\n");
        return { file: file, body: fm.body, headings: headings, fmMeta: meta, size: raw.length };
      })
    );

    var docs = [];
    var metaByFile = new Map();
    for (var j = 0; j < loaded.length; j++) {
      var item = loaded[j];
      if (!item) continue;
      docs.push({ id: item.file, body: item.body, headings: item.headings });
      var me = entryByFile.get(item.file) || {};
      var fmMeta = item.fmMeta || {};
      var type = strOf(me.type) || strOf(fmMeta.type) || "project";
      if (ALLOWED_TYPES.indexOf(type) === -1) type = "project";
      metaByFile.set(item.file, {
        file: item.file,
        name: strOf(me.name) || strOf(fmMeta.name) || item.file.replace(/\.md$/, ""),
        type: type,
        kind: strOf(me.kind) || strOf(fmMeta.kind) || KIND_BY_TYPE[type] || "semantic",
        tier: strOf(me.tier) || strOf(fmMeta.tier) || TIER_BY_TYPE[type] || "on-demand",
        lastVerified: strOf(me.lastVerified) || strOf(fmMeta.lastVerified) || "",
        reviewAfter: strOf(me.reviewAfter) || strOf(fmMeta.reviewAfter) || "",
        description: strOf(me.description) || strOf(fmMeta.description) || "",
        digestQuality: strOf(me.digestQuality) || strOf(fmMeta.digestQuality) || "",
        digestSourceHash: strOf(me.digestSourceHash) || strOf(fmMeta.digestSourceHash) || "",
        aliases: Array.isArray(fmMeta.aliases) ? fmMeta.aliases.slice() : [],
        supersedes: Array.isArray(fmMeta.supersedes) ? fmMeta.supersedes.slice() : [],
        size: item.size,
      });
      store.fileSet.add(item.file);
    }
    docs.sort(function (a, b) {
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    store.docs = docs;
    store.metaByFile = metaByFile;
    store.retrieval = buildRetrievalConfig();
    store.residentText = buildResidentText(store);
    // resident 为空且之前也空 ⇒ 保持空（不要凭空造一行）；只在内容真的变了时才重算
    if (!store.residentText) store.residentText = prevResident && store.missing ? prevResident : "";
    // ⚠ 2026-12-14 审计 P1-6：`resetStore()` 会把 `healthNote` 清空，而只有
    // `refreshHealthNote()` 会重算它 —— 那个函数只在 `agent/created` 与 `apply()` 末尾调用。
    // 于是会话内**任何一次 TTL 过期的重载**都会把体检播报永久抹掉（且无任何痕迹）。
    // 修法：与 residentText 一样跨重载保活；内容由 refreshHealthNote 负责刷新。
    store.healthNote = prevHealthNote;
    // 完成之后才置「已加载」——半成品绝不能被并发方当成可用状态
    store.loaded = true;
    return store;
  }

  /** L0 常驻块：库路径 + 纪律 + tier:resident 条目一行摘要（受 residentBudgetTokens 硬约束）。 */
  function buildResidentText(st) {
    var dir = st.dir || memoryDir();
    var lines = [];
    lines.push("## 长期记忆库（用户级统一库，跨会话）");
    lines.push("");
    if (st.missing) {
      lines.push("记忆库尚未初始化：`" + String(dir || "~/.dsh/memory") + "` 不存在或为空。");
      lines.push("跑 `node memory-hub-sync.mjs --apply` 生成统一库后再用；在此之前本插件不注入任何记忆。");
      return lines.join("\n");
    }
    lines.push(
      "记忆库：`" + String(dir) + "`（" + st.docs.length + " 篇正文 + `MEMORY.md` 索引 + `.triggers.md` 触发表）。"
    );
    lines.push("本库是**派生库**：真相源是 Qoder / ZCode / WorkBuddy / 豆包，由 `memory-hub-sync.mjs` 重建。");
    lines.push("");
    lines.push("**纪律**");
    lines.push("- 索引只做路由，**结论以正文为准**。");
    lines.push("- 正文里的日期 / commit 是「当时为真」；会变的数字（测试基线、任务数、判决、门禁线）要按记忆里写的命令现场核对后再引用。");
    lines.push("- 不要手工编辑本库正文：改上游再跑同步。**不要为整齐而删记忆。**");
    lines.push("");
    lines.push("**取用**：`memory_search`（只列命中，不取正文）→ `memory_recall`（按 file/query 取正文）；写入 `memory_write`；体检 `memory_health`；查某代码/关键词的时间线用 `memory_analytics`；看某段时间发生了什么用 `memory_digest`；把一段时间整理成周记用 `memory_consolidate`。");
    lines.push("");

    var used = estimateTokens(lines.join("\n"));
    var reserve = 40; // 留给「还有 N 篇未列出」的告示
    var residents = st.docs
      .map(function (d) {
        return st.metaByFile.get(d.id) || null;
      })
      .filter(function (m) {
        return m && m.tier === "resident";
      });
    residents.sort(function (a, b) {
      var wa = (DEFAULT_RETRIEVAL.typeWeight[a.type] == null ? 1 : DEFAULT_RETRIEVAL.typeWeight[a.type]) || 1;
      var wb = (DEFAULT_RETRIEVAL.typeWeight[b.type] == null ? 1 : DEFAULT_RETRIEVAL.typeWeight[b.type]) || 1;
      if (wb !== wa) return wb - wa;
      return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
    });

    var rowByFile = new Map(
      st.indexRows.map(function (r) {
        return [r.file, r];
      })
    );

    var shown = 0;
    var omitted = 0;
    if (residents.length && residentMaxLines > 0) {
      lines.push("**常驻条目（resident，一行摘要）**");
      used = estimateTokens(lines.join("\n"));
      for (var i = 0; i < residents.length; i++) {
        if (shown >= residentMaxLines) {
          omitted = residents.length - shown;
          break;
        }
        var m = residents[i];
        var row = rowByFile.get(m.file);
        var title = truncate(row ? row.title : m.name || m.file, 28);
        var summary = truncate(row ? row.summary : m.description || "", 34);
        var line = "- " + title + "（`" + m.file + "`）" + (summary ? " — " + summary : "");
        var t = estimateTokens(line);
        if (used + t > residentBudget - reserve) {
          omitted = residents.length - shown;
          break;
        }
        lines.push(line);
        used += t;
        shown++;
      }
      if (omitted > 0) {
        lines.push("（还有 " + omitted + " 篇 resident 未列出，用 `memory_search` 按需查。）");
      }
      lines.push("");
    }

    var text = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
    // 硬兜底：任何情况下都不超过预算（宁可丢尾部告示，也不让 L0 撑爆）
    if (estimateTokens(text) > residentBudget) {
      text = truncateByBudget(text, residentBudget).text;
    }
    return text;
  }

  // ------------------------------------------------------------ 2.4 检索

  /**
   * 旧 router 的触发匹配（原样复刻 D:\dsh-plugins\dsh-memory-router\lib\index.js 的
   * `keywords` / `scoreTrigger`）。**唯一用途**：给 Lane A 兜一个「旧命中地板」。
   *
   * 为什么需要它：SPEC §7.4 要求「`memory_search` 对同一问题返回的结果集 ⊇ 旧
   * `dsh-memory-router` 的触发匹配结果」。旧实现没有任何证据闸门，只要 2 字切片
   * （「路径」「任务」「邮件」）出现在触发行里就算命中；而本插件的证据闸门会（正确地）
   * 拒掉这类「只共享一个 2 字切片」的匹配。
   *
   * 两者直接冲突时，采取的办法是：**旧命中作为 Lane A 的地板，不经闸门；B/C/D 的新增
   * 召回仍然受闸门保护**。代价是命中列表尾部会多出模板噪声（实测：一条查询多 0–4 篇，
   * 且从不影响 top-1），换来的是 §7.4 可验收 + 旧行为不回退。
   */
  function legacyTriggerHits(query) {
    if (!enableTriggerMatch || !store.triggers.length) return [];
    var keys = legacyKeywords(query);
    if (!keys.length) return [];
    var out = [];
    for (var i = 0; i < store.triggers.length; i++) {
      var row = store.triggers[i];
      var s = legacyScoreTrigger(keys, row.trigger);
      if (s > 0) out.push({ file: row.file, score: s });
    }
    out.sort(function (a, b) {
      return b.score - a.score || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
    });
    return out;
  }

  function legacyKeywords(text) {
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

  function legacyScoreTrigger(keys, trigger) {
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

  /**
   * v3.5：旧路由地板的「弱证据」检查。
   *
   * 为什么需要：旧 router 的 keywords 是未过滤的 2–4 字切片，「什么」「怎么」这类停用词
   * 也会被当成关键词。触发行里只要出现「什么」，一条毫不相关的查询就能拿到一个地板命中。
   * 2026-12-10 基准实测：「附近有什么好吃的火锅店」因此命中 1 篇讲「AI 赚钱」的记忆，
   * 而「帮我写一首关于秋天的诗」命中 4 篇 —— 全部来自这个地板，没有一篇真的相关。
   *
   * 口径：地板命中仍保留（SPEC §7.4 的超集要求），但**至少要有一个内容词真的出现在
   * 触发行里**。只靠停用词重叠的旧命中不是召回，是噪声，直接丢弃。
   */
  function legacyHasContentTerm(file, query, st) {
    var row = null;
    for (var i = 0; i < st.triggers.length; i++) {
      if (st.triggers[i].file === file) {
        row = st.triggers[i];
        break;
      }
    }
    var hay = String((row && row.trigger) || "").toLowerCase();
    if (!hay) return false;
    var terms = contentTerms(query, st.retrieval || DEFAULT_RETRIEVAL);
    // 只要求「触发行里真的出现过一个内容词」。不能用主闸门的完整口径：
    // SPEC §7.4 要求旧 router 的命中集合 ⊆ 新集合，旧命中本来就只靠触发行匹配。
    // v3.7 曾尝试要求「完整关键词」，但「技能目录在哪」会被旧 router 拆成
    // 「技能」「目录」两个词命中，收紧即违反超集契约，已回退。
    for (var j = 0; j < terms.length; j++) {
      if (terms[j].length >= 2 && hay.indexOf(terms[j]) !== -1) return true;
    }
    return false;
  }

  async function runRetrieval(query) {
    var st = await loadStore(false);
    var empty = { hits: [], laneCounts: { A: 0, B: 0, C: 0, D: 0, E: 0 }, missing: st.missing };
    if (st.missing || !st.docs.length) return empty;
    var q = String(query || "").trim();
    if (!q) return empty;
    try {
      // 检索索引**按 store 缓存**：store 只在库文件变化后重载（默认 15 s TTL），
      // 若每次 context() 都让 retrieve() 重建 BM25，1.7 MB 语料每步要 ~290 ms，
      // 而且这是**同步**开销，会卡住整个 assembly。prepared 形态只构建一次，
      // 查询期 ~5 ms（2026-12-10 实测：108 篇 / 1.69 MB）。
      if (!st.retriever) {
        st.retriever = prepareRetrieval({
          docs: st.docs,
          triggers: st.triggers,
          indexRows: st.indexRows,
          metaByFile: st.metaByFile,
          manualAliases: st.manualAliases,
          retrieval: st.retrieval,
        });
      }
      var res = st.retriever.search(q, Date.now());
      res.missing = false;
      // ---- SPEC §7.4：旧 router 的命中作为地板补回（见 legacyTriggerHits 注释）
      var legacy = legacyTriggerHits(q);
      if (legacy.length) {
        var present = new Set();
        for (var i = 0; i < res.hits.length; i++) present.add(res.hits[i].file);
        var extra = [];
        var minScore = isNum(st.retrieval.minScore) ? st.retrieval.minScore : 0;
        for (var j = 0; j < legacy.length; j++) {
          var lf = legacy[j].file;
          if (present.has(lf)) continue;
          if (!st.fileSet.has(lf)) continue;
          // v3.5：旧路由地板也要有弱证据 —— 至少一个内容词真的出现在触发行里。
          if (!legacyHasContentTerm(lf, q, st)) continue;
          var meta = st.metaByFile.get(lf) || {};
          var row = null;
          for (var r = 0; r < st.indexRows.length; r++) {
            if (st.indexRows[r].file === lf) {
              row = st.indexRows[r];
              break;
            }
          }
          extra.push({
            file: lf,
            // 地板分压在 minScore 附近，保证它们排在所有闸门通过的命中之后
            score: Number((minScore * 0.99).toFixed(4)),
            rrf: 0,
            weight: 1,
            lanes: ["A"],
            legacy: true,
            type: meta.type || null,
            kind: meta.kind || null,
            tier: meta.tier || null,
            needsReview: false,
            title: (row && row.title) || meta.name || lf,
            summary: (row && row.summary) || meta.description || "",
            headings: "",
          });
        }
        if (extra.length) {
          res.hits = res.hits.concat(extra);
          res.legacyCount = extra.length;
        }
      }
      return res;
    } catch (e) {
      // 检索失败不能让会话崩掉，但必须留下可诊断的痕迹 —— 否则表现是「静默不注入」，
      // 与「库里真的没有」无法区分（这两者的处置方式完全不同）。
      warnLog("检索失败（本次按无命中处理）", e);
      return empty;
    }
  }

  // ------------------------------------------------------------ 2.5 命中埋点（.memory-usage.json）

  var usageQueue = Promise.resolve();
  /** 最近一次埋点失败的诊断（memory_stats 会显示它，便于线上排障）。 */
  var usageLastError = null;
  var usageLastOkAt = null;

  function usagePath() {
    var dir = memoryDir();
    return dir ? joinPath(dir, USAGE_FILE) : null;
  }

  async function readUsage() {
    var p = usagePath();
    if (!p) return null;
    var raw = await readTextOrNull(p);
    if (!raw) return null;
    try {
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== "object") return null;
      if (!obj.files || typeof obj.files !== "object") obj.files = {};
      return obj;
    } catch (e) {
      return null;
    }
  }

  function recordUsage(files, lanesByFile, query) {
    if (!enableUsageTracking || !files || !files.length) return Promise.resolve(null);
    // 串行化：read-modify-write 在插件内不能并发，否则后写覆盖前写。
    usageQueue = usageQueue
      .then(function () {
        return doRecordUsage(files, lanesByFile, query);
      })
      .catch(function (e) {
        usageLastError = String((e && e.stack) || (e && e.message) || e);
        return null;
      });
    return usageQueue;
  }

  async function doRecordUsage(files, lanesByFile, query) {
    var p = usagePath();
    if (!p) {
      usageLastError = "usagePath() 返回 null（memoryDir 解析失败）";
      return null;
    }
    try {
      var usage = (await readUsage()) || { files: {}, since: nowIso() };
      var at = nowIso();
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        var rec = usage.files[f] && typeof usage.files[f] === "object" ? usage.files[f] : { count: 0, lastAt: null };
        rec.count = (rec.count || 0) + 1;
        rec.lastAt = at;
        var lanes = lanesByFile ? lanesByFile[f] : null;
        if (lanes && lanes.length) rec.lastLanes = lanes.slice(0, 4);
        if (query) rec.lastQuery = truncate(query, 80);
        usage.files[f] = rec;
      }
      usage.updatedAt = at;
      if (!usage.since) usage.since = at;
      // fs.writeText 在本地 provider 上是「临时文件 + 原子替换」，所以这里不会再写坏半个 JSON。
      await writeTextFile(p, JSON.stringify(usage, null, 2) + "\n", { cas: false });
      usageLastOkAt = at;
      usageLastError = null;
      return usage;
    } catch (e) {
      // 埋点失败绝不能影响注入，但**必须留下可诊断的痕迹** —— 之前这里完全静默，
      // 结果线上「工具能查、库没记录」这种失效无从定位（2026-10-17 实测踩到）。
      usageLastError = String((e && e.stack) || (e && e.message) || e);
      try {
        if (ctx.logger && typeof ctx.logger.warn === "function") {
          ctx.logger.warn("dsh-memory-hub: 命中埋点写入失败（不影响注入）: " + usageLastError);
        }
      } catch (e2) {
        /* 日志失败也吞掉 */
      }
      return null;
    }
  }

  /**
   * 事实索引缓存（2026-12-14 审计 P2-14）。
   *
   * `buildFactIndex` 实测 25.5 ms（82 篇 / 643 KB），只依赖 (docs, metaByFile)——
   * 两者都随 store 生命周期变化，所以挂在 store 上、由 `resetStore` 置空。
   * 调用点：memory_write 的冲突扫描、memory_analytics、memory_digest。
   */
  function factIndexCached(st) {
    if (!st.factIndex) st.factIndex = buildFactIndex(st.docs, st.metaByFile);
    return st.factIndex;
  }

  /** 实体图缓存（同上，实测 16.2 ms/次；memory_auto_consolidate 用）。 */
  function entityIndexCached(st) {
    if (!st.entityIndex) {
      st.entityIndex = buildEntityIndex(
        st.docs.map(function (d) {
          return { id: d.id, body: d.body || "" };
        }),
      );
    }
    return st.entityIndex;
  }

  // ------------------------------------------------------------ 2.6 体检播报

  async function refreshHealthNote() {
    store.healthNote = "";
    if (!enableHealthNote) return;
    var dir = memoryDir();
    if (!dir) return;
    var raw = await readTextOrNull(joinPath(dir, HEALTH_FILE));
    if (!raw) return;
    var o = null;
    try {
      o = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!o || typeof o !== "object") return;
    var at = strOf(o.generatedAt) || strOf(o.at) || "未知时间";
    var score = isNum(o.score) ? o.score : null;
    var errList = Array.isArray(o.errors) ? o.errors : [];
    var errors = errList.length;
    var totalProblems = isNum(o.totalProblems) ? o.totalProblems : 0;
    var problems = Math.max(errors, totalProblems);
    // ⚠ 2026-12-14 审计 P1-3：「上游库不在本机」被报成了「库坏了」。
    //
    // 本机 `.memory-health.json` 是 `score:100, errors:64`，而 64 条**全部**是
    // `code: "no-upstream-source"`（qoder/zcode/workbuddy 库已不存在，正文是唯一副本）。
    // 原实现只看条数，于是每个会话顶部都在说「64 个问题，修完跑 --apply」——
    // 而 `--apply` 永远不会清掉它们（没有上游可重建），用户要么被长期误导，
    // 要么按提示去 `--prune`，那是**删记忆**（纪律明令禁止）。
    //
    // 判据：与同步工具同一套「环境限制类」编码（ENV_ONLY_CODES），
    // 全部错误都属于环境限制时不播报"问题"，只按需说明一次口径。
    var ENV_ONLY_CODES = { "no-upstream-source": 1, "push-pending": 1, orphan: 1 };
    var envOnlyCount = 0;
    for (var ei = 0; ei < errList.length; ei++) {
      var code = errList[ei] && errList[ei].code;
      if (code && ENV_ONLY_CODES[code]) envOnlyCount++;
    }
    var allEnvOnly = errors > 0 && envOnlyCount === errors;
    var realProblems = Math.max(totalProblems, errors - envOnlyCount);
    // 阈值：有**本机可修**的错误，或健康分跌破阈值才播报。
    // 为什么不是「有任何 warning 就播报」：超大文件 / 重复边 / 孤儿是结构性提示，
    // 每次同步都会出现，逐会话播报只会变成噪声（狼来了）。
    if (realProblems <= 0 && !(score !== null && score < healthNoteMinScore)) return;
    if (allEnvOnly && realProblems <= 0) return;
    var detail = allEnvOnly
      ? "全部为**上游库不在本机**（正文是唯一副本，不要 --prune）"
      : realProblems + " 个问题";
    store.healthNote =
      "⚠ 记忆库体检（" +
      at +
      "）" +
      (score !== null ? "：健康分 " + score + "/100，" : "：") +
      detail +
      (allEnvOnly
        ? "。跑 `memory_health` 看详情。"
        : "。跑 `memory_health` 看详情；修完跑 `memory-hub-sync.mjs --apply` 刷新报告。");
  }

  // ------------------------------------------------------------ 2.7 每会话的命中缓存

  var recallByAgent = new Map();
  var latestRequest = new Map();
  var lastActiveKey = null;

  function agentKey(payload) {
    var agent = payload && payload.agent;
    return agent && agent.id ? String(agent.id) : "_global";
  }

  /** 把命中渲染成 L1 文本：只给索引行，不含正文；超预算显式说「已省略 N 篇」。 */
  function renderL1(hits, laneCounts, query) {
    var rows = [];
    var used = 0;
    var budget = perTurnBudget;
    var head = "## 记忆命中（按当前请求检索，索引行）";
    used += estimateTokens(head) + 4;

    var omitted = 0;
    for (var i = 0; i < hits.length; i++) {
      if (rows.length >= maxHits) {
        omitted = hits.length - rows.length;
        break;
      }
      var h = hits[i];
      var laneTag = h.lanes && h.lanes.length ? " [" + h.lanes.join("+") + "]" : "";
      var review = h.needsReview ? " ⚠待复核" : "";
      var line =
        "- [" + truncate(h.title || h.file, 40) + "](" + h.file + ") — " + truncate(h.summary || "", 60) + laneTag + review;
      var t = estimateTokens(line);
      if (used + t > budget - 30) {
        omitted = hits.length - rows.length;
        break;
      }
      rows.push(line);
      used += t;
    }
    if (!rows.length) return "";

    var tail = [
      "",
      omitted > 0
        ? "（检索命中 " + hits.length + " 篇，本步注入 " + rows.length + " 篇；**已省略 " + omitted + " 篇**，用 `memory_search` 查全量。）"
        : "（检索命中 " + hits.length + " 篇，本步全部注入；命中 ≠ 权威，结论以正文为准。）",
      "取正文：`memory_recall(file=\"<上面某个 .md>\")`。",
    ];
    return [head].concat(rows).concat(tail).join("\n");
  }

  async function recomputeRecall(key, requestText) {
    try {
      var res = await runRetrieval(requestText);
      if (!res.hits || !res.hits.length) {
        recallByAgent.set(key, "");
        return;
      }
      var text = renderL1(res.hits, res.laneCounts, requestText);
      recallByAgent.set(key, text);
      if (enableUsageTracking) {
        var files = [];
        var lanesByFile = {};
        for (var i = 0; i < res.hits.length; i++) {
          files.push(res.hits[i].file);
          lanesByFile[res.hits[i].file] = res.hits[i].lanes || [];
        }
        void recordUsage(files, lanesByFile, requestText);
      }
    } catch (e) {
      warnLog("L1 命中计算失败（本步不注入）", e);
      recallByAgent.set(key, "");
    }
  }

  // ------------------------------------------------------------ 2.8 事件

  /**
   * 一条 inbox 消息是不是「有任务意图的内容」（值得为它检索记忆）。
   *
   * 关键发现（在一个真实部署上测得）：`agent/inbox/claimed` 的 payload.message 是
   * DSH 的 `UserMessage`，它带一个结构化字段 `source.kind`。插件此前完全不看它 ——
   * 于是把「subagent 完成通知」「goal 完成通知」「定时提醒」都当成"用户请求"送进检索。
   *
   * kind → 文本 的对应（DSH `MessageSourceMap` 的口径）：
   *   user               「…用户本人说的话…」                                 ← 用户本人
   *   schedule           「[SCHEDULE REMINDER] … reminder_prompt_json: 你是…执行体，现在执行
   *                       「…任务…」这一趟…」                                  ← **用户自写的 prompt**
   *   agent-message      「Agent lead sent a message: 你是只读审计员，目标文件…」  ← **父 agent 派的任务**
   *   team-message       （TeamMessageSource，团队成员发的消息）
   *   subagent-settled   「Background subagent xxx finished and will do no further work…」
   *   tool-jobs          「background job pwsh-xxx (pwsh: …) finished [status: completed…]」
   *   goal / tool-goal   「<goal_round> Objective: …」 / 「<goal_complete> … The goal is marked complete」
   *   user-approval      「The user changed the approval policy from … to …」
   *   agent-instructions 「<system-reminder> The following workspace instructions …」
   *   runtime-context / skill-catalog / time-context / ptc-mode / skill-invocation …（上下文注入）
   *
   * 判据：**先分"有没有任务内容"再分"谁写的"** ——
   *   · 有任务内容 ⇒ 放行：`user` / `schedule` / `agent-message` / `team-message`
   *   · 纯状态通知 / 上下文注入 ⇒ 不放行（见上面的非任务 kind）
   *   · 未知 kind（DSH 以后新增的）⇒ **放行**（保守：宁可多算一次，也不要把
   *     新形式的任务消息漏掉 —— 漏掉就等于那次请求的 L1 注入为空）
   *
   * 为什么必须有（在真实 usage 埋点里观察到）：
   *   · 大量「某篇记忆被命中」记录的 lastQuery 其实是系统消息（`<goal_complete>` /
   *     `Background subagent …` / `[SCHEDULE REMINDER]` 这类）
   *   · 后果不止"白算一次检索"：
   *     - L1 注入被**覆盖**：一个 step 里 subagent 完成通知被 claim →
   *       用通知文本重算 L1 → 用户消息算出的那批命中没了（实测 turn 内
   *       `target=next-step inserted=[subagent-settled]` 就发生在 step 中间）
   *     - `memory_stats` 的「哪篇被命中过」被污染：goal 文本里带项目全量关键词，
   *       会把一堆无关记忆标成"常用"
   *
   * 兜底：`payload.message.source` 缺失（老版本 DSH / 构造消息）⇒ **放行**
   * （不能因为字段缺失就把所有记忆注入关掉：那会让 L1 永远为空）。
   */
  var MEMORY_RECALL_SOURCE_KINDS = {
    // 有任务内容 ⇒ 检索
    user: 1, // 用户本人
    schedule: 1, // 用户自己写的定时 prompt（reminder_prompt_json）
    "agent-message": 1, // 父 agent 下发的任务
    "team-message": 1, // 团队成员发的消息
    // 纯状态通知 / 上下文注入 ⇒ 不检索
    "subagent-settled": 0,
    "tool-jobs": 0,
    goal: 0,
    "tool-goal": 0,
    "user-approval": 0,
    "agent-instructions": 0,
    "runtime-context": 0,
    "skill-catalog": 0,
    "skill-invocation": 0,
    "time-context": 0,
    "ptc-mode": 0,
  };

  function isUserAuthoredMessage(message) {
    if (!message || typeof message !== "object") return true;
    var source = message.source;
    if (!source || typeof source !== "object") return true; // 无结构化来源 ⇒ 保守放行
    var kind = source.kind;
    if (typeof kind !== "string" || !kind) return true;
    // 未知 kind ⇒ 放行（见注释：宁可多算一次，不要漏掉新形式的任务消息）
    if (!(kind in MEMORY_RECALL_SOURCE_KINDS)) return true;
    return MEMORY_RECALL_SOURCE_KINDS[kind] === 1;
  }

  ctx.effect(function () {
    var off = ctx.on("agent/inbox/claimed", function (payload) {
      var message = payload && payload.message;
      var text = textOf(message);
      if (!text) return;
      var key = agentKey(payload);
      // ⚠ 2026-12-15：系统注入消息**不触发检索**，也**不清空**该 agent 已有的 L1
      // （用户那条消息算出来的命中还在，后面 step 继续用）。
      // 只有用户消息才 precompute 新的 L1 并记 usage。
      if (!isUserAuthoredMessage(message)) return;
      latestRequest.set(key, text);
      lastActiveKey = key;
      void recomputeRecall(key, text);
    });
    return function () {
      if (typeof off === "function") off();
      recallByAgent.clear();
      latestRequest.clear();
      lastActiveKey = null;
    };
  });

  ctx.effect(function () {
    var offCreated = ctx.on("agent/created", function (payload) {
      var key = agentKey(payload);
      if (!recallByAgent.has(key)) recallByAgent.set(key, "");
      void refreshHealthNote();
    });
    var offDisposed = ctx.on("agent/disposed", function (payload) {
      var key = agentKey(payload);
      recallByAgent.delete(key);
      latestRequest.delete(key);
    });
    return function () {
      if (typeof offCreated === "function") offCreated();
      if (typeof offDisposed === "function") offDisposed();
      recallByAgent.clear();
      latestRequest.clear();
    };
  });

  // ------------------------------------------------------------ 2.9 L0 常驻 section

  ctx.effect(function () {
    var dispose = ctx.systemPrompt.section({
      name: "memory-hub",
      order: SECTION_ORDER,
      text: function () {
        return store.residentText || "";
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.10 L1 每步 context
  //
  // `context().text` 是**同步**求值的，所以命中在 agent/inbox/claimed 时算好放进
  // recallByAgent，provider 只读。assembleContext 只带不透明的 scope，不带 session id，
  // 所以用「最近一次被 claim 的 agent key」定位；一个 assembly 只有一个请求在飞。
  ctx.effect(function () {
    var dispose = ctx.systemPrompt.context({
      name: "memory-hub-hits",
      order: CONTEXT_ORDER,
      text: function () {
        var parts = [];
        if (store.healthNote) parts.push(store.healthNote);
        var key = lastActiveKey;
        var recalled = key ? recallByAgent.get(key) : "";
        // ⚠ 2026-12-14 审计 P1-4：删掉"退化为注入任意非空命中"的兜底。
        //
        // 原代码在 key 对不上时遍历 `recallByAgent` 取**任意一个** agent 的命中：
        //   recallByAgent.forEach(function (v) { if (!recalled && v) recalled = v; });
        // 多 agent / 子代理并发时，A 的 system prompt 会被注入 B 的检索结果 ——
        // 而注入内容带结论口径与 ⚠待复核 标记，会被当成"自己的上下文"使用。
        // 宁可不注入也不要注入错的：命中只是路由线索，模型可用 memory_search 主动查。
        if (recalled) parts.push(recalled);
        return parts.length ? parts.join("\n\n") : "";
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.11 工具：公共输出形状

  function textOutput() {
    return {
      schema: { type: "string" },
      render: function (_args, value) {
        return [{ type: "text", text: String(value) }];
      },
    };
  }

  function missingLibraryMessage() {
    var dir = memoryDir();
    return (
      "记忆库尚未初始化：`" +
      String(dir || "~/.dsh/memory") +
      "` 不存在或为空。\n\n" +
      "跑 `node memory-hub-sync.mjs --apply` 生成统一库（它会把本机 Qoder / ZCode / WorkBuddy / 豆包 的记忆合并成 DSH 原生格式）。\n" +
      "在此之前本插件不注入、也不检索任何记忆。"
    );
  }

  async function readBody(file) {
    var dir = memoryDir();
    if (!dir) return null;
    var raw = await readTextOrNull(joinPath(dir, file));
    if (raw == null) return null;
    var fm = splitFrontmatter(raw);
    var meta = parseFrontmatterMeta(fm.head);
    return { raw: raw, head: fm.head, body: fm.body, meta: meta };
  }

  function laneSummary(laneCounts) {
    if (!laneCounts) return "";
    // ⚠ 2026-12-15 修复（v6.0 的遗漏）：只显示了 A–F，而实际有 12 条通道
    // （S 强实体 / T 最新标签 / U 穷举 / D2 实体图 PPR / H 语义近似 / G 整句）。
    // 后果不是"少一行字"，而是**诊断盲区**：模型看不到自己这一次是靠
    // 「最新记录规则」还是「穷举通道」选中的，会误以为是词频碰巧命中；
    // 排障时也看不出新通道到底有没有在工作。
    // 口径：固定的 A–D 四项始终显示（保持旧输出稳定），其余**有命中才显示**。
    var s =
      "A触发表 " + laneCounts.A + " / B索引 " + laneCounts.B + " / C正文 " + laneCounts.C + " / D图邻接 " + laneCounts.D;
    var extras = [
      ["E", "文件名"],
      ["S", "强实体"],
      ["U", "穷举"],
      ["T", "最新标签"],
      ["D2", "实体图PPR"],
      ["H", "语义近似"],
      ["G", "整句"],
      ["F", "模糊"],
    ];
    for (var i = 0; i < extras.length; i++) {
      var n = laneCounts[extras[i][0]];
      if (n) s += " / " + extras[i][0] + extras[i][1] + " " + n;
    }
    return s;
  }

  // ------------------------------------------------------------ 2.12 工具：memory_search

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_search",
      description:
        "检索统一记忆库（~/.dsh/memory/），**只返回命中列表 + 摘要 + 命中来源，不返回正文**。" +
        "四路召回：A 触发表规则 / B 索引行 BM25F / C 正文 BM25 / D wiki-link 1 跳邻接，RRF 融合。" +
        "结果里 lanes 字段标明每篇是被哪几路命中（诊断用）。" +
        "要读正文请用 memory_recall。库里没有相关记忆时会明确说「没有」，不会硬凑。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "当前任务 / 问题描述，用自然语言即可。" },
          limit: { type: "number", description: "最多返回几条，默认 5，上限 100。" },
          includeDuplicates: {
            type: "boolean",
            description:
              "把近似副本（同内容的上游另一份）也作为独立命中列出，默认 false。" +
              "需要「关于 X 有哪些不同记录 / 所有版本」这类多跳问题时开启。",
          },
        },
        required: ["query"],
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) return missingLibraryMessage();
        var q = args && typeof args.query === "string" ? args.query.trim() : "";
        if (!q) return "缺少 query：给一段当前任务描述，我用四路召回检索记忆库。";
        var limit = clampInt(args && args.limit, 1, 100, 5);
        var res = await runRetrieval(q);
        var hits = (res.hits || []).slice();
        // 2026-12-14：includeDuplicates 时把折叠掉的副本展开成独立命中。
        // 默认折叠（v3 契约：近似副本只留一份、原件优先），这个开关只给
        // 「要看到所有记录」的多跳场景用。副本分数略降，排在原件之后。
        //
        // v4.3：**多跳意图自动展开**。查询里出现「有哪些 / 所有 / 不同 / 分别 /
        // 全部记录」这类要穷举的措辞时，用户要的当然是全部记录，不给副本反而是
        // 缺陷（实测 multi-hop Top-2 覆盖 35.6% → 40.0%）。
        // 显式 includeDuplicates: false 仍然尊重（不展开）。
        var wantsAll =
          args && args.includeDuplicates === true
            ? true
            : args && args.includeDuplicates === false
              ? false
              : /有哪些|所有|全部|分别|不同的记录|不同记录|各个|逐一|罗列/.test(q);
        if (wantsAll && hits.length) {
          var expanded = [];
          for (var hi = 0; hi < hits.length; hi++) {
            var hh = hits[hi];
            expanded.push(hh);
            var dups = hh.duplicates || [];
            for (var di = 0; di < dups.length; di++) {
              expanded.push({
                file: dups[di],
                score: Number(((hh.score || 0) * 0.85).toFixed(4)),
                lanes: hh.lanes || [],
                snippet: "",
                duplicateOf: hh.file,
              });
            }
          }
          expanded.sort(function (a, b) {
            return b.score - a.score || String(a.file).localeCompare(String(b.file));
          });
          hits = expanded;
        }
        if (!hits.length) {
          return (
            "库里没有与「" +
            truncate(q, 60) +
            "」相关的记忆（证据闸门：至少要命中 1 个 ≥4 字词或 2 个独立内容词，只共享一个 2 字切片不算相关）。\n\n" +
            "这是刻意选的：宁可让你知道「没有」，也不塞一堆看起来相关其实无关的记忆去污染推理。\n" +
            "如果确实该有，先确认它在 `" +
            String(st.dir) +
            "` 里且被 `.triggers.md` / `MEMORY.md` 收录。"
          );
        }
        var shown = hits.slice(0, limit);
        var out = [
          "## memory_search：命中 " + hits.length + " 篇（显示 " + shown.length + " 篇）",
          "",
          "召回规模：" + laneSummary(res.laneCounts),
          "",
        ];
        for (var i = 0; i < shown.length; i++) {
          var h = shown[i];
          var flags = [];
          if (h.type) flags.push("type=" + h.type);
          if (h.kind) flags.push("kind=" + h.kind);
          if (h.tier) flags.push("tier=" + h.tier);
          if (h.needsReview) flags.push('state="needs_review"');
          if (h.derived) flags.push("摘要（派生）");
          out.push("### " + (i + 1) + ". `" + h.file + "`");
          out.push("- 标题：" + (h.title || "（索引里没有标题）"));
          out.push("- 摘要：" + truncate(h.summary || "（索引里没有摘要）", 160));
          out.push(
            "- 分数：" +
              h.score +
              "（RRF " +
              h.rrf +
              " × 类型权重 " +
              h.weight +
              "）；命中来源：" +
              (h.lanes && h.lanes.length ? h.lanes.join(" + ") : "—")
          );
          if (h.derived) {
            out.push(
              "- ⚠ 这是周记摘要（派生记忆，已降权）。事实请回原始日志核对；来源：" +
                (h.sources && h.sources.length ? h.sources.map(function (x) { return "`" + x + ".md`"; }).join("、") : "（正文未写来源链接）")
            );
          }
          // v3：可解释性 —— 命中片段、所在小节、时效与副本提示
          if (h.snippet) {
            out.push("- 命中：" + h.snippet);
            if (h.section && h.section.title) {
              var secTitle = truncate(String(h.section.title).replace(/"/g, "”"), 60);
              out.push(
                "- 小节：## " +
                  secTitle +
                  "（第 " +
                  h.section.line +
                  ' 行；可 memory_recall(file="' +
                  h.file +
                  '", section="' +
                  secTitle +
                  ')" 直取）'
              );
            }
          }
          if (h.supersededBy) {
            out.push("- ⚠ 已被 `" + h.supersededBy + "` 取代（默认降权；引用前先看新篇）");
          }
          if (h.duplicates && h.duplicates.length) {
            out.push("- 近似副本（已折叠）：" + h.duplicates.map(function (f) { return "`" + f + "`"; }).join("、"));
          }
          if (h.legacy) {
            out.push("- 旧路由兜底：未经证据闸门，置信度低；引用前先用 `memory_recall` 核对正文。");
          }
          if (h.fuzzy && h.fuzzy.length) {
            out.push(
              "- 模糊匹配：" +
                h.fuzzy.map(function (p) { return "`" + p[0] + "` → `" + p[1] + "`"; }).join("、")
            );
          }
          if (h.conflicts && h.conflicts.length) {
            for (var ci = 0; ci < h.conflicts.length; ci++) {
              var cf = h.conflicts[ci];
              out.push(
                "- ⚠ 取值冲突：`" + cf.key + "` 本篇为 " + cf.value + "，" +
                  cf.others.map(function (o) { return "`" + o.file + "` 为 " + o.value; }).join("；") +
                  "（引用前请核对哪篇更新）"
              );
            }
          }
          if (flags.length) out.push("- 元数据：" + flags.join("，"));
          out.push("");
        }
        if (hits.length > shown.length) {
          out.push("（还有 " + (hits.length - shown.length) + " 条未显示，调大 limit 可看。）");
          out.push("");
        }
        out.push('取正文：`memory_recall(file="<上面某个 .md>")`，或 `memory_recall(query="…")` 一次取前几篇。');
        // 埋点：memory_search 也是「命中」，必须记录 —— 否则「哪篇从没被命中过」
        // 这个问题在只用 memory_search 的工作流里永远答不对。
        if (enableUsageTracking) {
          var uFiles = [];
          var uLanes = {};
          for (var ui = 0; ui < shown.length; ui++) {
            uFiles.push(shown[ui].file);
            uLanes[shown[ui].file] = shown[ui].lanes || [];
          }
          void recordUsage(uFiles, uLanes, q);
        }
        return out.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.13 工具：memory_recall

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_recall",
      description:
        "取统一记忆库（~/.dsh/memory/）的**正文**。给 file 直接读那一篇；给 query 先检索再返回前几篇正文；" +
        "都不给返回索引。L2 预算：单篇 ≤2000 token、单次总 ≤6000 token；超长时返回「前 N 段 + 章节标题列表 + truncated」。" +
        "长文可续读：传 offset（上次返回的 nextOffset）翻下一页，或传 section=\"章节名\" 直接取某一节。",
      parameters: {
        type: "object",
        properties: {
          file: { type: "string", description: "直接指定记忆文件名，如 fterm-futures-terminal.md。" },
          query: { type: "string", description: "按问题检索并返回命中篇目的正文。" },
          limit: { type: "number", description: "query 模式下最多返回几篇正文，默认 2，上限 5。" },
          offset: {
            type: "number",
            description: "file 模式：从正文（去 frontmatter 后）的第几个字符开始读，用于翻页。填上次返回的 nextOffset。",
          },
          section: {
            type: "string",
            description: "file 模式：按标题取一节（标题包含该词即可，如 \"校验纪律\"）。比翻页更适合长文。",
          },
        },
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) return missingLibraryMessage();
        var dir = memoryDir();

        // ---- file 模式
        var wantFile = args && typeof args.file === "string" ? args.file.trim() : "";
        if (wantFile) {
          var base = wantFile.replace(/^.*[\\/]/, "");
          if (!/^[A-Za-z0-9._-]+\.md$/.test(base)) return "文件名不合法（只接受 <name>.md）：" + wantFile;
          if (base !== INDEX_FILE && st.fileSet.size && !st.fileSet.has(base)) {
            return (
              "记忆库里没有这篇：" +
              base +
              "\n（用 `memory_search` 先查；现有 " +
              st.fileSet.size +
              " 篇，列表见 `MEMORY.md`。）"
            );
          }
          var got = await readBody(base);
          if (!got) return "记忆不存在或读不到：" + base;
          var head0 = ["## " + base];
          var m0 = st.metaByFile.get(base) || {};
          if (m0.description) head0.push("**摘要**：" + m0.description);
          var metaLine = [];
          if (m0.type) metaLine.push("type=" + m0.type);
          if (m0.kind) metaLine.push("kind=" + m0.kind);
          if (m0.tier) metaLine.push("tier=" + m0.tier);
          if (m0.lastVerified) metaLine.push("lastVerified=" + m0.lastVerified);
          if (m0.reviewAfter) metaLine.push("reviewAfter=" + m0.reviewAfter);
          if (metaLine.length) head0.push("**元数据**：" + metaLine.join("，"));
          head0.push("");
          var bodyNorm = normalizeBody(got.body);

          // ---- section 模式：按标题取一节（长文比 offset 翻页更省 token）
          var wantSection = args && typeof args.section === "string" ? args.section.trim() : "";
          if (wantSection) {
            var sec = extractSection(bodyNorm, wantSection);
            if (!sec) {
              var hs = extractHeadings(bodyNorm).map(function (h) {
                return h.slice(h.indexOf("|") + 1);
              });
              var uniqH = [];
              for (var hi = 0; hi < hs.length; hi++) {
                if (uniqH.indexOf(hs[hi]) === -1) uniqH.push(hs[hi]);
              }
              return (
                head0.join("\n") +
                "这篇里没有标题包含「" + truncate(wantSection, 40) + "」的章节。" +
                (uniqH.length
                  ? "可用标题：\n" + uniqH.slice(0, 40).map(function (h) { return "- " + h; }).join("\n")
                  : "（这篇没有 Markdown 标题，用 offset 翻页读。）")
              );
            }
            var secTrunc = truncateByBudget(sec.text, recallPerDoc);
            head0.push("**章节**：" + sec.title + "（第 " + sec.startLine + "–" + sec.endLine + " 行）");
            head0.push("");
            var secTail = secTrunc.truncated
              ? "\n\n（本节超预算已截断；继续读本节后半：`memory_recall(file=\"" + base + "\", offset=" + (sec.startOffset + secTrunc.nextOffset) + ")`）"
              : "";
            return head0.join("\n") + secTrunc.text + secTail;
          }

          // ---- offset 模式：翻页（配合首页/上一页返回的 nextOffset）
          var offRaw = args ? args.offset : null;
          if (offRaw != null && Number(offRaw) > 0) {
            var page = truncateByBudgetPaged(bodyNorm, recallPerDoc, offRaw);
            head0[0] = "## " + base + "（正文 offset " + page.start + "–" + page.end + " / " + page.totalChars + "）";
            var pageTail =
              page.nextOffset != null
                ? "\n\n（本页到 offset " + page.end + "；继续读：`memory_recall(file=\"" + base + "\", offset=" + page.nextOffset + ")`）"
                : "\n\n（已到正文末尾。）";
            return head0.join("\n") + (page.text || "（本页无内容）") + pageTail;
          }

          // ---- 默认：第一页 + 章节列表
          var trunc = truncateByBudget(bodyNorm, recallPerDoc);
          var tail =
            trunc.truncated && trunc.nextOffset != null
              ? "\n\n（继续读：`memory_recall(file=\"" + base + "\", offset=" + trunc.nextOffset + ")`；或 `section=\"章节名\"` 直接取某一节。）"
              : "";
          return head0.join("\n") + trunc.text + tail;
        }

        // ---- query 模式
        var q = args && typeof args.query === "string" ? args.query.trim() : "";
        if (q) {
          var res = await runRetrieval(q);
          var hits = res.hits || [];
          if (!hits.length) {
            return (
              "库里没有与「" + truncate(q, 60) + "」相关的记忆（证据闸门判定为不相关）。\n" +
              "换更具体的词（项目名 / 路径 / 命令 / 判据号）再试，或 `memory_recall()` 不带参数看索引。"
            );
          }
          var limit = clampInt(args && args.limit, 1, 5, 2);
          var shown = hits.slice(0, limit);
          var out = [
            "## memory_recall：命中 " + hits.length + " 篇（取正文 " + shown.length + " 篇）",
            "",
            "召回规模：" + laneSummary(res.laneCounts),
            "",
          ];
          var usedTokens = 0;
          var skipped = 0;
          for (var i = 0; i < shown.length; i++) {
            var h = shown[i];
            var remaining = recallTotal - usedTokens;
            if (remaining < 250) {
              skipped = shown.length - i;
              break;
            }
            var budget = Math.min(recallPerDoc, remaining);
            var body = await readBody(h.file);
            out.push("### `" + h.file + "`");
            out.push("**摘要**：" + truncate(h.summary || "", 160));
            out.push("**命中来源**：" + (h.lanes && h.lanes.length ? h.lanes.join(" + ") : "—"));
            out.push("");
            if (!body) {
              out.push("（正文读不到）");
              out.push("");
              continue;
            }
            var t = truncateByBudget(normalizeBody(body.body), budget);
            out.push(t.text);
            out.push("");
            usedTokens += estimateTokens(t.text) + 30;
          }
          if (skipped > 0) {
            out.push("（本次总预算 " + recallTotal + " token 用尽，**还有 " + skipped + " 篇未取正文**；单独 `memory_recall(file=\"…\")` 取。）");
            out.push("");
          }
          if (hits.length > shown.length) {
            out.push("（另有 " + (hits.length - shown.length) + " 篇命中未取正文，用 `memory_search` 看列表。）");
          }
          if (enableUsageTracking) {
            var files = [];
            var lanesByFile = {};
            for (var k = 0; k < shown.length; k++) {
              files.push(shown[k].file);
              lanesByFile[shown[k].file] = shown[k].lanes || [];
            }
            void recordUsage(files, lanesByFile, q);
          }
          return out.join("\n");
        }

        // ---- 无参：索引
        if (!st.indexText) return "索引为空或读不到：" + joinPath(String(dir || ""), INDEX_FILE);
        var idx = truncateByBudget(st.indexText, indexBudget);
        return (
          "## 记忆索引（" +
          st.docs.length +
          " 篇正文；完整文件 `MEMORY.md`）\n\n" +
          idx.text +
          (idx.truncated ? "" : "\n\n用 `memory_recall(file=\"…\")` 读某一篇。")
        );
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.14 工具：memory_write

  /**
   * 把索引行插到对应 type 的节里；节不存在就**按 TYPE_SECTIONS 的序位新建**。
   *
   * 为什么必须按序位而不是追加到末尾：`MEMORY.md` 的节序是「纪律 → 按仓库 → 工作方式 →
   * reference → profile」，同步工具也是按这个序渲染的。若新节直接追加到末尾，写一篇
   * discipline 记忆会把它放到 profile 之后 —— 人读索引时顺序是乱的，且下一次
   * `memory-hub-sync.mjs --apply` 会把它搬回正确位置（产生一次无谓的 diff）。
   */
  function appendIndexLine(indexText, type, line) {
    var text = String(indexText == null ? "" : indexText).replace(/\r\n/g, "\n");
    var heading = sectionHeadingFor(type);
    var order = 0;
    for (var oi = 0; oi < TYPE_SECTIONS.length; oi++) {
      if (TYPE_SECTIONS[oi][0] === heading) {
        order = oi;
        break;
      }
    }
    if (!text.trim()) {
      return (
        "# Memory index\n\n" +
        "> 统一记忆库索引（`memory-hub-sync.mjs` 生成，勿手改；真相源是 qoder / zcode / workbuddy / doubao）。\n" +
        "> 每行 = `- [标题](文件.md) — 摘要（何时读：触发条件）`。\n\n" +
        heading +
        "\n" +
        line +
        "\n"
      );
    }
    var lines = text.split("\n");
    var start = -1;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].trim() === heading.trim()) {
        start = i;
        break;
      }
    }

    // ---- 节已存在：插到该节最后一条索引行之后
    if (start !== -1) {
      var end = lines.length;
      for (var j = start + 1; j < lines.length; j++) {
        if (/^##\s+/.test(lines[j])) {
          end = j;
          break;
        }
      }
      var insertAt = start + 1;
      for (var k = start + 1; k < end; k++) {
        if (/^\s*-\s*\[[^\]]+\]\([^)]+\.md\)/.test(lines[k])) insertAt = k + 1;
      }
      // 跳过紧跟标题的空行，避免插出「标题 / 行 / 空行 / 行」的怪格式
      if (insertAt === start + 1) {
        while (insertAt < end && lines[insertAt].trim() === "") insertAt++;
      }
      lines.splice(insertAt, 0, line);
      return lines.join("\n").replace(/\s+$/, "") + "\n";
    }

    // ---- 节不存在：按 TYPE_SECTIONS 的序位插到「下一个已存在的节」之前；
    //      后面所有节都不存在，就插到「上一个已存在的节」的末尾；都没有就追加到文件末尾。
    var nextExisting = -1;
    for (var ni = order + 1; ni < TYPE_SECTIONS.length && nextExisting === -1; ni++) {
      var want = TYPE_SECTIONS[ni][0].trim();
      for (var li = 0; li < lines.length; li++) {
        if (lines[li].trim() === want) {
          nextExisting = li;
          break;
        }
      }
    }
    if (nextExisting !== -1) {
      // 往前吃掉紧邻的空行，保证「空行 + 新节 + 空行」的间距
      var at = nextExisting;
      while (at > 0 && lines[at - 1].trim() === "") at--;
      var block = [];
      if (at > 0) block.push("");
      block.push(heading);
      block.push(line);
      block.push("");
      lines.splice.apply(lines, [at, 0].concat(block));
      return lines.join("\n").replace(/\s+$/, "") + "\n";
    }
    return text.replace(/\s+$/, "") + "\n\n" + heading + "\n" + line + "\n";
  }

  function appendTriggerRow(triggerText, file, trigger) {
    var text = String(triggerText == null ? "" : triggerText).replace(/\r\n/g, "\n").replace(/\s+$/, "");
    // ⚠ 2026-12-14 审计 P2-11：转义只能**在一层**做，且必须幂等。
    // `planMemoryWrite` 已把 trigger 里的 `|` 转成 `\|`（见该函数里的
    // `trigger = truncate(trigger.replace(/\|/g, "\\|"), 120)`），
    // 这里原来的 `.replace(/\|/g, "\\|")` 会再转一次变成 `\\|`：
    //   · 落盘行 `| \`f.md\` | 当改代码 \\| 跑测试前 |` 被表格渲染成**三格**
    //   · `parseTriggers` 读回来是字面的 `\\|`（两个反斜杠）
    //   · 而 dry-run 预览打印的是未二次转义的 `plan.triggerRow` ⇒ 预览 ≠ 磁盘
    // 修法：规范化成"每个裸 | 前面恰好一个反斜杠"。
    var safe = String(trigger == null ? "" : trigger)
      .replace(/\\+\|/g, "\\|")
      .replace(/(^|[^\\])\|/g, "$1\\|");
    var row = "| `" + file + "` | " + safe + " |";
    if (!text) {
      return "# 触发表（路由契约）\n\n| 文件 | 什么时候必须先读 |\n| --- | --- |\n" + row + "\n";
    }
    return text + "\n" + row + "\n";
  }

  function escapeRe(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /**
   * 删掉索引里指向某篇的行。**overwrite 必须先删后插**：
   * 2026-12-10 审查实测，覆盖写入时旧索引行与旧触发行都还留着，同一篇在 MEMORY.md
   * 里出现两行（memory-check 会报「索引里重复列了」），下次同步还会多一次无谓 diff。
   */
  function removeIndexLinesFor(indexText, file) {
    var re = new RegExp("^\\s*-\\s*\\[[^\\]]*\\]\\(" + escapeRe(file) + "\\)\\s*(?:—|-)");
    return String(indexText == null ? "" : indexText)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter(function (line) {
        return !re.test(line);
      })
      .join("\n");
  }

  /** 删掉触发表里某篇那一行（口径与 appendTriggerRow 生成的行一致）。 */
  function removeTriggerRowsFor(triggerText, file) {
    var re = new RegExp("^\\|\\s*`" + escapeRe(file) + "`\\s*\\|");
    return String(triggerText == null ? "" : triggerText)
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter(function (line) {
        return !re.test(line);
      })
      .join("\n");
  }

  function yamlScalar(value) {
    var s = String(value == null ? "" : value);
    if (/^[A-Za-z0-9\u4e00-\u9fff][^"'\n]*$/.test(s) && !/[:#\-]\s/.test(s) && s.indexOf("\\") === -1) return s;
    return JSON.stringify(s);
  }

  function renderMemoryFile(fields) {
    var fm = ["---", "name: " + fields.name, "description: " + yamlScalar(fields.description), "metadata:"];
    fm.push("  type: " + fields.type);
    fm.push("  kind: " + fields.kind);
    fm.push("  tier: " + fields.tier);
    fm.push("  sources: [dsh]");
    fm.push("  sourceFiles: []");
    fm.push("  contentHash: " + fields.contentHash);
    fm.push("  syncedAt: " + fields.syncedAt);
    fm.push("  lastVerified: " + fields.lastVerified);
    fm.push("  reviewAfter: " + fields.reviewAfter);
    fm.push("  hubVersion: 1");
    // v3：别名与失效链（空值不写，避免污染既有记忆的 frontmatter）
    if (fields.aliases && fields.aliases.length) {
      fm.push("  aliases: [" + fields.aliases.map(function (a) { return yamlScalar(a); }).join(", ") + "]");
    }
    if (fields.supersedes && fields.supersedes.length) {
      fm.push("  supersedes: [" + fields.supersedes.join(", ") + "]");
    }
    if (fields.digestQuality) {
      fm.push("  digestQuality: " + yamlScalar(fields.digestQuality));
    }
    if (fields.digestSourceHash) {
      fm.push("  digestSourceHash: " + yamlScalar(fields.digestSourceHash));
    }
    fm.push("---");
    return fm.join("\n") + "\n\n" + fields.body + "\n";
  }

  /** 校验新记忆；返回 {errors:[], warnings:[], fields, indexLine, triggerRow}。 */
  async function planMemoryWrite(args) {
    var st = await loadStore(false);
    var errors = [];
    var warnings = [];

    var rawName = strOf(args && args.name).trim().replace(/\.md$/i, "").toLowerCase();
    var file = rawName ? rawName + ".md" : "";
    if (!rawName) errors.push("缺 name（kebab-case，必须等于文件名 stem，如 example-project-deploy-checklist）");
    else if (!NAME_RE.test(rawName)) errors.push('name 不合规："' + rawName + '"（只允许小写字母/数字/连字符，如 my-new-memory）');
    else if (rawName.length > 64) errors.push("name 太长（≤64 字符）");
    // 2026-12-14 安全审查：Windows 保留设备名必须拒绝。
    // `aux`/`con`/`prn`/`nul`/`com1`/`lpt1` 全都能通过 NAME_RE（都是合法小写串），
    // 但实测写 aux.md 后 existsSync 返回 true、Test-Path 返回 false ——
    // "是否已存在"的判断会被系统设备语义搞错，overwrite 分支可能踩到设备。
    else if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(rawName))
      errors.push('name 是 Windows 保留设备名："' + rawName + '"（会与系统设备冲突，换一个）');

    var description = String(args && args.description != null ? args.description : "")
      .replace(/\s+/g, " ")
      .trim();
    if (!description) errors.push("缺 description（一句话摘要，≤200 字符，无换行）");
    else if (description.length > 200) {
      warnings.push("description " + description.length + " 字符 > 200，已截断到 200（memory-check 会因超长报错）");
      description = description.slice(0, 200);
    }

    var body = normalizeBody(args && args.body);
    if (!body) errors.push("缺 body（正文 Markdown）");

    // v3.9 写入侧防重：同一正文换一个文件名再写一遍，是重复记忆的主要来源。
    // 精确重复（正文 trim 后哈希相同）默认拒绝；确需保留副本才传 allowDuplicate。
    var duplicateOf = null;
    if (body && !(args && args.allowDuplicate === true)) {
      var bodyHash = sha16(body.trim());
      for (var di = 0; di < st.docs.length; di++) {
        var dd = st.docs[di];
        if (!dd || dd.id === file) continue;
        var db = String(dd.body || "").trim();
        if (db && sha16(db) === bodyHash) {
          duplicateOf = dd.id;
          break;
        }
      }
    }
    if (duplicateOf) {
      errors.push(
        "正文与已有记忆 " + duplicateOf + " 完全相同（重复写入）。" +
          "要更新原篇请对 " + duplicateOf + " 传 overwrite: true；确需保留副本请传 allowDuplicate: true。"
      );
    } else if (body) {
      // 近似重复只提示、不阻断：正文改了几个字也可能是刻意修订，不能替用户决定。
      var bTokens = bodyTokenSet(body);
      if (bTokens.size > 8) {
        for (var nj = 0; nj < st.docs.length; nj++) {
          var nd = st.docs[nj];
          if (!nd || nd.id === file) continue;
          var nb = String(nd.body || "").trim();
          if (!nb || nb.length < body.length * 0.5 || nb.length > body.length * 2) continue;
          var sim = jaccard(bTokens, bodyTokenSet(nb));
          if (sim >= 0.8) {
            warnings.push(
              "正文与已有记忆 " + nd.id + " 高度相似（Jaccard " + sim.toFixed(2) + "）。" +
                "如果是修订，建议对原篇传 overwrite: true；如果是不同主题，可忽略本提示。"
            );
            break;
          }
        }
      }
    }

    // v3.10 信念冲突提示：新正文对某代码给出与库中最近一次相反的结论。
    // 只提示、不阻断——用户可能就是在记录一次有意的翻转。
    // 2026-12-14 审计 P2-14：`buildFactIndex` 实测 25.5 ms/次，而它只依赖
    // (docs, metaByFile) —— 这两者都随 store 生命周期变化，所以挂到 store 上缓存，
    // `resetStore` 里与 `retriever` 一起置空即可。memory_write 的每次 dry-run 都会用到它。
    if (body && !duplicateOf && /(?<![0-9])[0-9]{6}(?![0-9])/.test(body)) {
      var conflicts = draftConflicts(body, factIndexCached(st), file);
      var seenConflict = {};
      for (var ci = 0; ci < conflicts.length; ci++) {
        var cf = conflicts[ci];
        if (seenConflict[cf.code]) continue;
        seenConflict[cf.code] = true;
        var sideLabel = { buy: "买入/参与", avoid: "回避/否决" };
        warnings.push(
          "结论冲突：新记忆对 " + cf.code + " 给出「" + (sideLabel[cf.side] || cf.side) + "」，但 " +
            cf.prevDate + " 的 `" + cf.prevDoc + "` 是「" + (sideLabel[cf.prevSide] || cf.prevSide) + "」。" +
            "若这是有意的结论翻转可忽略；否则建议对原篇传 overwrite: true。"
        );
      }
    }

    var type = strOf(args && args.type).trim() || "project";
    if (ALLOWED_TYPES.indexOf(type) === -1) {
      errors.push("type 不合法：" + type + "（允许：" + ALLOWED_TYPES.join(" / ") + "）");
    }

    var kind = strOf(args && args.kind).trim() || KIND_BY_TYPE[type] || "semantic";
    if (["episodic", "semantic", "procedural"].indexOf(kind) === -1) {
      errors.push("kind 不合法：" + kind + "（允许：episodic / semantic / procedural）");
    }
    var tier = strOf(args && args.tier).trim() || TIER_BY_TYPE[type] || "on-demand";
    if (["resident", "on-demand"].indexOf(tier) === -1) {
      errors.push("tier 不合法：" + tier + "（允许：resident / on-demand）");
    }

    // wiki-link 必须可解析（否则 memory-check 的「死链」项会变红）
    //
    // ⚠ 必须先剔除**代码块/行内代码**（2026-10-17 实测踩到）：
    // 正文里常出现 `[[wiki-link]]` 这种**字面量占位符**（讲格式的文档、本记忆自己），
    // 它不是真链接。不剔除就会去找 `wiki-link.md` 并报「死链」，
    // 于是**任何解释 wiki-link 语法的记忆都写不进去**——这是个会自我阻断的 bug。
    // 与 `memory-check.mjs` 的口径保持一致：那里也只认正文里的 `[[x]]`，
    // 但写入口径更严一点，避免把占位符当链接。
    var proseForLinks = String(body)
      .replace(/```[\s\S]*?```/g, "") // 围栏代码块
      .replace(/`[^`\n]*`/g, ""); // 行内代码
    var dead = [];
    var links = proseForLinks.match(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g) || [];
    for (var i = 0; i < links.length; i++) {
      var target = links[i].replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].trim();
      // 明显的占位符（非 kebab-case 文件名）不当链接
      if (!/^[A-Za-z0-9._-]+$/.test(target)) continue;
      var tfile = target.endsWith(".md") ? target : target + ".md";
      if (tfile === file) continue;
      if (!st.fileSet.has(tfile)) dead.push(target);
    }
    if (dead.length && !(args && args.allowDeadLinks === true)) {
      errors.push(
        "[[" +
          dead.join("]]、[[") +
          "]] 指向不存在的记忆（会让 memory-check 报死链）。先写那篇，或显式传 allowDeadLinks: true。"
      );
    } else if (dead.length) {
      warnings.push("[[" + dead.join("]]、[[") + "]] 是死链（已按 allowDeadLinks 放行）");
    }

    var exists = st.fileSet.has(file);
    if (exists && !(args && args.overwrite === true)) {
      errors.push("记忆已存在：" + file + "（要覆盖请显式传 overwrite: true）");
    }

    var trigger = strOf(args && args.trigger).trim();
    if (!trigger) {
      trigger = triggerTextFor(type, description);
    }
    trigger = truncate(trigger.replace(/\|/g, "\\|"), 120);

    // v3：别名（检索时注入文件名 stem）与失效链（声明取代哪几篇）。
    var aliases = listOfArg(args && args.aliases, 12);
    var supersedes = listOfArg(args && args.supersedes, 8);
    var missingSup = [];
    for (var sj = 0; sj < supersedes.length; sj++) {
      var sf = supersedes[sj].toLowerCase();
      if (!sf.endsWith(".md")) sf += ".md";
      supersedes[sj] = sf;
      if (sf === file) errors.push("supersedes 不能指向自己：" + sf);
      else if (!st.fileSet.has(sf)) missingSup.push(sf);
    }
    if (missingSup.length) errors.push("supersedes 指向不存在的记忆：" + missingSup.join("、"));

    var lastVerified = localIsoDate(new Date());
    var contentHash = sha16(body);
    var fields = {
      name: rawName,
      description: description,
      type: type,
      kind: kind,
      tier: tier,
      contentHash: contentHash,
      syncedAt: nowIso(),
      lastVerified: lastVerified,
      reviewAfter: reviewAfterFor(type, lastVerified),
      body: body,
      aliases: aliases,
      supersedes: supersedes,
      digestQuality: args && args.digestQuality ? String(args.digestQuality) : "",
      digestSourceHash: args && args.digestSourceHash ? String(args.digestSourceHash) : "",
    };

    // ⚠ 2026-12-14 审计 P1-7：索引行的截断口径与 tail 规则必须与
    // `tools/memory-hub-sync.mjs` 的 `indexLine()` **逐字一致**，
    // 否则 `memory_write` 写的行会在下一次 `--apply` 时被整段改写
    // （每次都产生无谓 diff，也正是同步工具注释里点名要避免的漂移）。
    //
    // 规范值（逐项对齐 sync L1503–1507）：
    //   title 36 / summary 56 / tail 里的 trigger 24，
    //   tail 取的是 **`triggerShort`（= triggerTextFor(type, description)，类型级/首句）**，
    //   不是条目自己的 `trigger` 参数；
    //   且 **project 类型不带 tail**（按日履历共用同一句模板既无区分度又白占索引预算）。
    var title = truncate(toTitle(rawName).replace(/[[\]]/g, ""), 36);
    var summary = truncate(description.replace(/[[\]]/g, ""), 56);
    var trigShort = truncate(triggerTextFor(type, description), 24);
    var indexLine = "- [" + title + "](" + file + ") — " + summary + (type === "project" ? "" : "（" + trigShort + "）");

    return {
      errors: errors,
      warnings: warnings,
      file: file,
      fields: fields,
      indexLine: indexLine,
      triggerRow: trigger,
      exists: exists,
      dir: memoryDir(),
      store: st,
    };
  }

  /**
   * 把 planMemoryWrite 的结果真正落盘（正文 + 索引行 + 触发行）。
   * memory_write 与 memory_consolidate 共用这一条写入链，避免两套落盘逻辑漂移。
   * 返回 {ok, written, error}；不抛错，由调用方决定怎么展示。
   */
  async function commitMemoryWrite(plan) {
    var dir = String(plan.dir);
    var written = [];
    try {
      await writeTextFile(joinPath(dir, plan.file), renderMemoryFile(plan.fields), {
        createOnly: !plan.exists,
        cas: true,
      });
      written.push(plan.file);

      var indexRaw = await readTextOrNull(joinPath(dir, INDEX_FILE));
      var indexBase = plan.exists ? removeIndexLinesFor(indexRaw || "", plan.file) : indexRaw || "";
      var newIndex = appendIndexLine(indexBase, plan.fields.type, plan.indexLine);
      await writeTextFile(joinPath(dir, INDEX_FILE), newIndex, { cas: false });
      written.push(INDEX_FILE);

      var triggersRaw = await readTextOrNull(joinPath(dir, TRIGGERS_FILE));
      var triggersBase = plan.exists ? removeTriggerRowsFor(triggersRaw || "", plan.file) : triggersRaw || "";
      var newTriggers = appendTriggerRow(triggersBase, plan.file, plan.triggerRow);
      await writeTextFile(joinPath(dir, TRIGGERS_FILE), newTriggers, { cas: false });
      written.push(TRIGGERS_FILE);
    } catch (e) {
      return { ok: false, written: written, error: String((e && e.message) || e) };
    }
    await loadStore(true);
    return { ok: true, written: written, error: "" };
  }

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_write",
      description:
        "写一篇新记忆到统一库（~/.dsh/memory/）。**默认是 dry-run 预览，不落盘**；必须再调一次并传 confirm: true 才写入。" +
        "落盘时会自动维护 frontmatter（name==stem、kebab-case、description、contentHash、kind/tier/reviewAfter）、" +
        "在 MEMORY.md 对应节追加索引行、在 .triggers.md 追加触发行，保证 memory-check.mjs 全绿。" +
        "新记忆的 sources 是 [dsh]；下次跑 `memory-hub-sync.mjs --push-upstream --apply` 会推到 Qoder / ZCode / WorkBuddy" +
        "（豆包只做只读导入，不回推：它的记忆是导出格式，没有可安全追加的明文索引）。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "kebab-case 名称，必须等于文件名 stem，如 example-project-deploy-checklist。" },
          description: { type: "string", description: "一句话摘要，≤200 字符，无换行。" },
          body: { type: "string", description: "正文 Markdown（frontmatter 不用写，本工具会生成）。" },
          type: {
            type: "string",
            enum: ALLOWED_TYPES,
            description: "记忆类型，决定索引节与检索权重。默认 project。",
          },
          kind: {
            type: "string",
            enum: ["episodic", "semantic", "procedural"],
            description: "可选。缺省按 type 推导（feedback/discipline/user/profile→semantic，project→episodic）。",
          },
          tier: {
            type: "string",
            enum: ["resident", "on-demand"],
            description: "可选。resident 会进 L0 常驻一行摘要；缺省按 type 推导。",
          },
          trigger: { type: "string", description: "可选。触发表「什么时候必须先读」列；缺省按 type + 摘要生成。" },
          confirm: { type: "boolean", description: "true 才真正落盘。默认 false = dry-run 预览。" },
          overwrite: { type: "boolean", description: "允许覆盖已存在的同名记忆。默认 false。" },
          aliases: {
            type: "array",
            items: { type: "string" },
            description: "可选。检索别名，如 [\"示例域\", \"example-project\"]；查询命中别名时会把本篇文件名注入查询，解决中文名与英文缩写对不上的问题。",
          },
          supersedes: {
            type: "array",
            items: { type: "string" },
            description: "可选。本篇取代哪些旧记忆（文件名，如 [\"old-baseline.md\"]）。检索时旧篇会降权并标注「已被取代」，不会删除。",
          },
          allowDeadLinks: { type: "boolean", description: "允许正文里的 [[wiki-link]] 指向不存在的记忆。默认 false。" },
          allowDuplicate: { type: "boolean", description: "允许写入与已有记忆正文完全相同的副本。默认 false（精确重复会被拒绝）。" },
        },
        required: ["name", "description", "body"],
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) {
          return (
            missingLibraryMessage() +
            "\n\n（memory_write 需要统一库已存在；也可以先 `node memory-hub-sync.mjs --apply` 生成。）"
          );
        }
        var plan = await planMemoryWrite(args || {});
        var confirm = Boolean(args && args.confirm === true);

        var lines = [];
        lines.push(confirm ? "## memory_write：写入" : "## memory_write：dry-run 预览（**未写任何文件**）");
        lines.push("");
        if (plan.errors.length) {
          lines.push("**校验失败，未写入**：");
          for (var i = 0; i < plan.errors.length; i++) lines.push("- ✗ " + plan.errors[i]);
          if (plan.warnings.length) {
            lines.push("");
            lines.push("提示：");
            for (var w = 0; w < plan.warnings.length; w++) lines.push("- ! " + plan.warnings[w]);
          }
          lines.push("");
          lines.push("修好后再调一次；dry-run 与 confirm 用的是同一套校验。");
          return lines.join("\n");
        }

        var filePath = joinPath(String(plan.dir), plan.file);
        lines.push("目标文件：`" + filePath + "`" + (plan.exists ? "（**已存在，将覆盖**）" : "（新建）"));
        lines.push("");
        lines.push("### 将写入的正文");
        lines.push("```markdown");
        lines.push(renderMemoryFile(plan.fields));
        lines.push("```");
        lines.push("");
        lines.push("### 将追加到 MEMORY.md（节：" + sectionHeadingFor(plan.fields.type) + "）");
        lines.push("```");
        lines.push(plan.indexLine);
        lines.push("```");
        lines.push("");
        lines.push("### 将追加到 .triggers.md");
        lines.push("```");
        lines.push("| `" + plan.file + "` | " + plan.triggerRow + " |");
        lines.push("```");
        if (plan.warnings.length) {
          lines.push("");
          lines.push("提示：");
          for (var w2 = 0; w2 < plan.warnings.length; w2++) lines.push("- ! " + plan.warnings[w2]);
        }
        lines.push("");

        if (!confirm) {
          lines.push("---");
          lines.push("**这是 dry-run。确认无误后，用同样的参数再调一次并传 `confirm: true` 才会落盘。**");
          return lines.join("\n");
        }

        // ---- 真正落盘
        var committed = await commitMemoryWrite(plan);
        if (!committed.ok) {
          lines.push("**写入失败**：" + committed.error);
          if (committed.written.length) {
            lines.push("（已写入：" + committed.written.join(", ") + "；可能处于半完成状态，跑 memory_health 检查）");
          }
          return lines.join("\n");
        }
        var written = committed.written;

        lines.push("---");
        lines.push("**已写入**：" + written.join("、"));
        lines.push("");
        lines.push("下一步：");
        lines.push("- `memory_health`（which=check）确认 memory-check.mjs 仍全绿。");
        lines.push("- 需要同步到上游库时：`node memory-hub-sync.mjs --push-upstream --apply`（默认 dry-run）。");
        return lines.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.15 工具：memory_health

  async function runScript(absPath, signal, extraArgs) {
    var subprocess = getSubprocess();
    if (!subprocess) return { code: "n/a", output: "subprocess 服务不可用，无法运行体检脚本。" };
    try {
      var handle = subprocess.spawn({
        argv: [process.execPath, absPath].concat(extraArgs || []),
        cwd: dirOf(absPath),
        stdio: { stdin: "ignore", stdout: { maxBytes: 262144 }, stderr: { maxBytes: 262144 } },
        graceMs: 20000,
        signal: signal,
      });
      var outcome = await handle.done;
      var out = "";
      try {
        if (handle.collected && handle.collected.stdout) out += handle.collected.stdout.readFrom(0).text || "";
        if (handle.collected && handle.collected.stderr) {
          var err = handle.collected.stderr.readFrom(0).text || "";
          if (err) out += (out ? "\n" : "") + err;
        }
      } catch (e) {
        out += "\n（读取子进程输出失败：" + String((e && e.message) || e) + "）";
      }
      return { code: outcome ? outcome.exitCode : "?", output: out.trim() || "（无输出）" };
    } catch (e) {
      return { code: "error", output: String((e && e.message) || e) };
    }
  }

  /**
   * 找 python 解释器（**不硬编码** `D:\Python313\python.exe`）。
   *
   * 顺序：config.pythonPath → $DSH_PYTHON → PATH 里的 `python` / `python3`。
   * 只有 `syncScript` 是 `.py` 时才需要它；本机统一用 .mjs，所以多数情况用不到。
   */
  function resolvePython() {
    var explicit = strOf(cfg.pythonPath).trim();
    if (explicit && dirExistsSync(explicit)) return explicit;
    var envPy = strOf(process.env.DSH_PYTHON).trim();
    if (envPy && dirExistsSync(envPy)) return envPy;
    var c = readPathsConfig();
    if (c && typeof c.pythonPath === "string" && c.pythonPath.trim() && dirExistsSync(c.pythonPath.trim())) {
      return c.pythonPath.trim();
    }
    // 交给 PATH 解析（spawn 会按 PATH 找）
    return "python";
  }

  async function runSyncCheck(signal) {
    var script = syncScriptPath();
    if (!script) return null;
    if (/\.py$/i.test(script)) {
      return await runCommand([resolvePython(), script, "--check"], dirOf(script), signal, 60000);
    }
    // memory-hub-sync.mjs --check：--json 给机器可读，插件只做摘要
    return await runCommand([process.execPath, script, "--check", "--json"], dirOf(script), signal, 60000);
  }

  async function runCommand(argv, cwd, signal, graceMs) {
    var subprocess = getSubprocess();
    if (!subprocess) return { code: "n/a", output: "subprocess 服务不可用。" };
    try {
      var handle = subprocess.spawn({
        argv: argv,
        cwd: cwd,
        stdio: { stdin: "ignore", stdout: { maxBytes: 524288 }, stderr: { maxBytes: 262144 } },
        graceMs: graceMs || 30000,
        signal: signal,
      });
      var outcome = await handle.done;
      var out = "";
      try {
        if (handle.collected && handle.collected.stdout) out += handle.collected.stdout.readFrom(0).text || "";
        if (handle.collected && handle.collected.stderr) {
          var err = handle.collected.stderr.readFrom(0).text || "";
          if (err) out += (out ? "\n" : "") + err;
        }
      } catch (e) {
        /* 读输出失败不影响退出码 */
      }
      return { code: outcome ? outcome.exitCode : "?", output: out.trim() || "（无输出）" };
    } catch (e) {
      return { code: "error", output: String((e && e.message) || e) };
    }
  }

  /** 扫描 digest-* 周记的 frontmatter 质量分，供 memory_health 展示。 */
  function digestQualityReport(st) {
    var rows = [];
    for (var entry of st.metaByFile) {
      var file = entry[0];
      var meta = entry[1] || {};
      if (!/^digest-/.test(String(file))) continue;
      var m = String(meta.digestQuality || "").match(/^([ABCD])\/(\d{1,3})$/);
      rows.push({ file: file, grade: m ? m[1] : "-", score: m ? Number(m[2]) : -1 });
    }
    if (!rows.length) return "";
    rows.sort(function (a, b) { return a.score - b.score; });
    var counts = { A: 0, B: 0, C: 0, D: 0, "-": 0 };
    for (var r of rows) counts[r.grade] = (counts[r.grade] || 0) + 1;
    var lines = ["### 周记质量（digest-*）"];
    lines.push(
      "共 " + rows.length + " 篇：A " + counts.A + " / B " + counts.B + " / C " + counts.C +
        " / D " + counts.D + (counts["-"] ? " / 未评分 " + counts["-"] : "")
    );
    for (var r2 of rows) {
      lines.push("- `" + r2.file + "` " + (r2.score >= 0 ? r2.grade + "（" + r2.score + "）" : "未评分"));
    }
    var weak = rows.filter(function (x) { return x.score >= 0 && x.score < 70; });
    if (weak.length) {
      lines.push("");
      lines.push("建议复核（低于 B）：" + weak.map(function (x) { return "`" + x.file + "`"; }).join("、"));
    }
    return lines.join("\n");
  }

  /** 扫描 digest-* 周记的来源：缺链接、或来源在周记生成后又被改过。 */
  function digestFreshnessReport(st) {
    var bodyById = new Map();
    for (var d of st.docs) bodyById.set(d.id, d.body);
    var hashCache = new Map();
    function hashOf(id) {
      if (!hashCache.has(id)) hashCache.set(id, hashBody(bodyById.get(id)));
      return hashCache.get(id);
    }
    var rows = [];
    for (var entry of st.metaByFile) {
      var file = entry[0];
      var meta = entry[1] || {};
      if (!/^digest-/.test(String(file))) continue;
      var body = String(bodyById.get(file) || "");
      var targets = [];
      for (var m of body.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
        var t = m[1].trim().replace(/\.md$/i, "") + ".md";
        if (!targets.includes(t)) targets.push(t);
      }
      var missing = [];
      var updated = [];
      var hashes = new Map();
      for (var hp of String(meta.digestSourceHash || "").split(";")) {
        var eq = hp.indexOf("=");
        if (eq > 0) hashes.set(hp.slice(0, eq), hp.slice(eq + 1));
      }
      for (var t2 of targets) {
        if (!st.fileSet.has(t2)) {
          missing.push(t2);
          continue;
        }
        if (hashes.has(t2)) {
          if (hashOf(t2) !== hashes.get(t2)) updated.push(t2 + "（内容已变）");
          continue;
        }
        var sm = st.metaByFile.get(t2) || {};
        if (sm.lastVerified && meta.lastVerified && sm.lastVerified > meta.lastVerified) {
          updated.push(t2 + "@" + sm.lastVerified);
        }
      }
      if (missing.length || updated.length) {
        rows.push({ file: file, generated: meta.lastVerified || "?", missing: missing, updated: updated });
      }
    }
    if (!rows.length) {
      var hasDigest = false;
      for (var e2 of st.metaByFile) {
        if (/^digest-/.test(String(e2[0]))) {
          hasDigest = true;
          break;
        }
      }
      return hasDigest ? "所有周记的来源均有效，内容与生成时一致。" : "";
    }
    var lines = ["### 周记来源新鲜度"];
    lines.push("发现 " + rows.length + " 篇需要重新生成：");
    for (var r of rows) {
      var bits = [];
      if (r.missing.length) bits.push("缺失 " + r.missing.map(function (x) { return "`" + x + "`"; }).join("、"));
      if (r.updated.length) bits.push("来源已更新 " + r.updated.join("、"));
      lines.push("- `" + r.file + "`（生成 " + r.generated + "）：" + bits.join("；"));
    }
    return lines.join("\n");
  }

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_health",
      description:
        "跑记忆库体检并返回输出与退出码。check = 结构层（memory-check.mjs：文件齐全/frontmatter/死链/索引↔目录一致）；" +
        "lint = 内容层（memory-lint.mjs：索引塞事实/索引落后正文/同号两个真相/基线自相矛盾）；" +
        "sync = 统一库自检（memory-hub-sync.mjs --check：来源漂移/孤儿/健康分）；" +
        "both/daily = check + lint + sync；self-test = 证明每个检查都能变红。",
      parameters: {
        type: "object",
        properties: {
          which: {
            type: "string",
            enum: ["check", "lint", "both", "daily", "sync", "self-test"],
            description: "跑哪些检查。默认 both。",
          },
        },
      },
      output: textOutput(),
      execute: async function (args, exec) {
        var which = args && args.which ? String(args.which) : "both";
        var signal = exec && exec.signal;
        var parts = [];

        // ⚠ 每个脚本**独立解析**：memory-check/memory-lint 随 DSH 工作区走，
        // memory-hub-sync 在 memory-upgrade 仓库的 tools/ 下，二者不在同一目录。
        // 旧实现先定一个目录再拼文件名，注定只找得到一边（另一边静默跳过）。
        function scriptFor(which2) {
          if (which2 === "check") return findScript("memory-check.mjs", cfg.checkScriptDir);
          if (which2 === "lint") return findScript("memory-lint.mjs", cfg.checkScriptDir);
          return null;
        }

        if (which === "self-test") {
          var lp = scriptFor("lint");
          if (!lp) return scriptSearchHint("memory-lint.mjs");
          var sr = await runScript(lp, signal, ["--self-test"]);
          return "### memory-lint --self-test（exit " + sr.code + "）\n\n" + sr.output +
            "\n\n（这一步证明每个检查都能变红。不能变红的检查等于注释。）";
        }

        var stHealth = await loadStore(false);
        var dq = digestQualityReport(stHealth);
        if (dq) {
          parts.push(dq);
          parts.push("");
        }
        var df = digestFreshnessReport(stHealth);
        if (df) {
          parts.push(df);
          parts.push("");
        }

        if (which === "sync") {
          var s0 = await runSyncCheck(signal);
          if (!s0) return scriptSearchHint("memory-hub-sync.mjs");
          var summary0 = summarizeSyncJson(s0.output);
          var parsed0 = parseSyncJson(s0.output);
          var body0 = parsed0 ? compactSyncJson(parsed0) : truncate(s0.output, 6000);
          return (
            "### memory-hub-sync --check（exit " + s0.code + "）\n" +
            (summary0 ? "\n" + summary0 + "\n" : "") +
            "\n```json\n" + body0 + "\n```"
          );
        }

        var wants;
        if (which === "check") wants = ["check"];
        else if (which === "lint") wants = ["lint"];
        else wants = ["check", "lint"];

        for (var i = 0; i < wants.length; i++) {
          var w = wants[i];
          var p = scriptFor(w);
          if (!p) {
            parts.push("### memory-" + w + "\n\n" + scriptSearchHint("memory-" + w + ".mjs"));
            continue;
          }
          var res = await runScript(p, signal);
          parts.push("### memory-" + w + "（exit " + res.code + "）");
          parts.push("脚本：" + p);
          parts.push("");
          parts.push(truncate(res.output, 14000));
          parts.push("");
        }

        if (which === "both" || which === "daily") {
          var sync = await runSyncCheck(signal);
          if (sync) {
            var summary = summarizeSyncJson(sync.output);
            parts.push("### memory-hub-sync --check（exit " + sync.code + "）");
            if (summary) parts.push("");
            if (summary) parts.push(summary);
            parts.push("");
            parts.push("```json");
            var parsedSync = parseSyncJson(sync.output);
            parts.push(parsedSync ? compactSyncJson(parsedSync) : truncate(sync.output, 6000));
            parts.push("```");
            parts.push("");
          } else {
            parts.push("### memory-hub-sync --check\n\n" + scriptSearchHint("memory-hub-sync.mjs"));
            parts.push("");
          }
        }

        var health = await readTextOrNull(joinPath(String(memoryDir() || ""), HEALTH_FILE));
        if (health) {
          try {
            var h = JSON.parse(health);
            if (h && typeof h === "object") {
              parts.push("### 最近一次体检快照（" + (strOf(h.generatedAt) || strOf(h.at) || "?") + "）");
              parts.push("");
              if (isNum(h.score)) parts.push("健康分：" + h.score + "/100");
              if (Array.isArray(h.checks)) {
                var bad = h.checks.filter(function (c) {
                  return c && c.level && c.level !== "ok";
                });
                parts.push("检查项：" + h.checks.length + " 项，非 ok " + bad.length + " 项。");
                for (var b = 0; b < bad.length; b++) {
                  parts.push("  - " + bad[b].id + "（" + bad[b].level + "，" + bad[b].count + "）");
                }
              }
              parts.push("");
              parts.push("（该快照由 `memory-hub-sync.mjs --apply` 生成；本工具只读，不覆盖它。）");
            }
          } catch (e) {
            /* 报告坏了就当没有 */
          }
        }

        return parts.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.16 工具：memory_stats

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_stats",
      description:
        "读 .memory-usage.json，展示每篇记忆的命中次数与最后命中时间（本插件在自动注入、memory_search、memory_recall 命中时埋点）。" +
        "用来回答「哪篇从没被命中过」「最近在用什么」这类问题。**只报告、不删除**——删除记忆是用户纪律明确禁止的动作。",
      parameters: {
        type: "object",
        properties: {
          sort: {
            type: "string",
            enum: ["hits", "recent", "file"],
            description: "排序：hits=命中次数降序（默认），recent=最后命中时间降序，file=文件名。",
          },
          limit: { type: "number", description: "最多显示几条，默认 40。" },
        },
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) return missingLibraryMessage();
        var usage = await readUsage();
        var sort = args && args.sort ? String(args.sort) : "hits";
        var limit = clampInt(args && args.limit, 1, 200, 40);

        var files = Array.from(st.fileSet);
        var rows = files.map(function (f) {
          var rec = (usage && usage.files && usage.files[f]) || null;
          return {
            file: f,
            count: rec && isNum(rec.count) ? rec.count : 0,
            lastAt: rec && strOf(rec.lastAt) ? strOf(rec.lastAt) : "",
            lastLanes: rec && Array.isArray(rec.lastLanes) ? rec.lastLanes : [],
            lastQuery: rec && strOf(rec.lastQuery) ? strOf(rec.lastQuery) : "",
          };
        });
        if (sort === "recent") {
          rows.sort(function (a, b) {
            if (a.lastAt !== b.lastAt) return a.lastAt < b.lastAt ? 1 : -1;
            return b.count - a.count;
          });
        } else if (sort === "file") {
          rows.sort(function (a, b) {
            return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
          });
        } else {
          rows.sort(function (a, b) {
            if (b.count !== a.count) return b.count - a.count;
            if (a.lastAt !== b.lastAt) return a.lastAt < b.lastAt ? 1 : -1;
            return a.file < b.file ? -1 : 1;
          });
        }

        var totalHits = 0;
        var never = 0;
        for (var i = 0; i < rows.length; i++) {
          totalHits += rows[i].count;
          if (rows[i].count === 0) never++;
        }

        var out = [];
        out.push("## memory_stats：记忆命中统计");
        out.push("");
        if (!usage) {
          out.push("还没有命中记录（`.memory-usage.json` 不存在）。命中一次自动注入或 `memory_search` 后就会出现。");
          out.push("");
        } else {
          out.push(
            "统计起点：" +
              (strOf(usage.since) || "?") +
              "，最后更新：" +
              (strOf(usage.updatedAt) || "?") +
              "；共 " +
              rows.length +
              " 篇，累计命中 " +
              totalHits +
              " 次。"
          );
          out.push("");
        }
        // v3.9.1：正文重复组。检索层会折叠，但磁盘上的冗余文件仍在；
        // 这里显式列出来，方便决定是否清理（只报告，不删除）。
        var hashGroups = new Map();
        for (var dg = 0; dg < st.docs.length; dg++) {
          var dgd = st.docs[dg];
          if (!dgd) continue;
          var dgb = String(dgd.body || "").trim();
          if (!dgb) continue;
          var dgh = sha16(dgb);
          if (!hashGroups.has(dgh)) hashGroups.set(dgh, []);
          hashGroups.get(dgh).push(dgd.id);
        }
        var dupGroups = Array.from(hashGroups.values())
          .filter(function (g) {
            return g.length > 1;
          })
          .sort(function (a, b) {
            return b.length - a.length;
          });
        if (dupGroups.length) {
          var dupFiles = 0;
          for (var dgi = 0; dgi < dupGroups.length; dgi++) dupFiles += dupGroups[dgi].length;
          out.push("");
          out.push(
            "重复正文组：" + dupGroups.length + " 组 / " + dupFiles + " 篇（冗余 " + (dupFiles - dupGroups.length) + " 篇，检索时已折叠）："
          );
          for (var dgj = 0; dgj < Math.min(dupGroups.length, 8); dgj++) {
            out.push("- " + dupGroups[dgj].join(" = "));
          }
          if (dupGroups.length > 8) out.push("- …另有 " + (dupGroups.length - 8) + " 组");
        }

        // 埋点自身失效必须可见：否则「工具能查、库没记录」这种静默失效无从定位。
        if (!enableUsageTracking) {
          out.push("⚠ 埋点已关闭（`enableUsageTracking: false`），本表只有历史记录。");
          out.push("");
        } else if (usageLastError) {
          out.push("⚠ **最近一次埋点写入失败**（注入与检索不受影响，但统计会缺）：");
          out.push("```");
          out.push(truncate(usageLastError, 600));
          out.push("```");
          out.push("");
        } else if (usageLastOkAt) {
          out.push("（埋点最近一次成功写入：" + usageLastOkAt + "）");
          out.push("");
        }
        out.push("| 命中 | 最后命中 | 文件 | 最近来源 |");
        out.push("| ---: | --- | --- | --- |");
        var shown = rows.slice(0, limit);
        for (var j = 0; j < shown.length; j++) {
          var r = shown[j];
          out.push(
            "| " +
              r.count +
              " | " +
              (r.lastAt ? r.lastAt.replace("T", " ").slice(0, 19) : "—") +
              " | `" +
              r.file +
              "` | " +
              (r.lastLanes.length ? r.lastLanes.join("+") : "—") +
              " |"
          );
        }
        if (rows.length > shown.length) out.push("\n（还有 " + (rows.length - shown.length) + " 篇未显示，调大 limit。）");
        out.push("");
        if (never > 0) {
          out.push("**从未被命中：" + never + " 篇**（只是线索，不等于该删）：");
          var neverFiles = rows.filter(function (r) {
            return r.count === 0;
          });
          for (var k = 0; k < Math.min(neverFiles.length, 20); k++) out.push("- `" + neverFiles[k].file + "`");
          if (neverFiles.length > 20) out.push("- …（还有 " + (neverFiles.length - 20) + " 篇）");
          out.push("");
        }
        out.push("⚠ 口径：命中 ≠ 有用（可能命中后被忽略），也 ≠ 该删。删除记忆是用户纪律明确禁止的动作，本工具只报告、不删除。");
        // 2026-12-15：历史 usage 里有系统注入消息造成的污染（见 §2.8 isUserAuthoredMessage）。
        // 不能"回溯改写"（没有 per-query 历史、只有累计 count，改数字等于编数据），
        // 但必须说明 —— 否则"哪篇从没被命中过"会被错误地当成结论。
        out.push("⚠ 历史数据提醒：旧版曾把 **系统注入消息**（`<goal_complete>`、`Background subagent …`、`[SCHEDULE REMINDER]`）也当作查询→检索→埋点；这些数字**含噪声**。修复后（source.kind 过滤）不再累加。");
        return out.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.17 工具：memory_analytics
  //
  // 检索回答「哪篇相关」，这一层回答「这个实体在记忆里经历了什么」。
  // 典型问题：「600002 最近是被买还是被否」「600000 上次出现在哪篇」。
  // 只做规则抽取（6 位代码 / 结论词 / 日期），抽不到就返回空，不猜。

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_analytics",
      description:
        "按实体汇总记忆库里的时间线：6 位代码（股票/标的）或任意关键词。" +
        "返回提及次数、涉及文档数、结论分布（买/回避/观察）、结论翻转、同期高频代码，以及按日期倒序的原文句子。" +
        "适合回答「某代码历史上是什么结论」「某关键词在哪些日子被提到」。只报告、不修改记忆。",
      parameters: {
        type: "object",
        properties: {
          entity: {
            type: "string",
            description: "要分析的实体：6 位代码（如 600002）或关键词（如 示例项目名）。必填。",
          },
          limit: { type: "number", description: "时间线最多显示几条，默认 12，上限 100。" },
        },
        required: ["entity"],
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) return missingLibraryMessage();
        var entity = strOf(args && args.entity).trim();
        if (!entity) return "缺少 entity（6 位代码或关键词）。";

        var idx = factIndexCached(st);
        var res = analyzeEntity(idx, entity, { limit: clampInt(args && args.limit, 1, 100, 12) });
        if (!res.total) {
          return "## memory_analytics：" + entity + "\n\n全库没有找到与「" + entity + "」相关的事实记录。";
        }

        var span = res.dateSpan
          ? res.dateSpan + (res.undated ? "（另有 " + res.undated + " 条无日期）" : "")
          : "无日期";

        var out = [];
        out.push("## memory_analytics：" + entity);
        out.push("");
        out.push("共 " + res.total + " 次提及 / " + res.docCount + " 篇文档；时间跨度：" + span + "。");
        out.push("");

        var tally = Object.keys(res.decisionTally).sort(function (a, b) {
          return res.decisionTally[b] - res.decisionTally[a];
        });
        if (tally.length) {
          out.push("结论分布：" + tally.map(function (t) { return t + " " + res.decisionTally[t]; }).join("、"));
        }
        if (res.sideSequence.length) {
          out.push("结论序列：" + formatSideSequence(res.sideSequence));
        }
        if (res.flips.length) {
          out.push("结论翻转：" + res.flips.map(function (f) {
            return (f.date || "无日期") + " " + f.from + "→" + f.to;
          }).join("；"));
        }
        if (res.coCodes.length) {
          out.push("同期高频代码：" + res.coCodes.map(function (c) { return c.code + "（" + c.count + "）"; }).join("、"));
        }
        out.push("");
        out.push("时间线（新 → 旧）：");
        for (var i = 0; i < res.occurrences.length; i++) {
          var o = res.occurrences[i];
          out.push(
            "- " +
              (o.date || "无日期") +
              " `" +
              o.doc +
              "`：" +
              truncate(o.sentence, 180)
          );
        }
        out.push("");
        out.push("⚠ 抽取基于规则（6 位代码/结论词/日期），未命中的表达不代表不存在；删除记忆仍禁止。");
        return out.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.18 工具：memory_digest
  //
  // 抽取式摘要：从日期范围内挑「代码/结论/数字/报告路径」密度最高的句子，
  // 按天分组并保留来源。只读，不写入，不改写事实。

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_digest",
      description:
        "生成某段时间的抽取式记忆摘要：按天挑出信息密度最高的句子（含 6 位代码、买/不买/否决等结论、百分比/金额、报告路径），保留来源文档。" +
        "适合回答「这一周发生了什么」「最近有哪些标的被反复提到」。只读、不改写、不写入记忆。",
      parameters: {
        type: "object",
        properties: {
          days: { type: "number", description: "回看几天，默认 7，范围 1–90。" },
          from: { type: "string", description: "起始日期 YYYY-MM-DD；不传则按 days 从库内最新日期倒推。" },
          to: { type: "string", description: "结束日期 YYYY-MM-DD；不传则用库内最新日期。" },
          entity: { type: "string", description: "只保留含该代码/关键词的句子（可选）。" },
          limit: { type: "number", description: "最多显示几条，默认 30，上限 200。" },
        },
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) return missingLibraryMessage();
        var d = buildDigest(st.docs, st.metaByFile, {
          days: clampInt(args && args.days, 1, 90, 7),
          from: strOf(args && args.from),
          to: strOf(args && args.to),
          entity: strOf(args && args.entity),
          limit: clampInt(args && args.limit, 1, 200, 30),
        });

        var out = [];
        out.push("## memory_digest：" + (d.from || "?") + " → " + (d.to || "?"));
        out.push("");
        if (!d.items.length) {
          out.push("范围内没有可摘要的事实句（需要有代码、结论词、数字或报告路径）。");
          return out.join("\n");
        }
        out.push(
          "覆盖 " + d.docCount + " 篇 / " + d.total + " 条候选，显示 " + d.shown + " 条；每天最多 3 条。"
        );
        out.push(
          "质量 " + d.quality.grade + "（" + d.quality.score + "/100）= 覆盖 " + d.quality.coverage +
            "% ×40 + 密度 " + d.quality.density + "% ×30 + 多样性 " + d.quality.diversity +
            "% ×20 + 来源完整 " + d.quality.provenance + "% ×10"
        );
        if (d.topCodes.length) {
          out.push("高频代码：" + d.topCodes.map(function (c) { return c.code + "（" + c.count + "）"; }).join("、"));
        }
        if (d.decisions.length) {
          out.push("结论分布：" + d.decisions.map(function (x) { return x.term + " " + x.count; }).join("、"));
        }
        out.push("");

        var lastDate = "";
        for (var i = 0; i < d.items.length; i++) {
          var it = d.items[i];
          if (it.date !== lastDate) {
            lastDate = it.date;
            out.push("### " + it.date);
          }
          out.push("- " + truncate(it.sentence, 220) + "（`" + it.doc + "`）");
        }
        out.push("");
        out.push("⚠ 抽取式摘要只挑原句，不做改写或合并；同一事实的双上游副本已按原文去重。");
        return out.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.18b 工具：memory_auto_consolidate
  //
  // 与 2.19 的 memory_consolidate 的区别（重要）：
  //   2.19 是**手动周记**：人指定时间范围，产出一篇 digest-* 摘要。
  //   本工具是**自动巩固**（Mem0 式）：自动找「同一主题、跨多天、多篇事件」的组，
  //   提炼可复用的语义结论，并保留证据链。默认 dry-run，confirm 才落盘。
  //
  // 触发条件（三条全满足，避免造垃圾）：
  //   ① 同一有意义实体下的事件 ≥ minEvents（默认 3）
  //   ② 跨 ≥ minDays 天（单日聚合是摘要，不是巩固）
  //   ③ 结论句必须直接提到该实体（防串味）
  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_auto_consolidate",
      description:
        "自动巩固：从成组的事件记忆中提炼可复用的语义结论（Mem0 式情节→语义）。" +
        "自动识别「同一主题 + 跨多天 + 多篇事件」的组，产出带证据链的 consolidated-* 提案。" +
        "默认 dry-run 只返回提案；confirm: true 才落盘。与 memory_consolidate 不同：" +
        "后者是人指定时间范围的周记摘要，本工具是自动的主题归纳。",
      parameters: {
        type: "object",
        properties: {
          minEvents: { type: "number", description: "组内最少事件数，默认 3。" },
          minDays: { type: "number", description: "组内最少跨天数，默认 2。" },
          maxProposals: { type: "number", description: "最多产出几条提案，默认 3，上限 10。" },
          confirm: { type: "boolean", description: "true 才真正写入。" },
        },
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (!st || !st.docs || !st.docs.length) {
          return "## memory_auto_consolidate\n\n记忆库为空，无可巩固内容。";
        }
        var plan;
        try {
          // ⚠ 2026-12-14 审计 P0（**整个功能 100% 不可用**）：
          // 这里原来用 `d.file`，但 `loadStore` 产出的 docs 元素形状是
          // `{ id: item.file, body, headings }`（见 loadStore 的 docs.push）——
          // **没有 `file` 字段**。于是每个 id 都是 `undefined`，
          // `buildEntityIndex` 里 `docIds = [undefined, undefined, …]`，
          // `planConsolidation` 里 `d.id.replace(...)` 直接抛
          //   `TypeError: Cannot read properties of undefined (reading 'replace')`
          // 再被下面的 catch 吞成一句「构建失败：…」——所以它一直是**静默死亡**的：
          // 用户只会看到"没有满足条件的巩固组"或一句构建失败，看不出是自家字段名写错。
          // 修法：两处都用 `d.id`；实体图走 store 缓存（P2-14，16.2 ms/次）。
          var eidx = entityIndexCached(st);
          plan = planConsolidation(
            st.docs.map(function (d) {
              return { id: d.id, body: d.body || "" };
            }),
            {
              entityIndex: eidx,
              minEvents: clampInt(args && args.minEvents, 2, 20, 3),
              minDays: clampInt(args && args.minDays, 1, 30, 2),
              maxProposals: clampInt(args && args.maxProposals, 1, 10, 3),
            },
          );
        } catch (e) {
          return "## memory_auto_consolidate\n\n构建失败：" + (e && e.message ? e.message : String(e));
        }

        if (!plan.proposals.length) {
          return (
            "## memory_auto_consolidate\n\n" +
            "没有满足条件的巩固组（统计：" +
            JSON.stringify(plan.stats) +
            "）。\n\n" +
            "可能原因：事件量不足、都集中在同一天、或结论句与主题不匹配。"
          );
        }

        var parts = [];
        var confirm = args && args.confirm === true;
        parts.push(
          "## memory_auto_consolidate：" + (confirm ? "写入" : "dry-run 预览（**未写任何文件**）"),
        );
        parts.push("");
        parts.push(
          "候选组 " +
            plan.stats.groups +
            " 个，产出 " +
            plan.proposals.length +
            " 条提案（已存在跳过 " +
            plan.stats.skippedExisting +
            "）。",
        );
        parts.push("");

        var written = [];
        for (var pi = 0; pi < plan.proposals.length; pi++) {
          var p = plan.proposals[pi];
          parts.push("---");
          parts.push("");
          parts.push("### " + (pi + 1) + ". `" + p.name + "`（实体：" + p.entity + "，证据 " + p.evidenceCount + " 篇）");
          parts.push("");
          parts.push(p.body);
          parts.push("");
          if (confirm) {
            try {
              // 走与 memory_write 完全相同的写入链：planMemoryWrite 负责校验+构造，
              // commitMemoryWrite 负责落盘+同步索引/触发表（避免两套逻辑漂移）。
              var wp = await planMemoryWrite({
                name: p.name,
                description: p.description,
                type: p.type,
                kind: p.kind,
                tier: p.tier,
                body: p.body,
              });
              if (wp.errors && wp.errors.length) {
                parts.push("❌ 校验失败：" + wp.errors.join("；"));
              } else {
                var r = await commitMemoryWrite(wp);
                if (r && r.ok) {
                  written.push(p.name);
                  parts.push("✅ 已写入 `" + p.name + ".md`");
                } else {
                  parts.push("❌ 写入失败：" + ((r && r.error) || "未知"));
                }
              }
            } catch (e) {
              parts.push("❌ 写入异常：" + (e && e.message ? e.message : String(e)));
            }
          } else {
            parts.push("（dry-run：确认后传 `confirm: true` 落盘）");
          }
          parts.push("");
        }

        if (confirm) {
          parts.push("已写入 " + written.length + " 条：" + (written.join(", ") || "无"));
          if (written.length) parts.push("跑一次 `memory_health` 确认索引与触发表同步。");
        }
        return parts.join("\n");
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.19 工具：memory_consolidate
  //
  // 把 digest 变成「可落盘的周记提案」。默认 dry-run：只返回正文与 memory_write 参数；
  // confirm:true 才走与 memory_write 同一条写入链。摘要永远标注自己不是独立事实源。

  ctx.effect(function () {
    var dispose = ctx.tools.register({
      name: "memory_consolidate",
      description:
        "把某段时间的 memory_digest 结果整理成一篇带来源链的周记提案。" +
        "默认 dry-run，只返回正文与可直接交给 memory_write 的参数；confirm: true 才落盘。" +
        "摘要会明确标注「抽取式、非独立事实源」，避免摘要污染原始记忆。",
      parameters: {
        type: "object",
        properties: {
          days: { type: "number", description: "回看几天，默认 7，范围 1–90。" },
          from: { type: "string", description: "起始日期 YYYY-MM-DD；不传则按 days 从库内最新日期倒推。" },
          to: { type: "string", description: "结束日期 YYYY-MM-DD；不传则用库内最新日期。" },
          entity: { type: "string", description: "只保留含该代码/关键词的句子（可选）。" },
          limit: { type: "number", description: "最多收录几条事实句，默认 30，上限 200。" },
          confirm: { type: "boolean", description: "true 才真正写入；默认 false 只预览。" },
          overwrite: { type: "boolean", description: "同名周记已存在时允许覆盖；默认 false。" },
          force: { type: "boolean", description: "质量分低于 60 时仍强制落盘；默认 false。" },
        },
      },
      output: textOutput(),
      execute: async function (args) {
        var st = await loadStore(false);
        if (st.missing) return missingLibraryMessage();

        // 增量巩固：已有周记覆盖的日期不再重复收录（文件名即覆盖范围）。
        var existing = [];
        for (var f of st.fileSet) {
          var em = String(f).match(/^digest-(\d{4}-\d{2}-\d{2})(?:-to-(\d{4}-\d{2}-\d{2}))?\.md$/);
          if (em) existing.push({ file: f, from: em[1], to: em[2] || em[1] });
        }
        existing.sort(function (a, b) { return a.from < b.from ? -1 : 1; });

        // overwrite:true 时重新生成「最近一篇」周记的原始范围，而不是另起一个更大范围的新文件。
        var overwrite = args && args.overwrite === true;
        var regenerate = overwrite && existing.length ? existing[existing.length - 1] : null;

        var d = buildDigest(st.docs, st.metaByFile, {
          days: clampInt(args && args.days, 1, 90, 7),
          from: regenerate ? regenerate.from : strOf(args && args.from),
          to: regenerate ? regenerate.to : strOf(args && args.to),
          entity: strOf(args && args.entity),
          limit: clampInt(args && args.limit, 1, 200, 30),
          exclude: regenerate ? [] : existing,
        });
        if (!d.items.length) {
          if (d.excludedDates.length) {
            return (
              "## memory_consolidate\n\n" +
              "范围内可整理的日期已被现有周记覆盖（" +
              d.excludedDates.join("、") +
              "），未生成重复周记。\n\n" +
              "若这些日期有新增日志，请用 `overwrite: true` 重新生成对应周记：" +
              existing.map(function (x) { return "`" + x.file + "`"; }).join("、")
            );
          }
          return "## memory_consolidate\n\n范围内没有可整理的事实句，未生成提案。";
        }

        if (args && args.confirm === true && d.quality.score < 60 && args.force !== true) {
          return (
            "## memory_consolidate：质量不足，未写入\n\n" +
            "质量 " + d.quality.grade + "（" + d.quality.score + "/100），低于自动落盘阈值 60。\n" +
            "覆盖 " + d.quality.coverage + "%、密度 " + d.quality.density + "%、多样性 " +
            d.quality.diversity + "%、来源完整 " + d.quality.provenance + "%。\n\n" +
            "建议先补日志，或确认内容可接受后传 `force: true`。"
          );
        }

        var itemDates = d.items.map(function (x) { return x.date; }).sort();
        var coverFrom = itemDates[0];
        var coverTo = itemDates[itemDates.length - 1];
        var name = "digest-" + coverFrom + (coverTo !== coverFrom ? "-to-" + coverTo : "");
        if (regenerate) {
          name = String(regenerate.file).replace(/\.md$/i, "");
          coverFrom = regenerate.from;
          coverTo = regenerate.to;
        }
        var desc =
          coverFrom + " 至 " + coverTo + " 的抽取式周记（" + d.docCount + " 篇 / " + d.items.length + " 条，含来源）";
        if (desc.length > 200) desc = desc.slice(0, 197) + "...";

        var bodyLines = [];
        bodyLines.push("> 抽取式摘要：以下句子按原文抽取，未改写、未合并。本文不是独立事实源，引用具体数字前回来源日志核对。");
        if (d.excludedDates.length) {
          bodyLines.push("");
          bodyLines.push(
            "> 增量说明：" +
              existing.map(function (x) { return "`" + x.file + "`"; }).join("、") +
              " 已覆盖 " +
              d.excludedDates[0] +
              " 至 " +
              d.excludedDates[d.excludedDates.length - 1] +
              "，本篇只收录未覆盖日期，避免重复。"
          );
        }
        bodyLines.push("");
        bodyLines.push("## 范围");
        bodyLines.push("");
        bodyLines.push(d.from + " → " + d.to + "，覆盖 " + d.docCount + " 篇 / " + d.items.length + " 条事实句。");
        bodyLines.push("");
        bodyLines.push(
          "质量：" + d.quality.grade + "（" + d.quality.score + "/100；覆盖 " + d.quality.coverage +
            "%、密度 " + d.quality.density + "%、多样性 " + d.quality.diversity + "%、来源完整 " +
            d.quality.provenance + "%）"
        );
        if (d.topCodes.length) {
          bodyLines.push("");
          bodyLines.push("高频代码：" + d.topCodes.map(function (c) { return c.code + "（" + c.count + "）"; }).join("、"));
        }
        bodyLines.push("");
        bodyLines.push("## 逐日事实");
        var lastDate = "";
        for (var i = 0; i < d.items.length; i++) {
          var it = d.items[i];
          if (it.date !== lastDate) {
            lastDate = it.date;
            bodyLines.push("");
            bodyLines.push("### " + it.date);
          }
          bodyLines.push("- " + truncate(it.sentence, 300) + "（`" + it.doc + "`）");
        }
        bodyLines.push("");
        bodyLines.push("## 来源");
        var seenDoc = new Set();
        for (var j = 0; j < d.items.length; j++) {
          var src = d.items[j].doc;
          if (seenDoc.has(src)) continue;
          seenDoc.add(src);
          var stem = String(src).replace(/\.md$/i, "");
          if (/^[A-Za-z0-9._-]+$/.test(stem)) bodyLines.push("- [[" + stem + "]]");
          else bodyLines.push("- `" + src + "`");
        }
        bodyLines.push("");
        var body = bodyLines.join("\n");

        var sourceHashParts = [];
        var seenSrc = new Set();
        var docById = new Map();
        for (var d0 = 0; d0 < st.docs.length; d0++) docById.set(st.docs[d0].id, st.docs[d0]);
        for (var sh = 0; sh < d.items.length; sh++) {
          var sdi = d.items[sh].doc;
          if (seenSrc.has(sdi)) continue;
          seenSrc.add(sdi);
          var sdDoc = docById.get(sdi) || null;
          sourceHashParts.push(sdi + "=" + hashBody(sdDoc ? sdDoc.body : ""));
        }

        var writeArgs = {
          name: name,
          description: desc,
          body: body,
          type: "project",
          kind: "episodic",
          tier: "on-demand",
          trigger: "当需要回顾 " + d.from + " 至 " + d.to + " 发生了什么时",
          digestQuality: d.quality.grade + "/" + d.quality.score,
          digestSourceHash: sourceHashParts.join(";"),
          overwrite: args && args.overwrite === true,
        };

        if (!(args && args.confirm === true)) {
          var preview = [];
          preview.push("## memory_consolidate：dry-run 预览（**未写任何文件**）");
          preview.push("");
          preview.push("目标：`" + name + ".md`（" + desc + "）");
          preview.push("");
          preview.push("### 将写入的正文");
          preview.push("```markdown");
          preview.push(body);
          preview.push("```");
          preview.push("");
          preview.push("### 可直接交给 memory_write 的参数");
          preview.push("```json");
          preview.push(JSON.stringify(writeArgs, null, 2));
          preview.push("```");
          preview.push("");
          preview.push("确认无误后，用同样参数再调一次并传 `confirm: true`；或把上面的参数交给 `memory_write`。");
          return preview.join("\n");
        }

        var plan = await planMemoryWrite(writeArgs);
        if (plan.errors.length) {
          var errs = ["## memory_consolidate：校验失败，未写入", ""];
          for (var e = 0; e < plan.errors.length; e++) errs.push("- ✗ " + plan.errors[e]);
          return errs.join("\n");
        }
        var committed = await commitMemoryWrite(plan);
        if (!committed.ok) {
          return "## memory_consolidate：写入失败\n\n" + committed.error + "\n\n（已写入：" + committed.written.join(", ") + "）";
        }
        return (
          "## memory_consolidate：已写入\n\n" +
          committed.written.join("、") +
          "\n\n下一步：`memory_health` 确认索引与触发行仍合规；需要同步上游时跑 `memory-hub-sync --push-upstream --apply`。"
        );
      },
    });
    return function () {
      if (typeof dispose === "function") dispose();
    };
  });

  // ------------------------------------------------------------ 2.20 预热

  void loadStore(true).catch(function () {});
  void refreshHealthNote().catch(function () {});

  try {
    if (ctx.logger && typeof ctx.logger.info === "function") {
      ctx.logger.info("dsh-memory-hub 已挂载；记忆库 = " + String(memoryDir()));
    }
  } catch (e) {
    /* 日志绝不能阻断激活 */
  }
}

export { name, inject, apply, Config, summarizeSyncJson, parseSyncJson, compactSyncJson };
