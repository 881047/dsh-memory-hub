// test-source-kind-behavior.mjs — 真插件行为测试：系统注入消息不触发检索、不清空 L1
//
// 用 fake-ctx（lib/fake-ctx.mjs）加载真插件，往 handler 里 emit 两种消息：
//   1) source.kind='user' 的消息 → 应该算出 L1
//   2) source.kind='subagent-settled' / 'goal' / 'schedule' 的消息 → 不应改 L1、不应触发检索
//
// 断言不用「数调用次数」（不好拦），而是用**可观测输出**：
//   · emit 系统消息后，context.text() 仍然等于用户消息那次算出的 L1（没被覆盖）
//   · emit 系统消息（且此前没有 user 消息）后，context.text() 为空（没触发检索）
//
// 用法：node test-source-kind-behavior.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeCtx } from './lib/fake-ctx.mjs'
import { detectRealDir } from './lib/test-paths.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REAL_DIR = detectRealDir()

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const plugin = await import('file:///' + path.join(HERE, 'lib', 'index.js').replace(/\\/g, '/'))

function emitAll(handlers, event, payload) {
  const list = handlers.get(event) || []
  for (const h of list) h(payload)
}

const { ctx, handlers, contexts } = makeCtx()
plugin.apply(ctx, {
  memoryDir: REAL_DIR,
  checkScriptDir: '',
  syncScript: '',
  enableUsageTracking: false, // 不写真实 .memory-usage.json
})
const ctxText = () => (contexts[0] && typeof contexts[0].text === 'function' ? contexts[0].text({}) : '')

await sleep(1200) // 让 loadStore 预热

const probe = fs.readdirSync(REAL_DIR).filter((n) => n.endsWith('.md') && n !== 'MEMORY.md' && !n.startsWith('.'))[0]

console.log('\n== 1. 无用户消息时：系统注入消息不应产生 L1 ==')
check('初始 L1 为空', ctxText().trim() === '', JSON.stringify(ctxText().slice(0, 80)))

const sysKinds = ['subagent-settled', 'goal', 'tool-goal', 'tool-jobs', 'user-approval', 'agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'ptc-mode']
const sysTexts = {
  'subagent-settled': 'Background subagent audit-mcp finished and will do no further work unless you send it more.Its closing message: 审计完成。',
  goal: '<goal_round> Objective: "对 <workspace> 完成最终审查所发现缺陷的修复：1) 修 audit_prompts.py 的 PATH_RE 失明"',
  'tool-goal': '<goal_complete> Objective: "对 <workspace> 完成最终审查"',
  'tool-jobs': 'background job pwsh-1234 finished: exit 0 output ...',
  'user-approval': 'The user changed the approval policy from "ask" to "never"',
  'agent-instructions': '<system-reminder> The following workspace instructions may be relevant... </system-reminder>',
  'runtime-context': 'Current working directory: "C:\\\\work\\\\demo". Current DSH file policy... 记忆命中（按当前请求检索）...',
  'skill-catalog': '<available_skills> - memory: 维护用户级长期记忆库 ...',
  'time-context': 'Current time: 2026-12-15T12:15:33+08:00',
  'ptc-mode': 'ptc mode enabled',
}

for (const k of sysKinds) {
  emitAll(handlers, 'agent/inbox/claimed', {
    agent: { id: 'sess-sys' },
    turn: 1,
    message: { role: 'user', content: [{ type: 'text', text: sysTexts[k] || 'system notice' }], source: { kind: k } },
  })
}
await sleep(1500)
check('系统消息（10 种 kind）都没产生 L1', ctxText().trim() === '', JSON.stringify(ctxText().slice(0, 100)))

console.log('\n== 1b. 有任务内容的非-user kind 仍应触发检索（schedule / agent-message）==')
const taskKinds = ['schedule', 'agent-message', 'team-message']
for (const k of taskKinds) {
  emitAll(handlers, 'agent/inbox/claimed', {
    agent: { id: 'sess-task-' + k },
    turn: 1,
    message: { role: 'user', content: [{ type: 'text', text: probe.replace(/\.md$/, '') + ' 里记录的 ' + probe }], source: { kind: k } },
  })
}
await sleep(1500)
check('schedule/agent-message/team-message 触发了 L1', ctxText().length > 20, `len=${ctxText().length}`)
// 清掉（后面的测试用 sess-user 说话；lastActiveKey 现在是别的 key，重设即可）
emitAll(handlers, 'agent/inbox/claimed', {
  agent: { id: 'sess-user' },
  turn: 0,
  message: { role: 'user', content: [{ type: 'text', text: probe.replace(/\.md$/, '') + ' 相关的记忆里说了什么' }], source: { kind: 'user' } },
})
await sleep(1500)

console.log('\n== 2. 用户消息 → 有 L1 ==')
emitAll(handlers, 'agent/inbox/claimed', {
  agent: { id: 'sess-user' },
  turn: 1,
  message: { role: 'user', content: [{ type: 'text', text: probe.replace(/\.md$/, '') + ' 相关的记忆里说了什么' }], source: { kind: 'user' } },
})
await sleep(1500)
const afterUser = ctxText()
check('用户消息触发了 L1', afterUser.length > 20, `len=${afterUser.length}`)
check('L1 含索引行', /\]\([A-Za-z0-9._-]+\.md\)/.test(afterUser), afterUser.split('\n').slice(0, 3).join(' | '))

console.log('\n== 3. 用户消息之后来系统消息 → L1 不被覆盖 ==')
for (const k of sysKinds) {
  emitAll(handlers, 'agent/inbox/claimed', {
    agent: { id: 'sess-user' },
    turn: 2,
    message: { role: 'user', content: [{ type: 'text', text: sysTexts[k] || 'system notice' }], source: { kind: k } },
  })
}
await sleep(1500)
check('L1 仍是用户消息那批（未被系统消息覆盖）', ctxText() === afterUser)
check('L1 非空', ctxText().length > 20)

console.log('\n== 4. 老式消息（无 source 字段）仍按用户消息处理 ==')
emitAll(handlers, 'agent/inbox/claimed', {
  agent: { id: 'sess-legacy' },
  turn: 1,
  message: { role: 'user', content: [{ type: 'text', text: '关于 ' + probe.replace(/\.md$/, '') + ' 的记录' }] },
})
await sleep(1500)
check('无 source 的消息仍能触发 L1（兜底）', ctxText().length > 20, `len=${ctxText().length}`)

console.log('\n' + '='.repeat(56))
console.log(fail === 0 ? `全部通过：system-message 行为级过滤（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
fs.rmSync // noop
process.exit(fail === 0 ? 0 : 1)
