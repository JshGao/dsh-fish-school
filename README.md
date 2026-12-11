# 鱼群战术（Fish School）

一个 DeepSeek Harness 插件：**主控代理不亲自干活，而是把任务切成子任务，为每个子任务动态定制一条专属子代理（preset），派发、监督、审查、汇总。**

## 为什么

单代理受上下文长度与注意力限制：任务一大、信息一多，实现与验证都会变差。同时，不同子任务需要的系统提示词、工具、技能往往完全不同（侦察要只读、施工要读写+命令、审查要干净上下文、研究要联网）。

DSH 自带 preset 机制可以组合不同的提示词与工具，但它是静态的：会话开始前选一个，运行中不能按子任务动态生成。鱼群战术补上了这一层。

## 它是什么

插件插入三部分：

1. **主控 preset `fish-commander`（鱼群战术 · 主控）**：只有只读与调度工具，没有写文件、执行命令、联网搜索工具——「不亲自动手」是架构约束。
2. **Host 服务 `fishSchool`**：
   - 管理子代理 preset 的创建、持久化与注册（`$DSH_HOME/fish-school/presets/*.json`）；
   - 维护**按根会话分区的任务台账**（父子关系、需求表、写作用域、预算用量、回执、验收状态），落盘到 `$DSH_HOME/fish-school/roots/<root>/ledger.json`，进程重启后可恢复；
   - 派发时做写作用域冲突拒绝、预算划转、深度与委派授权校验；
   - 通过 `tools/pre-execute` 守卫做**只读拦截**与**工具调用预算硬限**；
   - 消费子代理结果、生成/保存回执，并唤醒等待中的主控。
3. **子代理预设**：`fish-scout` 侦察（真只读）、`fish-builder` 施工、`fish-reviewer` 审查（可执行验证命令）、`fish-researcher` 研究（联网）、`fish-module-lead` 模块负责人（可受管二级派工）。

主控在运行中通过工具动态创建更多专属鱼，例如「只改 `src/auth/**` 的认证模块施工鱼」。

## 用法

1. 新建会话时选择 **鱼群战术 · 主控**（preset 选择器里）。
2. 提出任务。主控会：
   - `fish_plan` 把用户原话登记为版本化需求表；
   - `fish_catalog` 查看现有 preset、可用能力与宿主深度上限；
   - 需要时 `fish_preset_save` 创建专属鱼；
   - `fish_deploy` 用结构化任务书派发（v2：`request_key` 去重、`requirement_refs` 需求引用、`limits` 精确预算、`delegation` 委派授权）；
   - `fish_crew({ wait: true, since_revision })` 等待短回执（完整回执可 `read` 返回的路径）；
   - 派审查鱼按同一版本需求验收；
   - 汇总交付。

## 工具

### 主控工具（`@local/dsh-fish-school/tools`）

| 工具 | 作用 |
|---|---|
| `fish_plan` | 登记/更新版本化需求表（ID、性质、用户动作、判定口径、证据类型） |
| `fish_catalog` | 能力、现有 preset、技能的全景目录（含不可用标记与宿主深度上限） |
| `fish_preset_get` | 某个 preset 的完整定义（persona / 插件 / 激活状态） |
| `fish_preset_save` | 创建或更新一条鱼的 preset（persona、capabilities、skills、model） |
| `fish_preset_delete` | 删除鱼群自建的 preset |
| `fish_deploy` | 按结构化任务书派发一批鱼（v1/v2 契约、去重、需求引用、精确预算、委派授权） |
| `fish_crew` | 查看任务台账与回执；`wait: true` 按修订号等待变化 |

### 子代理工具（`@local/dsh-fish-school/worker`）

| 工具 | 作用 |
|---|---|
| `fish_report` | 提交短回执（outcome ≤200 字摘要、≤3 证据引用、needs） |
| `fish_crew` | 查看自己与后代任务（模块负责人监督细节鱼） |
| `fish_deploy` | 受管二级派工：仅在任务书给出 `delegation` 授权时可用 |

另复用 DSH 自带的 `list_agents`、`wait_agent`、`send_message`、`interrupt_agent`、`session_trace`/`session_event_read`、`todo_write`、`ask_user_question`、`present`。

## 受管契约（v2）

- **需求表**：`fish_plan` 登记；同一 ID 内容变化产生新版本，旧版本保留。任务书通过 `requirement_refs` 引用，施工与审查看到同一版本。
- **任务台账**：每次派工有稳定 `task_id`、父子关系、深度、实际 cwd、写作用域、预算用量、回执与验收状态；`request_key` 去重。
- **短回执**：子代理调用 `fish_report` 提交（≤200 字），完整回执落盘到 `roots/<root>/receipts/`，台账只存摘要与路径。未提交回执的任务记为 `unreported`，不会误判为完成。
- **预算**：`limits.tool_calls` / `images` / `wall_minutes` 由宿主计量；工作调用在 dispatch 前扣减，超限直接拒绝并提示提交 `partial` 回执。协调工具（`fish_report`、`fish_crew`、`todo_write` 等）不计入预算。
- **写作用域**：同批与跨批冲突在派发前拒绝；子任务范围必须落在父任务范围内；范围划出后父级不能再写该子范围，直到细节鱼结束。
- **受管二级派工**：主控给模块负责人 `delegation: { max_children, allowed_presets }`；模块负责人可在授权内再派细节鱼（宿主 `subagent.maxDepth` 需 ≥ 2），并负责集成与按同一版本实测。
- **只读任务**：`write_scope` 为空的任务会被运行时拒绝写文件工具。侦察鱼没有执行命令能力；需要跑验证的审查鱼保留受控 `bash`，但其写入无法被路径级约束，靠写作用域纪律与事后审查。
- **输入观测**：记录每条鱼的单步输入峰值；超过 32k 标记提醒、超过 64k 标记「建议阶段交接」（仅观测，不阻塞）。可在 `fish_crew` 视图看到。
- **重启恢复**：台账落盘；重启后仍处于 running 但没有存活子会话的任务标记为 `interrupted`。

## 配置

Host 插件行 `fish-school` 支持：

| 字段 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `$DSH_HOME/fish-school` | 持久化目录（preset、台账、回执、技能） |
| `presetPrefix` | `fish-` | 自建 preset 的 id 前缀 |
| `orderBase` | `100` | 新 preset 在 roster 中的排序 |
| `deployProvider` | `spawn` | 派发使用的 subagent provider |
| `maxFishPerDeploy` | `6` | 单次派发上限 |
| `bundledSkillsDir` | `<stateDir>/skills` | `fish-school`、`fish-worker` 技能目录 |
| `managed` | `true` | 受管模式：结构化回执 + 等待入口；`false` 回退旧行为（parent 投递、文本回执） |
| `delivery` | `caller` | 受管派发的投递方式；`parent` 保留宿主原生完成通知 |
| `maxDepth` | 宿主值 | 显式深度上限（与宿主值取较小者） |
| `waitTimeoutMs` / `maxWaitTimeoutMs` | `30000` / `300000` | `fish_crew` 等待的默认/最大时长 |
| `inputWarningTokens` / `inputHandoffTokens` | `32000` / `64000` | 单步输入提醒/交接建议阈值 |
| `reportContract` | `true` | 是否在任务书附加回报契约 |

## 已验证

- 单元测试（19 项）：能力编译、规格校验、任务书 v1/v2 渲染、持久化、注册/回滚、台账、去重、需求版本、回执、等待、写作用域、预算守卫、只读拦截、委派授权、深度/范围/预算校验。
- Headless 端到端（独立测试 profile，真实模型）：
  - v2 台账与回执：需求表 → 派工 → `fish_crew` 等待 → `fish_report` 短回执 → 完整回执引用；
  - 权限与预算：只读任务写文件被运行时拒绝、工具调用预算耗尽后硬拦截并引导 `partial`；
  - 写作用域：同批冲突在派发阶段拒绝；
  - 受管二级派工：模块负责人成功派出 2 条细节鱼（depth 2、parent 正确、预设白名单与额度生效），自己写 README 并集成，主控收齐任务树；
  - PTC 执行器：主控与子代理同构运行在 PTC 之上，`run_code` 内的工具调用同样计入预算与台账。

## 安全与限制

- 动态 preset 只能组合**已安装的 DSH 插件包**，与 DSH 既有 preset 机制的安全边界一致：本插件不引入任意代码执行。
- 子代理继承 DSH 的沙箱与审批策略；主控本身没有执行类工具。
- 主控创建的子代理默认继承主控的 cwd，因此主控有权用 `session_trace` / `session_event_read` 读取它们的会话轨迹（跨会话访问要求 cwd 精确相等）。
- 多代理的 token 消耗显著高于单代理（研究经验约 15 倍）；`fish_deploy` 默认限制单批 6 条，并支持精确预算。
- 执行类工具（bash）的写入无法被路径级约束；只读角色不给执行工具，验证角色靠纪律与审查兜底。
- 动态创建的鱼会出现在 GUI 的 preset 选择器里（可用 `fish_preset_delete` 清理）。
- 修改插件代码后需要重启 DSH 进程才能加载新的 JS 模块世代。

详细设计见 `docs/DESIGN.md`。
