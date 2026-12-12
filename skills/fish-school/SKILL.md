---
name: fish-school
description: 为多代理任务编写任务书，安排分层委派、稳定输入、墙钟和独立验收。需要具体字段示例时加载。
---

# 主控派工手册

先读可派角色的实际操作。只查角色时用 `fish_catalog({focus:"presets"})`。按任务效果选角，工人是否需要写文件由交付形式决定。

只读定位问题的任务书可以直接交付回执：

```json
{"fish":[{"preset":"fish-scout","name":"trace-input","contract_version":3,"request_key":"trace-input-v1","required_actions":["read","report"],"objective":"定位请求数据第一次被校验的位置","inputs":["src/ 下的请求入口"],"acceptance":["给出入口、校验函数及对应文件行号"],"deliverable":"短回执和已有代码引用","limits":{"wall_minutes":5}}]}
```

实现任务声明 `write` 和路径，验证命令声明 `exec`。相同重试键用于重放同一任务书。目标、角色或交付契约变化时用新键。下游要读稳定文件时，先等上游交回范围，再派发带 `depends_on` 和 `read_scope` 的任务。多个消费者可同时读同一份材料。只在需要排他使用非文件资源时填写 `exclusive_resources`。

负责人获得委派权后可以直接完成模块，也可以为独立产物派细节鱼。给出可用模板、最大子任务数、需求版本和整体验收方式。子任务写范围必须落在父范围内；工具调用与读图只做观测，不再划分额度。工人可以用 `fish_report` 保存阶段证据，负责人等子任务结束、集成并验证后再交最终回执。

## 任务书字段

- `invariants`：已经验收、这次修改不得破坏的项。审美任务必须至少写一条，例如“招牌完整可见”“天空暖带成立”“底座完整入镜”。
- `targets`：可优化但不许牺牲 invariants 的指标，例如“海面像素 ≥10%”“drawCalls ≤300”。
- `baseline`：修改前基线（截图路径、构建哈希或候选编号），供前后对比。
- `verification`：复跑验收的命令或脚本，例如 `npm run verify -- --assert-outside`。
- `acceptance`：逐条可判定的完成条件；能写数值、命令、图路径就不要写“看起来好”。
- `append_scope`：截图、日志、构建输出等多写者目录；只允许新建，不覆盖他人产物。
- `read_scope` 默认按快照读，不阻塞写者；只有“必须在任务结束前保持不变”的接口文件才用 `read_scope_mode:"lock"`。
- `candidate`（回执）：交付候选的构建哈希与文件哈希；审查和 `fish_accept` 绑定同一候选。
- `executor`：`auto`（默认）、`native` 或 `ptc`。复杂施工/审查/带委派任务可写 `ptc` 强制用 `run_code` 合并工具调用；只读侦察保持 `native`。
- 已结束任务补墙钟用 `fish_amend({task_id, limits})`，会默认重新打开；随后用 `fish_guide` 发送继续指令。`reopen:false` 只更新记录。

示例（审美修补）：

```json
{
  "preset": "fish-scene-builder",
  "contract_version": 3,
  "request_key": "reframe-v4",
  "required_actions": ["read", "write", "exec", "report"],
  "objective": "在招牌完整可见的前提下把海面可见面积提高到 10%",
  "read_scope": ["SPEC.md", "src/core/"],
  "write_scope": ["src/core/layout.js", ".shots/reframe/"],
  "invariants": ["招牌/玻璃/雨棚完整可见", "天空暖带成立", "底座四边完整入镜"],
  "targets": ["海面像素 ≥10%", "店面亮度比为其余几何的 1.2 倍以上"],
  "baseline": ".shots/perf/after-default.png",
  "verification": "node tools/shot.mjs --assert-outside --az 0",
  "acceptance": ["12 个方位全部 outside=false", "no-UI/console/moduleErrors 通过"],
  "limits": {"wall_minutes": 18}
}
```

## 等待与验收

- 等待用 `fish_crew({wait:true, until:"settled", focus:[...], timeout_ms:600000})` 等一批任务全部终态；或 `until:"milestone", coalesce_ms:3000` 只等终态/决策事件。
- 派发前先 `fish_deploy({dry_run:true, fish:[...]})` 预检冲突、能力、墙钟与作用域；通过后再正式派。
- 验收用 `fish_accept` 写 `pass/partial/fail/waived`，并绑定审查候选；`pass` 会拒绝已变化的候选。
- 修改/补墙钟用 `fish_amend`；对已结束任务用 `fish_guide` 续跑同一子会话；被覆盖的任务用 `fish_close` 收口。
- 审查者用 `fish_findings` 提交逐条判定，主控把阻断/重要发现转成返工任务。

监督时保留同一游标，重点任务用 `focus`。回执里的证据路径可供按需读取。审查者要看到实际候选版本、用户入口和验收条件。复验只覆盖变更影响的部分，最终结论标出未验证项。
