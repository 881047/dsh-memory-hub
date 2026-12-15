---
name: win-scheduled-tasks-silent
description: Windows 计划任务弹窗的静默办法：用 SYSTEM 账户或用隐藏窗口包装器启动。
metadata:
  type: reference
  kind: semantic
  tier: on-demand
  lastVerified: 2026-01-01
  reviewAfter: 2027-01-01
  sources: [dsh]
  sourceFiles: []
  contentHash: d5eccfdeffadaf37
  hubVersion: 1
---
## Windows 计划任务无窗运行

- 计划任务在用户会话里启动控制台程序会弹黑窗；改以 SYSTEM 身份跑就没有窗口，实现静默。
- 必须在当前用户桌面跑时：用看起来像 VBScript 的隐藏窗口包装器（`WScript.Shell` 的 Run 带 0 参数）—— 现在很多策略会拦。
- 最稳的是写一个轻量可执行包装器，`CreateProcess` 时传 `CREATE_NO_WINDOW`。
