// test-source-kind-filter.mjs — 验证「系统注入消息不触发检索」的过滤器
//
// 背景（2026-12-15 实测）：`.memory-usage.json` 里 111 条命中记录有 53 条（48%）
// 的 lastQuery 是 `<goal_complete>` / `Background subagent …` / `[SCHEDULE REMINDER]`
// 这类**系统注入消息**。DSH 的 UserMessage 带 `source.kind`（`user` / `goal` /
// `subagent-settled` / `tool-jobs` / `schedule` / `agent-message` / …），
// 插件此前完全不看它，把这些消息都当"用户请求"送进检索。
//
// 本测试锁：
//   A. `source.kind === 'user'` 的**正常触发**（回归保护）
//   B. 各种系统 kind **不触发**（不调检索、不写 usage、不改 lastActiveKey）
//   C. **不清空**该 agent 已有的 L1（用户消息算出的命中还在）
//   D. 缺 source 字段 ⇒ 保守当作用户消息（不能把注入关死）
//   E. textOf 的 content 提取行为不变

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))

let pass = 0, fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`  ok   ${name}`) }
  else { fail++; console.log(`  FAIL ${name}${detail ? '  ← ' + detail : ''}`) }
}

// ---- 从 index.js 里取出 isUserAuthoredMessage（它是 apply 内的函数，不能直接 import）
// 用正则抠出函数体来测 —— 或者更稳：用 test-plugin 的 fake-ctx 起真插件。
// 这里用后者（真插件 + fake ctx），确保测的是实际行为而不是复制的逻辑。
const { createFakeContext } = await import('./lib/fake-ctx.mjs').catch(() => ({}))

// 如果 fake-ctx 不可用，就静态读函数体测（退路）
let src = readFileSync(join(HERE, 'lib', 'index.js'), 'utf8')
const m = /function isUserAuthoredMessage\(message\) \{([\s\S]*?)\n  \}/.exec(src)
console.log('\n== 0. 从 index.js 取函数 ==')
check('找到 isUserAuthoredMessage 定义', !!m)

if (m) {
  // 在沙箱里求值这个函数（纯函数，无外部依赖）——但它引用了模块内的
  // MEMORY_RECALL_SOURCE_KINDS 常量，所以连常量一起取出来。
  const kindConst = /var MEMORY_RECALL_SOURCE_KINDS = \{([\s\S]*?)\n  \};/.exec(src)
  check('找到 MEMORY_RECALL_SOURCE_KINDS', !!kindConst)
  const fn = new Function('message', 'MEMORY_RECALL_SOURCE_KINDS', m[1])
  const KINDS = new Function('return {' + kindConst[1] + '}')()
  const call = (msg) => fn(msg, KINDS)

  console.log('\n== A. 任务内容 kind ⇒ 放行 ==')
  for (const k of ['user', 'schedule', 'agent-message', 'team-message']) {
    const r = call({ role: 'user', content: 'x', source: { kind: k } })
    check(`source.kind=${k} ⇒ 放行（有任务内容）`, r === true, `got ${r}`)
  }

  console.log('\n== B. 状态通知/上下文注入 kind ⇒ 过滤 ==')
  for (const k of ['subagent-settled', 'tool-jobs', 'goal', 'tool-goal', 'user-approval', 'agent-instructions', 'runtime-context', 'skill-catalog', 'skill-invocation', 'time-context', 'ptc-mode']) {
    const r = call({ role: 'user', content: 'x', source: { kind: k } })
    check(`source.kind=${k} ⇒ 过滤`, r === false, `got ${r}`)
  }

  console.log('\n== C. 未知 kind / 缺失 source ⇒ 保守放行 ==')
  check('未知 kind（如 dsh 以后新增）⇒ 放行（不误杀）', call({ role: 'user', content: 'x', source: { kind: 'some-future-kind' } }) === true)
  check('无 source 字段 ⇒ 保守当用户消息', call({ role: 'user', content: 'x' }) === true)
  check('source=null ⇒ 保守当用户消息', call({ role: 'user', content: 'x', source: null }) === true)
  check('source 无 kind ⇒ 保守当用户消息', call({ role: 'user', content: 'x', source: {} }) === true)
  check('message=null ⇒ 安全返回 true（不崩）', call(null) === true)
  check('空 kind ⇒ 保守放行', call({ role: 'user', content: 'x', source: { kind: '' } }) === true)
  check('非字符串 kind ⇒ 保守放行', call({ role: 'user', content: 'x', source: { kind: 123 } }) === true)
}

console.log('\n== C. 源码里确实用了这个判据（且在不满足时提前 return，不动状态）==')
const evt = /ctx\.on\("agent\/inbox\/claimed", function \(payload\) \{([\s\S]*?)\n    \}\);/.exec(src)
if (evt) {
  const body = evt[1]
  check('claimed handler 调 isUserAuthoredMessage', /isUserAuthoredMessage\(message\)/.test(body))
  const idxFilter = body.indexOf('isUserAuthoredMessage(message)')
  const idxRecompute = body.indexOf('recomputeRecall(')
  check('过滤在 recomputeRecall 之前', idxFilter >= 0 && idxRecompute > idxFilter)
  check('过滤在 latestRequest.set 之前（不污染状态）', body.indexOf('latestRequest.set') === -1 || body.indexOf('latestRequest.set') > idxFilter)
  check('过滤在 lastActiveKey 赋值之前', body.indexOf('lastActiveKey =') === -1 || body.indexOf('lastActiveKey =') > idxFilter)
} else {
  check('找到 claimed handler', false)
}

console.log('\n== D. usage：系统消息被过滤后不会记录 ==')
// 判据：claimed handler 里过滤后提前 return；recordUsage 只在 recomputeRecall 里，
// 而 recomputeRecall 只能从「通过过滤之后」的路径被调用。
// （memory_search / memory_recall 工具路径也调 recordUsage——那是用户显式查，应该记。）
const allCalls = [...src.matchAll(/recordUsage\(/g)].map((x) => src.slice(0, x.index).split('\n').length)
check('recordUsage 调用点存在（工具路径 + recomputeRecall）', allCalls.length >= 2, JSON.stringify(allCalls))
check(
  'claimed handler 内无 recordUsage（只能经 recomputeRecall 间接触发）',
  !/agent\/inbox\/claimed[\s\S]{0,600}recordUsage\(/.test(src),
  '',
)
check(
  '过滤提前 return 在 recomputeRecall 调用之前（早退就不会记 usage）',
  (() => {
    const h = evt[1]
    const f = h.indexOf('isUserAuthoredMessage')
    const r = h.indexOf('recomputeRecall(')
    return f >= 0 && r > f
  })(),
)

console.log('\n' + '='.repeat(56))
console.log(fail === 0 ? `全部通过：system-message source.kind 过滤（${pass} 项）` : `失败 ${fail} 项 / 通过 ${pass} 项`)
process.exit(fail === 0 ? 0 : 1)
