---
name: feedback-atomic-write-breaks-symlinks
description: 原子写（tmp+rename）会把 symlink 替换成普通文件；要写到链接目标。
metadata:
  type: feedback
  kind: semantic
  tier: resident
  lastVerified: 2026-01-01
  reviewAfter: 2027-01-01
  sources: [dsh]
  sourceFiles: []
  contentHash: c99baa91253bfe2d
  hubVersion: 1
---
## 原子写 + symlink 的坑

- `rename` 到 symlink 的路径会把**链接本身替换成普通文件**，真实目标没变——看起来写成功了，实际另一处读的是旧内容。
- 做法：解析 symlink 的真实目标，先写临时文件，再 rename 到目标；或直接写目标文件。
- 写完用「读回来的内容 hash」验证，不要只看写入返回值。
