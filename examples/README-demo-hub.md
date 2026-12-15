# Demo Hub（合成示例库）

由 `examples/make-demo-hub.mjs` 生成，**全部内容为虚构示例**，用于跑测试与基准。

- 12 篇合成记忆：含 1 个会变的指标（knowledge-update）、2 篇共享稀有实体（multi-hop）、
  1 个大小写敏感的标识符（实体匹配）、1 篇超长文（截断/大文档惩罚）
- 生成：`node examples/make-demo-hub.mjs`
- 使用：`$env:DSH_MEMORY_HUB_DIR = "<repo>/examples/demo-hub"` 然后跑测试
