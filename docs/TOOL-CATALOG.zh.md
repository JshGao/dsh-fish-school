# 鱼群战术 · 工具定义（中文）

> 说明：工具名与参数键是跨版本稳定的机器标识，保持英文；所有面向模型与用户的说明、字段描述、调用卡片、错误提示均为中文。鱼群会话使用插件自己的同名工具定义：实现来自 DSH 官方工具，描述/参数/输出说明由插件中文克隆并在鱼群作用域 shadow 官方定义；标准 DSH 会话继续使用官方定义。自动/强制 PTC 的子代理还会拿到中文的 `run_code` schema 与中文 PTC 程序说明。下面是 v0.5 的完整目录。

## 主控工具

| 工具名 | 中文名 | 用途 |
| --- | --- | --- |
| `fish_catalog` | 查询鱼群目录 | 查看可派预设、能力、技能与不可用原因 |
| `fish_preset_get` | 查看角色定义 | 读取一个预设的角色提示词、能力、操作与激活状态 |
| `fish_preset_save` | 保存角色预设 | 创建或更新鱼群自建预设；不会出现在 DSH 预设选择器 |
| `fish_preset_delete` | 删除角色预设 | 删除鱼群自建预设及其持久化定义 |
| `fish_plan` | 登记需求版本 | 登记带编号、判定口径与证据类型的需求表 |
| `fish_deploy` | 派发任务 | 校验后派发任务书；支持 dry_run 预检 |
| `fish_crew` | 查看任务进度 | 快照/增量/语义等待；支持 until、wake_on、coalesce_ms、focus、delivery_check |
| `fish_guide` | 指导直属任务 | 发送纠偏、请求交接；对已结束任务续跑 |
| `fish_accept` | 写入验收结论 | pass/partial/fail/waived；绑定审查候选；拒绝过期候选 |
| `fish_findings` | 记录审查发现 | 逐条需求判定、证据、修法与严重度 |
| `fish_amend` | 补充任务书 | 补墙钟、写/追加范围、验收条件；已结束任务补墙钟默认重新打开 |
| `fish_close` | 关闭任务 | 关闭被覆盖或不再需要的任务 |

## 工人工具

| 工具名 | 中文名 | 用途 |
| --- | --- | --- |
| `fish_report` | 提交工作回执 | 阶段证据（checkpoint）或最终回执（final），可带交付候选 |
| `fish_findings` | 记录审查发现 | 审查鱼为自己的任务提交逐条判定（主控侧也有同名工具） |
| `fish_probe` | 探测工作环境 | 只读查看路径存在性、类型与大小（侦察鱼） |

获得委派授权的模块负责人还可以使用 `fish_deploy`、`fish_crew`、`fish_guide`，但只能在自己的授权、墙钟与写范围内派发。

## 关键参数

| 参数 | 含义 |
| --- | --- |
| `fish` | 任务书数组，单批最多 6 条 |
| `preset` | 预设标识（稳定机器标识） |
| `objective` | 可独立验收的目标 |
| `request_key` | 同一父任务下的重试/幂等键 |
| `required_actions` | 所需操作：read/write/exec/web/probe/report |
| `read_scope` | 稳定输入；默认快照读 |
| `read_scope_mode` | snapshot（快照）或 lock（排他） |
| `executor` | auto（按复杂度自动选择）/ native（逐轮调用）/ ptc（run_code 程序合并调用） |
| `write_scope` | 独占写范围 |
| `append_scope` | 追加写范围，只允许新建 |
| `invariants` | 不可退化约束 |
| `targets` | 优化目标 |
| `baseline` | 修改前基线 |
| `verification` | 复跑命令 |
| `acceptance` | 逐条可判定的验收条件 |
| `limits` | 仅 wall_minutes 墙钟；工具调用/读图只观测，不设额度 |
| `delegation` | max_children/allowed_presets/levels |
| `depends_on` | 上游任务编号 |
| `exclusive_resources` | 独占的非文件资源 |
| `until` | 等待模式：milestone/settled/decision/focus_settled/any |
| `wake_on` | 额外唤醒事件 |
| `coalesce_ms` | 去抖窗口 |
| `delivery_check` | 交付门禁检查 |
| `task_id` | 任务编号 |
| `verdict` | 验收结论 |
| `candidate` | 交付候选（sha256/entry/built_at/files） |
| `findings` | 审查发现数组 |

## 不翻译的标识

- 工具名、参数键、状态值（running/done/pass 等）、动作枚举（read/write/exec 等）是跨代理与跨版本的协议常量，保持英文。
- 工具描述、参数描述、输出描述、调用卡片标题、错误提示、角色提示词与手册全部中文。
