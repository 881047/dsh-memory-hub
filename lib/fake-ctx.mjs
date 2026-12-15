/**
 * fake-ctx.mjs — 离线测试用的假 Cordis ctx
 *
 * 为什么抽成共享模块：
 *   `test-plugin.mjs` 和 `cross-session-test.mjs` 都需要「不起真 Host 就能激活插件」。
 *   一开始 cross-session-test 自己写了个极简 ctx，只给了 `effect` / `systemPrompt` /
 *   `tools` / `on`，**漏了 `get("fs")` 和 `get("subprocess")`**。
 *   结果插件里 `getFs()` 返回 null，所有读写静默降级成「记忆库尚未初始化」——
 *   30 项断言里 10 项失败，看起来像产品坏了，其实是测试脚手架缺服务。
 *
 *   教训：假 ctx 必须**照真实契约补齐全部服务**，否则测的是「缺服务时的降级行为」，
 *   而不是「正常路径」。两个测试共用一份实现，避免再次分叉。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * 造一个假 ctx。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.failWrites]  让 writeText 抛错（测埋点/写入失败的降级）
 * @returns {{ctx: object, handlers: Map, sections: Array, contexts: Array, tools: Array, logs: Array, warns: Array, disposers: Array}}
 */
export function makeCtx(opts = {}) {
  const handlers = new Map();
  const sections = [];
  const contexts = [];
  const tools = [];
  const disposers = [];
  const logs = [];
  const warns = [];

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
        target: {
          targetKey: path.join(target.targetKey, d.name),
          displayPath: path.join(target.targetKey, d.name),
        },
      }));
    },
    async writeText(target, content, expected) {
      if (opts.failWrites) throw new Error("模拟写入失败（测试用）");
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
      section(o) {
        sections.push(o);
        return () => {};
      },
      context(o) {
        contexts.push(o);
        return () => {};
      },
    },
    tools: {
      register(def) {
        tools.push(def);
        return () => {};
      },
    },
    logger: {
      info(m) {
        logs.push(m);
      },
      warn(m) {
        warns.push(m);
      },
      error(m) {
        warns.push(m);
      },
    },
  };

  return { ctx, handlers, sections, contexts, tools, logs, warns, disposers };
}

/** 触发所有某事件的 handler。 */
export async function emit(handlers, event, payload) {
  const list = handlers.get(event) || [];
  for (const h of list) await h(payload);
}

/** 粗略 token 估算（CJK 1 字 = 1 token，其余 4 字符 = 1 token）。 */
export function estimateTokens(text) {
  const s = String(text || "");
  let cjk = 0;
  for (const ch of s) if (/[\u4e00-\u9fff]/.test(ch)) cjk++;
  return cjk + Math.ceil((s.length - cjk) / 4);
}
