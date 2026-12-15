/**
 * test-paths.mjs — 测试专用的真实库位置解析（**不硬编码**）
 *
 * 为什么单独抽出来：
 *   四个测试文件（test-plugin / test-acceptance-superset / test-write-invariants /
 *   test-usage-tracking）原来各自写 `path.join(os.homedir(), ".dsh", "memory")`。
 *   2026-10-17 把库迁到 `agent-memory\dsh` 之后，`~/.dsh/memory` 只剩一个 junction，
 *   于是这些测试测的是「junction 还能不能用」而不是「库本身对不对」——
 *   一旦 junction 断掉，四个测试会一起红，而真正的原因（路径布局变了）看不出来。
 *
 * 口径与 `lib/index.js` 的 `memoryDir()` 保持一致，但**故意独立实现**：
 * 测试不能 import 被测代码来定位被测对象，否则定位错了测试也发现不了。
 *
 * 解析顺序：
 *   1. `$DSH_MEMORY_HUB_DIR`（临时换库 / CI）
 *   2. 找 `<盘>\agent-memory\dsh`：本文件所在盘 → cwd 盘 → 其它盘符（仅 Windows）
 *   3. 老位置回退 `~/.dsh/memory`（junction 或真目录都算）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 返回真实库目录（可能是 junction，也可能是真目录）。 */
export function detectRealDir() {
  const env = (process.env.DSH_MEMORY_HUB_DIR || "").trim();
  if (env && fs.existsSync(env)) return env;

  const drives = [];
  const push = (d) => {
    if (d && !drives.includes(d)) drives.push(d);
  };
  push(path.parse(path.resolve(HERE)).root);
  push(path.parse(path.resolve(process.cwd())).root);
  if (process.platform === "win32") {
    for (let c = 65; c <= 90; c++) push(String.fromCharCode(c) + ":\\");
  }

  for (const d of drives) {
    const cand = path.join(d, "agent-memory", "dsh");
    if (isDir(cand)) return cand;
  }
  return path.join(os.homedir(), ".dsh", "memory");
}

/** 库所在盘的盘符（`D:` 形式，无尾斜杠）。用于拼「带绝对路径的查询」样本。 */
export function hubDrive(hubDir) {
  const r = path.parse(path.resolve(hubDir || detectRealDir())).root;
  return r.replace(/[\\/]+$/, "") || "C:";
}

/**
 * 路径类查询样本。
 *
 * 为什么用函数而不是常量：这条查询的意义是「带绝对路径的提问也能命中项目记忆」。
 * 写死 `D:\Final` 会让测试绑在某台机器的盘符上——换事后查询文本还是旧盘符，
 * 断言在测一个本机已不存在的路径。盘符从实际库位置推导，语义不变而可移植。
 */
/**
 * @param {string} [rest] 查询主体。省略时**从当前库真实内容自动挑选**。
 * @param {string} [hubDir]
 *
 * 2026-12-14 修正：原默认值是 `Final 里 fterm 的组合层收益判据`，而 `fterm`
 * 相关内容在 2026-12-10 的库清理中已不存在（全库 grep 0 命中，备份里也没有）。
 * 于是 test-plugin 的 L1 探测永远拿不到命中，报「L1 非空 / L1 注入了索引行」两项失败——
 * 那是**测试绑死过期语料**，不是检索回归。现在改为：默认从库里挑一篇真实存在的
 * 记忆标题作为查询主体，这样测试跟着数据走，库换了也不会假红。
 */
export function pathQuery(rest, hubDir) {
  const subject = rest || pickExistingSubject(hubDir);
  return `${hubDrive(hubDir)}\\${subject}`;
}

/** 从真实库挑一个**确实存在**的查询主体（优先取标题里最独特的词）。 */
export function pickExistingSubject(hubDir) {
  try {
    const dir = hubDir || detectRealDir();
    const names = fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".md") && n !== "MEMORY.md" && !n.startsWith("."))
      .map((n) => n.replace(/\.md$/, ""));
    if (!names.length) return "记忆库 检索";
    // 选一个「非副本、非派生」的代表性文件（副本以 d- / digest- 开头）
    const sample = names.find((n) => !/^(d-|digest-)/.test(n)) || names[0];
    return `${sample}`;
  } catch {
    return "记忆库 检索";
  }
}
