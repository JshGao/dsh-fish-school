# 鱼群战术 · Fish School

DeepSeek Harness 的多代理预设。主控把用户目标拆成可验收的任务，工人负责调查、制作和验证，模块负责人可以在授权内继续拆分。内置角色和自建角色共用任务台账。当前版本为 0.3.0。

## 在 DSH 中使用

把 `@local/dsh-fish-school` 加入 profile 的 `dsh.profile.bundles`，重启 DSH 并选择 `fish-commander` 开始会话。已链接本仓库的 profile 在重启时会读取更新的插件与 bundle 配置。需要模块负责人再派一级时，宿主的 `subagent.maxDepth` 至少为 2。Native 与 PTC 共用同一套派工和权限检查。

## 工具与角色

| 角色 | 鱼群工具 | 用途 |
| --- | --- | --- |
| 主控 | `fish_catalog`、`fish_preset_get/save/delete`、`fish_plan`、`fish_deploy`、`fish_crew`、`fish_guide` | 选角、登记需求、派工、查看变化、指导直属任务 |
| 工人 | `fish_report` | 提交阶段证据或最终回执 |
| 侦察鱼 | 工人工具加 `fish_probe` | 查看当前目录和指定路径的存在性、类型、大小 |
| 获得委派授权的工人 | 工人工具加 `fish_deploy`、`fish_crew`、`fish_guide` | 派细节任务、查看自己的子树并负责集成 |

DSH 按会话组装工具目录。鱼群角色保留其预设显式挂载的文件、检索等宿主工具。部署全局工具从鱼群会话的可继承目录中过滤掉。普通预设保留自己的工具，鱼群工具只在挂载鱼群入口的预设注册。工人的派工工具还需要本次任务的授权。中文说明、字段注释和调用卡片属于插件，函数名及参数键保留稳定的机器标识。PTC 的 `run_code` 用于调用本步已获准的工具。

`fish-scout` 适合只读侦察，`fish-researcher` 适合查证外部材料，`fish-builder` 负责制作，`fish-reviewer` 可以执行验证命令，`fish-module-lead` 负责模块集成。可执行操作取自 DSH 实际挂载的工具。新建角色用最少的能力组合，`env-read` 提供只读探测。旧预设的 `bash-readonly` 继续提供只读文件工具，`workflow` 和 `delegate` 通过任务书授权使用受管派工。

## 一份可执行的任务书

```json
{
  "fish": [{
    "preset": "fish-builder",
    "contract_version": 3,
    "request_key": "csv-export-v1",
    "objective": "从现有导出入口生成包含表头的 CSV",
    "required_actions": ["read", "write", "exec"],
    "inputs": ["现有导出接口约定和样例数据"],
    "read_scope": ["fixtures/export"],
    "write_scope": ["src/export", "tests/export"],
    "acceptance": ["从默认入口导出的字段顺序与样例一致", "相关回归测试通过"],
    "limits": {"tool_calls": 35, "images": 0, "wall_minutes": 15}
  }]
}
```

- 新任务使用契约 3，必填 `request_key` 和 `required_actions`。启动前会核对实际操作，声明写入还需填写 `write_scope`。同一父任务重复提交同一键返回原任务，修改任务书后应使用新键。已有 v1、v2 调用仍可使用。
- `fish_plan` 保存需求版本。任务书使用 `requirement_refs` 引用，台账记录实际派发的版本。契约 3 的 `depends_on` 等待相应任务结束并提交完成回执。未就绪会返回原因，调用方收到上游变化后重试。
- `read_scope` 为本任务需要保持稳定的输入，`write_scope` 为写入范围。支持文件、目录和末尾的 `/**`。同一 DSH 进程的已加载台账在派工时检查实际路径和独占资源。读者可以共享，上游交回范围后下游才可开工。文件写入及编辑在调用时还会检查本任务及细节鱼的权限。
- `delegation` 需要 `max_children` 和 `allowed_presets`。可选的 `levels` 默认 1。确需多层拆分时由上级显式增大，转授的层数逐级减少，角色白名单只能缩小，并受宿主深度上限约束。子任务从父任务剩余额度中划拨工具与读图次数，子任务结束后返还未用部分。父级截止时间同样约束子任务。负责人须等直属任务结束，再集成、验证并提交完成回执。
- 范围约束直接覆盖受管派工和显式文件写入工具。Shell 命令、PTC 程序本身及外部进程的文件副作用由宿主沙箱和工作区策略约束。按工具目录隔离角色与操作系统级文件隔离是两个层面的控制。

## 监督和交接

首次用 `fish_crew({})` 获取快照，再次调用自动续读变化。需要重建全貌时用 `snapshot:true`。也可用本次**读取**返回的 `revision` 续读。比如 `fish_crew({since_revision:12, wait:true, focus:["task-2"]})` 返回变化任务和关注项。无关注项且等待超时时，任务数组为空。计数和阻塞详情仅取调用者可见的任务。

每项都展示实际耗时、上限、剩余工作和读图额度，以及最近活动。墙钟到期后拒绝新的工作调用，已经启动的命令按宿主规则结算。回执通道仍可用。用 `fish_guide` 的 `handoff` 请求直属任务保存证据、提交回执。工人也可主动使用 `fish_report({stage:"checkpoint", ...})` 保存阶段进度。异常结束且缺少最终回执时，台账标为 `unreported`，并保留已有阶段证据和宿主诊断。

## 配置与持久化

| Host 插件字段 | 默认值 | 用途 |
| --- | --- | --- |
| `stateDir` | `$DSH_HOME/fish-school` | 自建预设、每个根会话的台账和回执 |
| `bundledSkillsDir` | `<stateDir>/skills` | 启动时同步内置技能 |
| `presetPrefix` / `orderBase` | `fish-` / `100` | 自建预设的命名与排序 |
| `deployProvider` / `maxFishPerDeploy` | `spawn` / `6` | 执行提供方及单批上限 |
| `maxDepth` | 宿主值 | 和宿主上限取较小值 |
| `waitTimeoutMs` / `maxWaitTimeoutMs` | `30000` / `300000` | 台账等待的默认和最长时长 |
| `inputWarningTokens` / `inputHandoffTokens` | `32000` / `64000` | 单步输入提醒与交接提示 |
| `managed` / `delivery` / `reportContract` | `true` / `caller` / `true` | 受管派工、结果投递方式、任务书回报约定 |

## 验证

`node --test test/unit.test.mjs` 运行离线流程回归。`DSH_TEST_INSTALL` 设为已安装的 `@deepseek-ai/dsh/package.json` 绝对路径后，运行 `node --test test/dsh-runtime.test.mjs`。集成测试在临时 profile 中分别启动 Native 和 PTC，检查真实会话的权限、中文工具契约和工具调用，无需模型账户。

主控系统提示词位于 [prompts/commander.md](prompts/commander.md)。任务书示例及工人工作方法分别见 [主控手册](skills/fish-school/SKILL.md) 和 [工人手册](skills/fish-worker/SKILL.md)。
