# MCP 端到端测试（官方 SDK）

这一步**不能**用裸 stdio 断言替代：手写 JSON-RPC 能被解析，只证明"我发的我自己能读"，
不证明真实客户端可用。官方 SDK 会做协议版本协商、capabilities 校验、result schema 检查。

## 一次性准备

```powershell
mkdir D:\Temp\mcp-sdk-test; cd D:\Temp\mcp-sdk-test
'{ "name": "mcp-test", "type": "module" }' | Set-Content package.json
D:\nodejs\node-v24.19.0-win-x64\npm.cmd install @modelcontextprotocol/sdk
copy "<repo>\memory-upgrade\pkg\dsh-memory-hub\mcp\tests\mcp-client-e2e.mjs" .
node mcp-client-e2e.mjs
```

## 覆盖（24 项）

1. initialize 协商 + serverInfo
2. tools/list 与 8 个工具的 inputSchema
3. 只读工具实调（stats / search / recall / facts / procedures）
4. **写工具默认 dry-run 不落盘**（这条抓到过真实缺陷：MCP 侧原本直接写盘）
5. 并发 5 个查询不串味
6. 全过程库文件数不变（无污染）

## 已知结论（2026-12-14）

- 24/24 通过
- 修复前 `memory_write` 会在 MCP 侧直接落盘（与 DSH 插件契约不一致），已改为必须 `confirm: true`
