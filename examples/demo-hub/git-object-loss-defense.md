---
name: git-object-loss-defense
description: 防止 git 对象丢失：reflog 还在时立刻 gc，push 前做 fsck。
metadata:
  type: discipline
  kind: semantic
  tier: resident
  lastVerified: 2026-01-01
  reviewAfter: 2027-01-01
  sources: [dsh]
  sourceFiles: []
  contentHash: 447be9863b12f653
  hubVersion: 1
---
## git 悬空对象的兜底

- 不要对未推送的提交做 `git reset --hard`；先打临时 tag。
- `git reflog expire --expire=now --all && git gc --prune=now` 会永久删掉悬空对象 —— 别在没备份时跑。
- 写完先 `git fsck --lost-found` 看有没有 dangling commit，再推送。
- 对象丢失以后：`git reflog` 还找得到就 `git reset --hard <sha>`；找不回就找备份仓库。
