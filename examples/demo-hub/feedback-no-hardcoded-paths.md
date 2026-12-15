---
name: feedback-no-hardcoded-paths
description: 用户要求：不要写死绝对路径；路径解析要跟着实际库位置走。
metadata:
  type: feedback
  kind: semantic
  tier: resident
  lastVerified: 2026-01-01
  reviewAfter: 2027-01-01
  sources: [dsh]
  sourceFiles: []
  contentHash: 5243dca896d32b66
  hubVersion: 1
---
## 路径解析链

- 绝对路径一写死，换盘/换机器就静默失效。
- **按解析链拼路径**：环境变量 → 探测已知位置 → 回退，并且打印实际解析到了哪里。
- 硬编码的路径要能反查来源：写进解析器，不要散在代码里。
