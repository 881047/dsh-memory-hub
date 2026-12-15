#!/usr/bin/env node
/**
 * make-demo-hub.mjs — 生成一个**合成**示例记忆库（`examples/demo-hub/`）
 *
 * 为什么需要：测试与基准原本跑在作者的真实记忆库上。开源版不能带真实库
 * （那里面有个人数据）——但完全没数据，测试就跑不了。
 * 所以这里用**虚构主题**（记忆系统本身的设计笔记）造一个 12 篇的 demo 库：
 * 它能覆盖 12 条 lane / 四道闸门 / KU 更新 / 多跳 / 拒答 / 缩写别名。
 *
 * 全部内容为示例，不含任何真实记忆。
 *
 * 用法：
 *   node examples/make-demo-hub.mjs            # 生成 ./examples/demo-hub
 *   DSH_MEMORY_HUB_DIR=./examples/demo-hub npm test
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, 'demo-hub')

function hash(s) {
  return createHash('sha256').update(s).digest('hex').slice(0, 16)
}

/** 12 篇合成记忆：主题=记忆系统自己的设计（不来自任何真实用户）。 */
const DOCS = [
  {
    name: 'feedback-memory-sync-goes-to-global-store',
    type: 'feedback',
    title: '全局库才是唯一落点',
    desc: '用户确认：记忆写入统一全局库，不要按项目建第二个库。',
    trigger: '当要决定记忆写在哪里时',
    body: [
      '## 结论',
      '',
      '- 用户确认：**所有跨任务的长期记忆都落到全局统一库**，不按项目各自建库。',
      '- 按项目建库会让检索面碎片化，也容易在切换 workspace 后丢上下文。',
      '',
      '## 理由',
      '',
      '1. 一个统一的 `MEMORY.md` 索引才能做全局检索；',
      '2. 项目级的短期上下文可以留在会话里，长期沉淀只入全局库。',
      '',
      '## 反例',
      '',
      '上次有人问了「记忆要落在哪个库」之后又提议 per-project store —— 已被否掉。',
    ].join('\n'),
  },
  {
    name: 'git-object-loss-defense',
    type: 'discipline',
    title: 'git 对象丢失的防御',
    desc: '防止 git 对象丢失：reflog 还在时立刻 gc，push 前做 fsck。',
    trigger: '当改 git 提交、rebase 或丢失 commit 前',
    body: [
      '## git 悬空对象的兜底',
      '',
      '- 不要对未推送的提交做 `git reset --hard`；先打临时 tag。',
      '- `git reflog expire --expire=now --all && git gc --prune=now` 会永久删掉悬空对象 —— 别在没备份时跑。',
      '- 写完先 `git fsck --lost-found` 看有没有 dangling commit，再推送。',
      '- 对象丢失以后：`git reflog` 还找得到就 `git reset --hard <sha>`；找不回就找备份仓库。',
    ].join('\n'),
  },
  {
    name: 'write-bat-byte-safety',
    type: 'reference',
    title: '写 bat 文件时路径会被吃掉',
    desc: 'write bat 文件时反斜杠会被转义吞掉，必须按字节写或用替换符。',
    trigger: '当要生成 .bat/.cmd 批处理文件时',
    body: [
      '## 生成 .bat 的字节安全',
      '',
      '- 直接写 `C:\\Users\\...` 会被当转义吃掉。**按字节写文件**，别用字符串转义。',
      '- 或者把反斜杠写成 `\\\\`，但更容易错；推荐按字节写（`Buffer` / `fs.writeFileSync`）。',
      '- 文件要比对字节数：写出来的长度不对就说明被吃了。',
    ].join('\n'),
  },
  {
    name: 'win-scheduled-tasks-silent',
    type: 'reference',
    title: 'Windows 计划任务无窗运行',
    desc: 'Windows 计划任务弹窗的静默办法：用 SYSTEM 账号或用隐藏窗口包装器启动。',
    trigger: '当要创建 Windows 计划任务且不想弹窗时',
    body: [
      '## Windows 计划任务无窗运行',
      '',
      '- 计划任务在用户会话里启动控制台程序会弹黑窗；改以 SYSTEM 身份跑就没有窗口，实现静默。',
      '- 必须在当前用户桌面跑时：用看起来像 VBScript 的隐藏窗口包装器（`WScript.Shell` 的 Run 带 0 参数）—— 现在很多策略会拦。',
      '- 最稳的是写一个轻量可执行包装器，`CreateProcess` 时传 `CREATE_NO_WINDOW`。',
    ].join('\n'),
  },
  {
    name: 'feedback-no-hardcoded-paths',
    type: 'feedback',
    title: '不要写死绝对路径',
    desc: '用户要求：不要写死绝对路径；路径解析要跟着实际库位置走。',
    trigger: '当要硬编码磁盘路径或写死库位置时',
    body: [
      '## 路径解析链',
      '',
      '- 绝对路径一写死，换盘/换机器就静默失效。',
      '- **按解析链拼路径**：环境变量 → 探测已知位置 → 回退，并且打印实际解析到了哪里。',
      '- 硬编码的路径要能反查来源：写进解析器，不要散在代码里。',
    ].join('\n'),
  },
  {
    name: 'feedback-atomic-write-breaks-symlinks',
    type: 'feedback',
    title: '原子写要保留 symlink',
    desc: '原子写（tmp+rename）会把 symlink 替换成普通文件；要写到链接目标。',
    trigger: '当用临时文件+重命名做原子写、目标可能是 symlink 时',
    body: [
      '## 原子写 + symlink 的坑',
      '',
      '- `rename` 到 symlink 的路径会把**链接本身替换成普通文件**，真实目标没变——看起来写成功了，实际另一处读的是旧内容。',
      '- 做法：解析 symlink 的真实目标，先写临时文件，再 rename 到目标；或直接写目标文件。',
      '- 写完用「读回来的内容 hash」验证，不要只看写入返回值。',
    ].join('\n'),
  },
  {
    name: 'example-style-guide',
    type: 'discipline',
    title: '写作口径：结论先行',
    desc: '写作口径：结论先行，给数字要带单位与口径。',
    trigger: '当要写报告、文档、长回答时',
    body: [
      '## 结论先行',
      '',
      '任何长回答第一段就应给出结论；后面的段落只做支撑。',
      '给数字时带上单位和口径（「82 篇」是真库快照，不是承诺）。',
      '',
      '## 不要编',
      '',
      '- 不确定的数字说不知道，不要编。',
      '- 引用旧结论前先现场核对：日期、commit 都是「当时为真」。',
      '',
      '## 长度',
      '',
      ...Array.from({ length: 260 }, (_, i) => `- 示例条款 ${i + 1}: 写清楚对象、动作、结果，并给出可验证的判据与反例。`),
    ].join('\n'),
  },
  {
    name: 'example-update-metric',
    type: 'project',
    title: '一个会变的指标',
    desc: '示例指标：阈值从 12 变成 20 了，以最新一次记录为准。',
    trigger: '当要查示例指标的最新值时',
    body: [
      '## 指标记录',
      '',
      '- 阈值：12（初版）',
      '- 阈值：20（最新一次记录）',
      '',
      '阈值 从 12 变成 20 了；以最新一次记录为准。',
    ].join('\n'),
  },
  {
    name: 'example-two-hop-a',
    type: 'project',
    title: '多跳示例 A',
    desc: '示例：AlphaToken 与 beta 流程有关。',
    trigger: '当要查 AlphaToken 相关记录时',
    body: ['## AlphaToken', '', '- **AlphaToken** 是示例里唯一的稀有名词，只在少数几篇出现。', '- 它和 [[example-two-hop-b]] 有关。'].join('\n'),
  },
  {
    name: 'example-two-hop-b',
    type: 'project',
    title: '多跳示例 B',
    desc: '示例：AlphaToken 的配套流程在 B 篇。',
    trigger: '当要查 AlphaToken 配套流程时',
    body: ['## 配套流程', '', '- AlphaToken 的配套流程写在 B 篇。', '- 常见误用：把 AlphaToken 写成 alpha token（两词）。'].join('\n'),
  },
  {
    name: 'example-lexical-note',
    type: 'reference',
    title: '词法近似示例',
    desc: '示例：LexicalNote 是 ASCII 标识符，区分大小写。',
    trigger: '当要查 LexicalNote 时',
    body: ['## LexicalNote', '', '- `LexicalNote` 是驼峰标识符，大小写敏感。', '- 同名的全小写 `lexicalnote` 不算命中。'].join('\n'),
  },
  {
    name: 'example-abstain-guard',
    type: 'reference',
    title: '拒答屏障示例',
    desc: '示例：库里没有的东西要明确说没有（拒答）。',
    trigger: '当查询明显没有对应记忆时',
    body: ['## 拒答', '', '- 命中 ≠ 权威：宁可不命中，也不要给一堆看似相关的噪声。', '- 通用词（「今天」「怎么」）不算证据。'].join('\n'),
  },
]

function fmField(v) {
  const s = String(v).replace(/\r?\n/g, ' ').trim()
  if (/^[-?:,[\]{}#&*!|>'"%@`\s]/.test(s) || /:\s/.test(s) || /#/.test(s) || /"/.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
  }
  return s
}

if (!fs.existsSync(OUT)) fs.mkdirSync(OUT, { recursive: true })

// 索引的 5 节结构必须与 lib/index.js 的 TYPE_SECTIONS 一致 —— 否则 memory_write
// 找不到「## 二、按仓库」这种节，会把新行插错位置（test-write-invariants 会验）。
const TYPE_SECTIONS = [
  ['## 一、通用工程纪律（命中即必读）', ['discipline']],
  ['## 二、按仓库（命中路径即必读）', ['project']],
  ['## 三、按工作方式（用户偏好，命中即必读）', ['user', 'feedback']],
  ['## 四、Reference（去哪找东西）', ['reference']],
  ['## 五、Profile（用户画像，按需注入）', ['profile']],
]
const SECTION_OF = new Map()
for (const [heading, types] of TYPE_SECTIONS) for (const t of types) SECTION_OF.set(t, heading)

const idxLines = ['# Memory index', '', '> 合成示例库 — 由 examples/make-demo-hub.mjs 生成（非真实数据）。', '']
const trigLines = ['# 触发表（路由契约）', '', '| 文件 | 什么时候必须先读 |', '| --- | --- |']

const bySection = new Map(TYPE_SECTIONS.map(([h]) => [h, []]))
for (const d of DOCS) {
  const file = d.name + '.md'
  const today = '2026-01-01'
  const body = d.body.trim() + '\n'
  const fm = [
    '---',
    `name: ${d.name}`,
    `description: ${fmField(d.desc)}`,
    'metadata:',
    `  type: ${d.type}`,
    `  kind: ${d.type === 'project' ? 'episodic' : 'semantic'}`,
    `  tier: ${d.type === 'feedback' || d.type === 'discipline' ? 'resident' : 'on-demand'}`,
    `  lastVerified: ${today}`,
    '  reviewAfter: 2027-01-01',
    '  sources: [dsh]',
    '  sourceFiles: []',
    `  contentHash: ${hash(body)}`,
    '  hubVersion: 1',
    '---',
    '',
  ].join('\n')
  fs.writeFileSync(path.join(OUT, file), fm + body, 'utf8')
  const line = `- [${d.title}](${file}) — ${d.desc}${d.type === 'project' ? '' : `（${d.trigger}）`}`
  bySection.get(SECTION_OF.get(d.type) || TYPE_SECTIONS[3][0]).push(line)
  trigLines.push(`| \`${file}\` | ${d.trigger} |`)
}
for (const [heading] of TYPE_SECTIONS) {
  const list = bySection.get(heading)
  if (!list.length) continue
  idxLines.push(heading, ...list.sort(), '')
}

fs.writeFileSync(path.join(OUT, 'MEMORY.md'), idxLines.join('\n') + '\n', 'utf8')
fs.writeFileSync(path.join(OUT, '.triggers.md'), trigLines.join('\n') + '\n', 'utf8')
// ⚠ 不要把说明写在 demo-hub/README.md —— 那会被当成一篇正文（memory-check 的规则是
// 「除了 MEMORY.md 一切都是正文」），测试会报「首行不是 ---」「索引漏收」。说明放 examples/README-demo-hub.md。
console.log(`demo hub written → ${OUT} (${DOCS.length} docs). 说明见 examples/README-demo-hub.md`)
