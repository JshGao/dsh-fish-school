---
name: fish-school
description: 为多代理任务编写任务书，安排分层委派、稳定输入、预算和独立验收。需要具体字段示例时加载。
---

# 主控派工手册

先读可派角色的实际操作。只查角色时用 `fish_catalog({focus:"presets"})`。按任务效果选角，工人是否需要写文件由交付形式决定。

只读定位问题的任务书可以直接交付回执：

```json
{"fish":[{"preset":"fish-scout","name":"trace-input","contract_version":3,"request_key":"trace-input-v1","required_actions":["read","report"],"objective":"定位请求数据第一次被校验的位置","inputs":["src/ 下的请求入口"],"acceptance":["给出入口、校验函数及对应文件行号"],"deliverable":"短回执和已有代码引用","limits":{"tool_calls":12,"wall_minutes":5}}]}
```

实现任务声明 `write` 和路径，验证命令声明 `exec`。相同重试键用于重放同一任务书。目标、角色或交付契约变化时用新键。下游要读稳定文件时，先等上游交回范围，再派发带 `depends_on` 和 `read_scope` 的任务。多个消费者可同时读同一份材料。只在需要排他使用非文件资源时填写 `exclusive_resources`。

负责人获得委派权后可以直接完成模块，也可以为独立产物派细节鱼。给出可用模板、最大子任务数、需求版本和整体验收方式。先扣掉已使用及已划拨额度，再给细节任务分配工具和读图额度。工人可以用 `fish_report` 保存阶段证据，负责人等子任务结束、集成并验证后再交最终回执。

监督时保留同一游标，重点任务用 `focus`。回执里的证据路径可供按需读取。审查者要看到实际候选版本、用户入口和验收条件。复验只覆盖变更影响的部分，最终结论标出未验证项。
