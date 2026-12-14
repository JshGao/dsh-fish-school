# 鱼群战术 · Fish School

DeepSeek Harness 的多代理预设。主控把用户目标拆成可验收的任务，工人负责调查、制作和验证，模块负责人可以在授权内继续拆分。内置角色和自建角色共用任务台账。当前版本为 [0.6.0](CHANGELOG.md)。

## 安装

鱼群战术以 DSH bundle 形式发布，包名 `@local/dsh-fish-school`。它没有发布到 npm，安装时指向克隆下来的仓库目录。

### 前置条件

- 支持 [DeepSeek Harness 0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1) 起的 0.3 系列（`>=0.3.0-rc.1 <0.4.0-0`）。DSH 0.2 用户请停留在鱼群战术 0.5.0。
- Node.js 需满足 `^24.22.3 || >=26.13.1`。本版使用 DSH 0.3.0-rc.1 和 Node.js 26.15.0 验证。
- 标准 `web` profile 已包含浏览器半侧所需的 remotes、设置页与插件管理客户端包，无需额外依赖。

### 从 0.5.0 升级

先确认 DSH 与 Node.js 满足上面的版本要求。使用 `link:` 安装时，在原仓库目录更新源码后重启 DSH Web。下载源码压缩包安装时，在插件页选择解压后含有 `package.json` 的目录。无需清空会话、任务台账或自建预设。

升级完成后，先新建一个标准会话，再新建一个 `fish-commander` 会话。标准会话保留 DSH 的工具，主控应能看到 `fish_catalog` 和 `fish_deploy`。

### 方式一：从插件页安装（推荐）

1. 克隆仓库：

   ```bash
   git clone https://github.com/JshGao/dsh-fish-school.git
   ```

2. 启动 DSH Web，打开 **插件** 页面，点击 **添加插件**，选择克隆下来的 `dsh-fish-school` 目录。DSH 会把该目录以 `link:` 方式装入当前 profile，并把 bundle 加入 `dsh.profile.bundles`。

3. 按提示重启 DSH（通常是 `dsh web`）。插件行应显示 **鱼群战术**。

以 `link:` 安装的目录会被就地读取：之后在仓库里 `git pull` 更新代码，重启 DSH 即可生效，无需重新安装。

### 方式二：命令行安装

```bash
git clone https://github.com/JshGao/dsh-fish-school.git
dsh plugin --profile web add /绝对路径/dsh-fish-school
```

`dsh plugin add` 只负责把包装进 profile，还需要把 bundle 追加到 profile 的 `dsh.profile.bundles`。编辑 `$DSH_HOME/profiles/web/package.json`（`web` 换成实际使用的 profile 名）：

```json
{
  "dependencies": {
    "@local/dsh-fish-school": "link:/绝对路径/dsh-fish-school"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@local/dsh-fish-school"
      ]
    }
  }
}
```

`dependencies` 中这一行由 `dsh plugin add` 写入，示例为本地 `link:` 形态；`bundles` 是按顺序叠加的 patch 层，把鱼群追加到末尾即可。改完可用 `dsh --profile web --dump-config` 确认组合结果。

### 验证与卸载

新开一个会话，在 preset 选择器里能看到并选择 `fish-commander`，说明安装成功。子代理 preset（`fish-scout`、`fish-builder` 等）不会出现在选择器里，由主控按需创建和派发，这是预期行为。

卸载：在插件页停用或移除「鱼群战术」，或从 `dsh.profile.bundles` 删掉 `@local/dsh-fish-school`，再执行

```bash
dsh plugin --profile web remove @local/dsh-fish-school
```

### 常用配置

安装后可在插件页的鱼群 bundle 配置里调整 `stateDir`、`maxFishPerDeploy`、`waitTimeoutMs` 等字段，完整清单见下文「配置与持久化」。需要模块负责人再派一级时，宿主的 `subagent.maxDepth` 至少为 2。

## 快速开始

选择 `fish-commander` 后，把目标直接告诉主控：它会用 `fish_catalog` 选角、用 `fish_plan` 记录需求、再用 `fish_deploy` 派工，并等待、审查和验收。Native 与 PTC 共用同一套派工和权限检查。任务书结构见下节。

## 工具与角色

| 角色 | 鱼群工具 | 用途 |
| --- | --- | --- |
| 主控 | `fish_catalog`、`fish_preset_get/save/delete`、`fish_plan`、`fish_deploy`、`fish_crew`、`fish_guide`、`fish_accept`、`fish_findings`、`fish_amend`、`fish_close` | 选角、登记需求、派工、按事件等待、指导/续跑、验收、收口 |
| 工人 | `fish_report`、`fish_findings` | 提交阶段证据/最终回执；审查鱼记录逐条发现 |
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
    "invariants": ["现有默认入口行为不变"],
    "targets": ["导出字段顺序与样例一致"],
    "verification": "npm test -- export",
    "acceptance": ["从默认入口导出的字段顺序与样例一致", "相关回归测试通过"],
    "limits": {"wall_minutes": 15}
  }]
}
```

- 新任务使用契约 3，必填 `request_key` 和 `required_actions`。启动前会核对实际操作，声明写入还需填写 `write_scope`。同一父任务重复提交同一键返回原任务，修改任务书后应使用新键。已有 v1、v2 调用仍可使用。
- `fish_plan` 保存需求版本。任务书使用 `requirement_refs` 引用，台账记录实际派发的版本。契约 3 的 `depends_on` 等待相应任务结束并提交完成回执。未就绪会返回原因，调用方收到上游变化后重试。
- `read_scope` 为本任务需要保持稳定的输入，`write_scope` 为写入范围。支持文件、目录和末尾的 `/**`。同一 DSH 进程的已加载台账在派工时检查实际路径和独占资源。读者可以共享，上游交回范围后下游才可开工。文件写入及编辑在调用时还会检查本任务及细节鱼的权限。
- `delegation` 需要 `max_children` 和 `allowed_presets`。可选的 `levels` 默认 1。确需多层拆分时由上级显式增大，转授的层数逐级减少，角色白名单只能缩小，并受宿主深度上限约束。子任务的写范围必须落在父范围；父级截止时间同样约束子任务。工具调用与读图只做观测，不再划拨额度。负责人须等直属任务结束，再集成、验证并提交完成回执。
- 范围约束直接覆盖受管派工和显式文件写入工具。Shell 命令、PTC 程序本身及外部进程的文件副作用由宿主沙箱和工作区策略约束。按工具目录隔离角色与操作系统级文件隔离是两个层面的控制。
- `read_scope` 默认按**快照**读（读取不阻塞写者，写后提示重读）；只有必须在任务结束前保持不动的接口才写 `read_scope_mode:"lock"`。`append_scope` 用于截图、日志、构建输出等多写者目录：只允许新建，不覆盖他人文件。
- `invariants` 是已验收、不得破坏的约束；`targets` 是可优化的指标；`baseline` 是修改前基线；`verification` 是复跑命令。审美/视觉任务至少要写一条 invariant，不能只写一个可测指标。
- 回执里的 `candidate` 记录构建哈希、入口与关键文件哈希；审查和 `fish_accept` 绑定同一候选。审查后文件变化会让候选标记为过期，`pass` 会被拒绝。

## 监督：按事件等待

首次用 `fish_crew({})` 获取快照，再次调用自动续读变化。需要重建全貌时用 `snapshot:true`。也可用本次**读取**返回的 `revision` 或 `next_since_revision` 续读。

等待有四种模式：

- `until:"milestone"`（默认）：只在任务进入终态、出现 `needs`/看门狗停滞、审查发现或验收结论时醒来；`coalesce_ms` 把同时完成的任务合并。`until:"settled"` 也会在 stalled 时提前唤醒，避免父代理空等。
- `until:"settled"`：等待所有可见任务（或 `focus` 任务）进入终态；用于等一批施工结束。
- `until:"decision"`：只等需要主控行动的事件。
- `until:"any"`：旧的任意修订号行为，只在确实要追一次短暂状态时使用。

`focus` 只让指定任务参与唤醒；`wake_reason`、`waited_ms`、`quiet`、`next_since_revision` 会随结果返回。首次等待（尚无游标）会先返回当前状态，此时 `wake_reason` 是 `initial`（首次快照，未发生事件），不是 `milestone`。`delivery_check:true` 额外检查交付门禁（仍在运行、待验收、验收不通过、候选已变化）。超时参数超过插件上限时会截断并在结果中回显。

每项都展示实际耗时、墙钟上限、工具调用/读图实际次数和最近活动。墙钟到期后拒绝新的工作调用，已经启动的命令按宿主规则结算。回执通道仍可用。用 `fish_guide` 的 `handoff` 请求直属任务保存证据、提交回执，或对已结束任务续跑。工人也可主动使用 `fish_report({stage:"checkpoint", ...})` 保存阶段进度。异常结束且缺少最终回执时，台账标为 `unreported`，并保留已有阶段证据和宿主诊断。

## 验收与收口

- `fish_accept` 写入 `pass/partial/fail/waived` 并绑定审查候选；`pass` 会拒绝过期候选。
- `fish_findings` 记录逐条审查发现，供主控转成返工任务。
- `fish_amend` 补墙钟、写入/追加范围、验收条件；已结束任务补墙钟会默认重新打开，`reopen:false` 只更新记录。
- `fish_guide` 对已结束任务会续跑同一子会话，不再要求新建任务。
- `fish_close` 关闭被覆盖或不再需要的任务，保留历史但不计入未完成。

## Preset 隔离与插件页预览

鱼群子代理 preset（除 `fish-commander` 外）不会出现在 DSH 的 preset 选择器中，也不能被用户在会话里直接选择；子代理的启动与 mount 不受影响。插件页的鱼群 bundle 配置页提供只读预览，列出预设名称、描述与不可用原因。预览页是只读的，修改预设请让主控用 `fish_preset_save`。

## 工具隔离与鱼群专用定义

插件工具只在鱼群 preset 的 scope 内注册，普通 DSH preset 的工具目录不会出现任何 `fish_*`；鱼群 preset 只能看到自己显式挂载的工具，切换 preset 时会重新计算 allow-list。工具重载期间如果鱼群标记暂时消失，插件会撤销旧克隆、暂停继承工具，待工具重新注册后恢复对应权限。`run_code` 只作为 PTC 传输层，内层调用仍经过同一套权限、写作用域与墙钟检查。

鱼群预设仍然复用 DSH 官方工具的实现，但插件会在 agent 作用域注册一套**同名、plugin-owned 的中文定义**：工具描述、参数说明、输出字段说明都翻译为中文，并 shadow 掉官方定义。标准 DSH 会话继续使用官方定义，两者互不影响；任务书、提示词和现有调用不需要改工具名。

## 执行器：Native 与 PTC 自动选择

鱼群默认使用 Native 执行器：每条鱼每一步直接调用一个或多个工具，不写脚本。需要在复杂任务里把多次工具调用合并成一段程序时，可以在任务书里写 `executor:"auto" | "native" | "ptc"`：

- `native`：始终逐轮调用工具；
- `ptc`：强制使用 PTC，只能直接调用 `run_code`，其他工具从程序内 `tools.<工具名>({...})` 调用；
- `auto`（默认）：受管工人、声明了 `exec`，且涉及至少两个作用域、上下文/输入信息较多，或带委派授权时，自动派生 PTC；只读侦察、轻量修补保持 Native。

PTC 变体是隐藏的内部 preset。插件使用 DSH 0.3 的 `PtcToolRegistry` 在该预设内挂载 `run_code`，保留原有角色与实际获准的工具。中文说明由 `@local/dsh-fish-school/ptc` 提供，宿主仍会补充运行时与沙箱策略。程序中使用 `await` 调用工具、用 `inspect(...)` 查看结果。变体不会出现在 preset 选择器、鱼群 `fish_catalog` 或插件页预览里；标准 DSH 会话不受影响。

PTC 变体仍使用 `complete` persona，所以 PTC 自带的英文 SDK 系统提示词区段不会注入；中文说明直接写在 persona 里。`run_code` 内部调用沿用同一套工具、写作用域、墙钟和并发限制。

## 系统提示词隔离

所有鱼群预设的 persona 使用 `complete: true` 与 `includeRuntimeContext: false`，不挂载 `time-context` / `agent-instructions`，因此项目 AGENTS.md、运行时上下文、官方工具指引、技能目录等额外系统提示词区段都不会进入系统提示词。persona 首句要求「始终只用中文思考和回复；不要先用英文推理再翻译」，主控与所有子代理一致。需要执行细则时由 persona 明确提示模型用 `skill` 按需加载 `fish-worker` / `fish-school`，技能内容作为工具结果返回，不进入系统提示词。

## 墙钟、续跑与看门狗

任务书只保留 `wall_minutes` 一项运行时限制；工具调用数与读图数仍会计量并展示，但不再作为每任务额度。写入范围、读锁定、最大子代理数/深度继续由守卫强制。

`fish_report({stage:"final"})` 会结束当前回合，不再接受后续工具调用；需要继续时由主控用 `fish_guide` 发起新一轮。对已结束任务补 `fish_amend({limits:{wall_minutes}})` 会默认重新打开任务（`reopen:false` 只更新记录），随后用 `fish_guide` 说明继续做什么。续跑会把任务从终态恢复为 running，并解除“已提交最终回执”的工具锁。

看门狗每 `watchdogIntervalMs` 巡检一次；任务超过 `stallTimeoutMs` 没有活动时，台账写入 `needs`/`stalled` 并唤醒 `fish_crew` 等待者。它只负责叫醒主控，不自动杀任务；主控可 `fish_guide` 联系、`fish_close` 关闭或改派。

## 台账与上下文

台账（`ledger.json`）是磁盘上的持久化文件，**不会自动进入模型上下文**。只有调用 `fish_crew`、`fish_catalog`、`read` 等工具时才会读取对应内容；每次 `fish_crew` 返回的是短视图（状态、耗时、墙钟/实际用量、回执摘要），它会作为工具结果留在对话历史里，并在后续步骤随历史重复发送（缓存命中不等于不占上下文窗口）。完整回执落盘在 `receipts/*.json`，台账只保留 ≤200 字摘要和引用，主控按需读取。

上一轮实测：86 次 `fish_crew` 结果合计约 44,000 字符，平均约 512 字符/次，远小于完整台账；主控上下文峰值主要来自任务书、读图和长工具结果。v0.4 起用 `until`/`focus`/`coalesce_ms`/`quiet` 降低返回次数与长度；不需要重建全貌时不要用 `snapshot:true`，完整回执按需 `read`。

## 配置与持久化

| Host 插件字段 | 默认值 | 用途 |
| --- | --- | --- |
| `stateDir` | `$DSH_HOME/fish-school` | 自建预设、每个根会话的台账和回执 |
| `bundledSkillsDir` | `<stateDir>/skills` | 启动时同步内置技能 |
| `presetPrefix` / `orderBase` | `fish-` / `100` | 自建预设的命名与排序 |
| `deployProvider` / `maxFishPerDeploy` | `spawn` / `6` | 执行提供方及单批上限 |
| `maxDepth` | 宿主值 | 和宿主上限取较小值 |
| `waitTimeoutMs` / `maxWaitTimeoutMs` | `30000` / `900000` | 台账等待的默认和最长时长（语义等待下允许 15 分钟窗口） |
| `inputWarningTokens` / `inputHandoffTokens` | `32000` / `64000` | 单步输入提醒与交接提示 |
| `watchdogIntervalMs` / `stallTimeoutMs` | `30000` / `720000` | 看门狗巡检间隔与无活动多久后唤醒主控（默认 12 分钟） |
| `managed` / `delivery` / `reportContract` | `true` / `caller` / `true` | 受管派工、结果投递方式、任务书回报约定 |

## 运行测试

在仓库目录运行 `npm test`。未设置 `DSH_TEST_INSTALL` 时，测试只覆盖离线逻辑和客户端，跳过需要真实 DSH 的两项集成测试。发布前应指定已安装的 DSH 入口并确认没有跳过项。

```bash
DSH_TEST_INSTALL=/绝对路径/node_modules/@deepseek-ai/dsh/package.json npm test
```

集成测试在临时目录启动 DSH，使用内置模拟模型，无需登录或付费请求。Web 测试只监听本机随机端口。PTC 测试需要宿主能启动系统沙箱，会真实调用探测工具并提交测试回执。

主控系统提示词位于 [prompts/commander.md](prompts/commander.md)。任务书示例及工人工作方法分别见 [主控手册](skills/fish-school/SKILL.md) 和 [工人手册](skills/fish-worker/SKILL.md)。完整工具目录与中文字段说明见 [工具目录](docs/TOOL-CATALOG.zh.md)。
