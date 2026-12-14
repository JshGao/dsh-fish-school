# 鱼群战术 · 设计说明（v0.2 → v0.6）

本文记录 v0.2 的受管编排设计。v0.4 在其上补齐：语义事件等待（until/wake_on/coalesce_ms）、验收状态机（fish_accept/fish_findings/verdict）、任务续跑与补墙钟（fish_guide/fish_amend/fish_close）、候选哈希与交付门禁、快照读/追加写作用域、dry_run 预检、鱼群 preset 隔离与插件页只读预览。v0.5 增加：agent 作用域的同名中文工具克隆（实现复用官方工具）、persona `complete`/`includeRuntimeContext:false` 的系统提示词隔离、技能按需加载，以及按任务复杂度自动派生 PTC 变体（中文 `run_code` schema 与程序说明）。当前工具与任务书规则见 [项目说明](../README.md) 和 [工具目录](TOOL-CATALOG.zh.md)。

## 1. 问题

DSH 的 preset 机制是**静态组合**：一个会话在开始前选择一份 preset，运行中无法为「下一步子任务」换一套系统提示词与工具。而大任务恰恰需要：

- 上下文隔离：侦察读到的海量细节不该占满主控的注意力；
- 能力隔离：审查鱼不该有写权限，研究鱼才需要联网；
- 提示词专门化：施工鱼与审查鱼需要完全不同的行为规范；
- 并行：互不依赖的子任务同时推进。

v0.1 已经能动态建鱼并派发，但一次真实运行（16 条鱼、935 次工具调用、80 分钟）暴露了结构性问题：主控 90% 时间在等、关键路径单点 1 小时、预算字段没有约束力、回执是长文本、验收口径与用户需求不一致、侦察鱼实际写过文件。v0.2 针对这些问题引入**受管编排契约**。

## 2. 架构

```
用户
  │
  ▼
主控 preset: fish-commander（只读 + 调度工具）
  │  fish_plan / fish_catalog / fish_preset_* / fish_deploy / fish_crew
  │
  ├── Host 服务 fishSchool
  │     ├─ 规格存储      $DSH_HOME/fish-school/presets/*.json
  │     ├─ 任务台账      $DSH_HOME/fish-school/roots/<root>/ledger.json
  │     ├─ 完整回执      $DSH_HOME/fish-school/roots/<root>/receipts/*.json
  │     ├─ 工具守卫      tools/pre-execute（只读拦截、墙钟检查、写权转交）
  │     └─ 生命周期       subagent/start|end、session/event(usage)
  │
  └── 子代理（每个子任务一个 preset）
        fish-scout / fish-builder / fish-reviewer / fish-researcher / fish-module-lead / 动态 fish-*
        子代理侧工具：fish_report / fish_crew / fish_deploy（受管二级派工）

细节鱼（depth 2）← 模块负责人（depth 1）← 主控（depth 0）
```

三个关键决定：

### 2.1 主控「不亲自动手」是架构约束

主控 preset 只有只读与调度工具（`read`/`glob`/`grep`/`session_*`/`todo`/`ask_user`/`present`/fish 工具）。**没有** `write`/`edit`/`bash`/`web`。真实实现/命令都由子代理执行；想「自己动手更快」也没有工具可用。

注意：Web profile 里 base 的进程级工具行被 preset 接管（`dsh-web-app` 禁用了它们）；测试 profile 也需要同样的禁用，否则主控会同时持有宿主工具。

### 2.2 派发是受管契约，不是一次性调用

```
fish_deploy(fish[])
  ├─ 校验：preset 可用、写作用域冲突、需求引用可解析、委派授权
  ├─ 台账：createTask（task_id、父子、depth、cwd、scope、limits、delegation）
  ├─ 渲染任务书（v1 文本契约 / v2 需求引用 + limits + 结构化回执）
  ├─ startActivation(delivery: caller)
  └─ 异步收尾：消费 activation.result；有 fish_report 回执用回执状态，
     否则记 unreported 并附短诊断（绝不把"没有回执"当成完成）
```

主控通过 `fish_crew({ wait: true, until, wake_on, coalesce_ms, focus, since_revision })` 等语义事件，不再等任意修订号变化。**回执是短摘要**（≤200 字 + ≤3 引用），完整回执落盘，主控按需 `read`。这替代了 v0.1 的 `delivery: 'parent'` 长文本投递。

### 2.3 权限、墙钟、深度与看门狗是运行时强制

- **只读任务**：`write_scope` 为空时，`tools/pre-execute` 守卫拒绝 `write`/`edit`/`apply_patch`/`str_replace_editor`。
- **墙钟**：`limits.wall_minutes` 是唯一的任务运行时限；到期后拒绝新的工作调用并提示提交 `partial`。工具调用与读图只计数展示，不设任务额度。
- **看门狗**：后台定时扫描 running 任务；超过 `stallTimeoutMs`（默认 12 分钟）没有活动时写 `needs`/`stalled` 并唤醒 `fish_crew` 等待者，不自动杀任务。
- **写作用域**：派发前拒绝与活动任务重叠的范围；子范围必须落在父范围内。
- **写权转交**：子任务划走范围后，父级对该范围的写调用被拒绝，直到细节鱼结束。
- **深度**：`startActivation` 的 maxDepth 取「宿主配置」「插件配置」的最小值；受管二级派工还校验 `max_children`、`allowed_presets`。
- **输入观测**：记录每条鱼的单步输入峰值（32k 提醒 / 64k 建议交接），仅观测不阻塞——输入量无法在 dispatch 前可靠拦截。

## 3. 数据模型

### 3.1 需求表（`fish_plan`）

```
requirements:
  <ID>: [ { id, version, text, kind: explicit|example|internal,
            user_action, criterion, evidence, updatedAt } ]
```

同一 ID 内容变化产生新版本，旧版本保留。任务书用 `requirement_refs: ["ID@1"]` 引用；服务把正文注入任务书，施工与审查看到同一版本。

### 3.2 任务台账（`TaskLedger`）

```
rootSessionId, revision, nextSeq, requirements, tasks[]
task: { taskId, parentTaskId, parentSessionId, childSessionId, runIds[],
        depth, preset, name, requestKey, requirementRefs[],
        objective, resolvedCwd, writeScope[], limits, delegation,
        usage: { toolCalls, images, inputTokensPeak, inputHandoffSuggested },
        status: pending|running|done|partial|blocked|unreported|interrupted|failed,
        verdict: pending|pass|partial|fail,
        receipts[], needs, diagnostic, stopReason,
        createdAt, startedAt, endedAt, updatedAt, revision }
```

- 原子写盘（临时文件 + rename，串行化）；
- 工作状态与验收状态分离：子代理自报只更新工作状态，审查流程更新 `verdict`；
- 重启后 `reconcile`：running/pending 但子会话不存在的任务标记 `interrupted`。

### 3.3 回执

```
reported receipt: { outcome: done|partial|blocked, summary ≤200字,
                    evidence_refs ≤3, needs?, source: 'reported', ref: <绝对路径> }
derived receipt:  { outcome(由 stopReason/文本推断), summary, source: 'derived' }
```

- `fish_report` 写入完整回执文件，台账只存短摘要与路径；
- 没有 `fish_report` 的任务 status 记为 `unreported`，附 `diagnostic`；
- 同一层回执去重、按 task 保存最近 8 条。

## 4. 运行时机制

### 4.1 事件与守卫

| 事件/钩子 | 用途 |
|---|---|
| `subagent/start` | 记录 runId（区分同一子会话的不同执行） |
| `subagent/end` | 记录 stopReason/endedAt；不直接改工作状态 |
| `session/event`（`assistant/message`） | 记录单步输入峰值（`event.data.usage`） |
| `tools/pre-execute` | 只读拦截、墙钟检查、父级写权转交检查；按 `callId` 去重（多个 preset 监听器共享一次结论） |
| `activation.result` | 结果结算：回执状态或 unreported |
| 台账 `onRevision` | 唤醒 `fish_crew` 等待者 |

### 4.2 等待模型

- `fish_crew({ wait: true, until, wake_on, coalesce_ms, focus, since_revision, timeout_ms })` 按**语义事件**等待：默认 milestone 只在终态/needs/findings/verdict/看门狗停滞时唤醒；settled 等全部终态；decision 只等需要主控行动的事件；
- 同一任务一生会写 6–8 次台账，因此不能把「任何修订号变化」当作唤醒条件；coalesce_ms 把同时完成的任务合并；
- 首次等待（尚无游标、`since_revision` 为 0）先返回当前状态，`wake_reason` 标为 `initial`（首次快照）；它不是里程碑事件，主控应据此续读而不是当作任务进展；
- 超时返回 `timed_out: true`、`wake_reason`、`next_since_revision` 与当前任务，可用同一游标续读；
- 等待不消费对话输入、不启动 agent；主控技能手册要求等待前先做能并行推进的事，优先用 `until:"settled"` 或 `until:"milestone"`。

### 4.3 重启恢复

- 台账从 `ledger.json` 加载；
- 对账后把没有存活子会话的 running/pending 任务标为 `interrupted`；
- `request_key` 去重跨重启仍然有效（同一请求不会重复派工）。

## 5. 权限模型

| 角色 | 能力 | 写入 |
|---|---|---|
| 主控 | 只读 + 调度 | 无写工具 |
| 侦察/研究 | `files-read`、`web`（研究） | 无写工具、无执行工具 |
| 施工 | `files-write` + `bash` | 写作用域内 + bash 可写（仅纪律约束） |
| 审查 | `files-read` + 受控 `bash` | 无写工具；bash 可运行验证命令（写入仅观测） |
| 模块负责人 | `files-write` + `bash` + worker 工具 | 父范围 + 可划分子范围 |

**只读 = 没有写/执行工具 + pre-execute 拦截写文件工具。** `bash` 的写入无法被路径级约束，这是已知边界：重要边界靠写作用域纪律与独立审查兜底，报告里明确标注「调度已约束／写入仅观测」。

旧能力 id `bash-readonly` 保留为兼容别名（现在等价于只读文件工具），旧自建 preset 仍可加载。

## 6. 墙钟与资源观测

- 任务书只保留 `limits.wall_minutes`；工具调用与读图仍计数，用于展示、排障与看门狗判断，但不作为额度拦截。
- 计数点：`tools/pre-execute`（PTC 的 `run_code` 内层调用同样经过这里）；每 10 次落盘一次。
- 墙钟到期：拒绝该次调用、在台账 `needs` 写一次说明、提示提交 `partial`。
- 子任务写范围、读锁定、最大子代理数与深度继续强制；子任务不再从父任务划拨工具/读图额度。
- 看门狗：每 `watchdogIntervalMs` 扫描 running 任务，超过 `stallTimeoutMs` 无 `lastActivityAt` 更新则写 `needs`/`stalled`，唤醒等待者；活动恢复后清除停滞提示。

## 7. 失败处理

| 场景 | 行为 |
|---|---|
| preset 注册失败 | 回滚旧 revision 并报错 |
| 派发时 preset broken / 需求引用未知 / 写作用域冲突 / 委派越权 | 启动前拒绝该条，其余照常 |
| 子代理正常结束但没交回执 | status=`unreported` + 诊断，不当作完成 |
| 墙钟到期 | 拒绝后续工作调用，引导 `partial` |
| 子代理卡死/长时间无活动 | 看门狗写 `needs`/`stalled` 并唤醒主控；不自动杀任务 |
| 父任务结束/取消时仍有子任务 | 目前不自动中断子任务（已知限制）；台账保留关系 |
| 台账写盘失败 | 问题记入 `problems`，不阻断工具 |
| 重启时任务失联 | status=`interrupted` |
| 工具守卫异常 | 放行（守卫失败不阻塞工具，错误记入日志） |

## 8. 扩展点

- **新增能力**：`lib/capabilities.js` 追加一条定义；`fish_catalog` 自动展示。
- **新增模板鱼**：`cordis.patch.yml` 复制结构，改 id/persona/能力。
- **换派发 provider**：Host 配置 `deployProvider`（需支持 `agentPreset` 且不继承上下文）。
- **子系统扩展**：worker 的工具入口在 `worker/index.js`，主控工具在 `tools/index.js`；不要整包互挂。

## 9. 新旧对照（一次真实运行 vs 改造后）

| 维度 | v0.1（雨夜便利店运行） | v0.2 |
|---|---|---|
| 主控等待 | 25 次 `wait_agent`，累计 72 分钟，等待期间几乎不准备下一步 | 台账修订号等待 + 技能内置等待纪律清单；派工立即返回 |
| 回执 | 26 条自动结算通知，73.6k 字符，最长 7.7k | 结构化短回执（≤200 字 + ≤3 引用），完整回执落盘按需读 |
| 资源 | 任务书写「≤45 次」，实际 196 次 | 只保留 `wall_minutes` 硬限制；工具调用/读图只观测，靠看门狗发现卡死 |
| 写作用域 | 靠提示词，同批并发有覆盖风险 | 派发前冲突拒绝 + 父子范围包含 + 父级写权转交 |
| 只读角色 | 侦察鱼安装依赖、写过文件 | 侦察鱼无执行工具；只读任务写文件被守卫拒绝 |
| 验收 | 审查结论与主控口径不一致 | 需求表版本化；审查按需求 ID 逐项 `通过/不通过/未验证` |
| 二级派工 | 全部单层 | 受管模块负责人可派细节鱼（深度/数量/白名单/范围校验） |
| 重启恢复 | 内存记录丢失 | 台账落盘 + interrupted 对账 |
| 输入观测 | 事后从日志统计 | 运行时记录单步输入峰值，超阈值标记交接建议 |

## 10. 为什么取消每任务额度

实测 28 条任务共 3,377 次工作调用、479 张读图、约 3.28M 输出 token；只有 2 条任务真正打满调用额度、2 条打满读图额度，却发生了 13 次 `fish_amend`。工具调用数既不是 PTC 的主要成本单位，也不能阻止 191 次调用产生 214k 输出 token；反而增加了主控的额度谈判。

因此本版取消每任务 `tool_calls` / `images` 额度，只保留：墙钟、写作用域/读锁定、最大子代理数与深度。工具调用与读图继续计量，用于排障和看门狗判断。为防止子代理卡死导致父代理无限等待，新增看门狗：超过 `stallTimeoutMs` 无活动时写 `needs`/`stalled` 并唤醒等待者；它只负责叫醒，不自动杀任务。

## 11. 已知限制

- 执行类工具（`bash`）的写入无法被路径级拦截；只读/验证角色的边界依赖能力配置 + 审查。
- 看门狗只唤醒主控，不会自动终止卡死任务；墙钟到期后由工具守卫拒绝新的工作调用。
- 父任务结束时不会自动中断未完成子任务；需要主控显式 `interrupt_agent`。
- 原生 `delegate` 能力（`@deepseek-ai/dsh-tool-subagent`）绕过台账；受管角色应使用 worker 的 `fish_deploy`，模板中不再挂原生 delegate。
- `fish_crew` 等待时长受工具/程序超时限制，超时后用同一修订号续读。
- PTC 变体使用 `complete` persona，将中文程序说明附加到角色提示中。插件通过 `PtcToolRegistry` 挂载独立的 `run_code`，读取当前作用域的 `bindings()`。模型只能直接调用该入口，程序内的工具仍经过任务权限和墙钟检查。
- 鱼群子代理 preset 会注册到 AgentPresetRegistry，但客户端列表过滤 + Host `select` 拒绝使它们不出现在 DSH preset 选择器、也不能被会话直接选择；插件页提供只读预览。
- 每个鱼群 agent 会拿到一套同名、plugin-owned 的中文工具克隆（实现复用官方工具，描述/参数/输出说明中文），在 agent 作用域 shadow 官方定义；标准会话不受影响。
- 任务书支持 `native`、`ptc` 和 `auto`。自动模式按任务复杂度和授权选择注册表。PTC 变体不会出现在预设选择器、目录或插件预览中。
- 鱼群 persona 使用 `complete: true` 与 `includeRuntimeContext: false`，且不挂载 time/instructions，拒绝其他系统提示词区段注入；技能按需通过 `skill` 加载。
- 修改插件代码需要重启 DSH 进程才能加载新的 JS 模块世代。

## v0.6 与 DSH 0.3

通过 `scopeParentOf(agent)` 识别预设所属作用域。普通会话在枚举工具前直接返回。鱼群预设使用独立的 Native 或 PTC 注册表，在同一个注册表中按定义身份区分预设贡献与全局贡献。工具重载时移除失效克隆，再根据当前定义重建允许列表。

委派工具通过 `tools.include()` 提供同步的 `get` 和 `getAll`。当子会话尚未登记、授权不存在或回执已经提交时，查询不提供委派工具。调用时仍由服务依据任务台账核对授权。

派生 PTC 预设时，插件读取 `agentPresets.readDocument()` 并用 Cordis 的 `parseEntryYaml()` 解析。运行测试覆盖真实 Web 会话、Native 和 PTC 派工、工具隔离、真实程序调用及最终回执。
