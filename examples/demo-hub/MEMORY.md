# Memory index

> 合成示例库 — 由 examples/make-demo-hub.mjs 生成（非真实数据）。

## 一、通用工程纪律（命中即必读）
- [git 对象丢失的防御](git-object-loss-defense.md) — 防止 git 对象丢失：reflog 还在时立刻 gc，push 前做 fsck。（当改 git 提交、rebase 或丢失 commit 前）
- [写作口径：结论先行](example-style-guide.md) — 写作口径：结论先行，给数字要带单位与口径。（当要写报告、文档、长回答时）

## 二、按仓库（命中路径即必读）
- [一个会变的指标](example-update-metric.md) — 示例指标：阈值从 12 变成 20 了，以最新一次记录为准。
- [多跳示例 A](example-two-hop-a.md) — 示例：AlphaToken 与 beta 流程有关。
- [多跳示例 B](example-two-hop-b.md) — 示例：AlphaToken 的配套流程在 B 篇。

## 三、按工作方式（用户偏好，命中即必读）
- [不要写死绝对路径](feedback-no-hardcoded-paths.md) — 用户要求：不要写死绝对路径；路径解析要跟着实际库位置走。（当要硬编码磁盘路径或写死库位置时）
- [全局库才是唯一落点](feedback-memory-sync-goes-to-global-store.md) — 用户确认：记忆写入统一全局库，不要按项目建第二个库。（当要决定记忆写在哪里时）
- [原子写要保留 symlink](feedback-atomic-write-breaks-symlinks.md) — 原子写（tmp+rename）会把 symlink 替换成普通文件；要写到链接目标。（当用临时文件+重命名做原子写、目标可能是 symlink 时）

## 四、Reference（去哪找东西）
- [Windows 计划任务无窗运行](win-scheduled-tasks-silent.md) — Windows 计划任务弹窗的静默办法：用 SYSTEM 账户或用隐藏窗口包装器启动。（当要创建 Windows 计划任务且不想弹窗时）
- [写 bat 文件时路径会被吃掉](write-bat-byte-safety.md) — write bat 文件时反斜杠会被转义吞掉，必须按字节写或用替换符。（当要生成 .bat/.cmd 批处理文件时）
- [拒答屏障示例](example-abstain-guard.md) — 示例：库里没有的东西要明确说没有（拒答）。（当查询明显没有对应记忆时）
- [词法近似示例](example-lexical-note.md) — 示例：LexicalNote 是 ASCII 标识符，区分大小写。（当要查 LexicalNote 时）

