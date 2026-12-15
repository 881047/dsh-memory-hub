---
name: write-bat-byte-safety
description: write bat 文件时反斜杠会被转义吞掉，必须按字节写或用替换符。
metadata:
  type: reference
  kind: semantic
  tier: on-demand
  lastVerified: 2026-01-01
  reviewAfter: 2027-01-01
  sources: [dsh]
  sourceFiles: []
  contentHash: 562181770a485563
  hubVersion: 1
---
## 生成 .bat 的字节安全

- 直接写 `C:\Users\...` 会被当转义吃掉。**按字节写文件**，别用字符串转义。
- 或者把反斜杠写成 `\\`，但更容易错；推荐按字节写（`Buffer` / `fs.writeFileSync`）。
- 文件要比对字节数：写出来的长度不对就说明被吃了。
