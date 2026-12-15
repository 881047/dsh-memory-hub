---
name: feedback-memory-sync-goes-to-global-store
description: 用户确认：记忆写入统一全局库，不要按项目建第二个库。
metadata:
  type: feedback
  kind: semantic
  tier: resident
  lastVerified: 2026-01-01
  reviewAfter: 2027-01-01
  sources: [dsh]
  sourceFiles: []
  contentHash: c033cfc58d22ae74
  hubVersion: 1
---
## 结论

- 用户确认：**所有跨任务的长期记忆都落到全局统一库**，不按项目各自建库。
- 按项目建库会让检索面碎片化，也容易在切换 workspace 后丢上下文。

## 理由

1. 一个统一的 `MEMORY.md` 索引才能做全局检索；
2. 项目级的短期上下文可以留在会话里，长期沉淀只入全局库。

## 反例

上次有人问了「记忆要落在哪个库」之后又提议 per-project store —— 已被否掉。
