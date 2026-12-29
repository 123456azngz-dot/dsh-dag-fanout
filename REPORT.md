# dsh-dag-fanout 项目报告

> 让异构模型**真正协作**、而不是各自答一遍的 DSH 本地插件。
> 版本 0.1.2 ｜ MIT ｜ 更新日期 2026-12-29
> 数据来源：本机 `~/.dsh/dag-runs` 的 26 次真实运行记录 + 10 个测试文件的 193 个单元测试。

---

## 1. 摘要

绝大多数「多模型」实现是把同一句 prompt 发给 N 个模型，然后把 N 段回答并排贴出来。这既没有互相校验，也没有分工，更没有收敛——它只是并行，不是协作。

本项目把多模型协作拆成四件可验收的事：

1. **池是实测的**：启动时向网关拉真实模型列表，逐个发 `maxTokens: 8` 的探针请求，只把真能响应的模型放进池子。
2. **家族去重**：`trae-cn/deepseek-v4.1-flash` 与 `raccoon/sn-deepseek-v4-1-flash-1017` 是同一个脑子，不允许同时上场。
3. **契约是硬约束**：产出不是可解析 JSON、或缺键、或键值为空，就算「没干成」——直接触发 failover 换模型，而不是把半成品交给下游。
4. **失败可见**：重试、failover、长产物落盘、三道预算闸（调用数 / token / 墙钟），任何降级都写进 `run.json` 与报告，没有「静默成功」。

在这四条之上，对外暴露五个工具，覆盖三种协作形态：

| 工具 | 协作形态 | 一句话 |
|---|---|---|
| `dag_plan` | 规划 | 任务描述 → 带依赖关系的 DAG + 成本确认表（不花钱） |
| `dag_run` | 并发执行 | 按拓扑分层并发跑，契约校验 + failover + 落盘 |
| `dag_status` | 回查 | 读磁盘上的运行记录，含 `node:"REPORT"` |
| `dag_debate` | **论证会**（无裁判） | N 模型独立提案 → 匿名互评 → 协调者收敛，可多轮 |
| `dag_work` | **分工流水线** | 旗舰定契约 → Flash 梯队并行写文件 → 旗舰总装验收 |

---

## 2. 规模与结构

| 项 | 数值 |
|---|---|
| 源码（`lib/`） | 17 模块，6,203 行 |
| 测试（`tests/`） | 10 个单测文件（3,010 行）+ 2 个端到端脚本（98 行） |
| 全仓 js/mjs | 9,311 行 |
| 单测 | **193 个，全部通过，全部不触网（干净 clone 无 `npm install` 也全绿）** |
| git 跟踪文件 | 41 个（含 `dsh-dag-fanout.zip`） |
| 运行时 | Node v24.18.0 |

### 模块职责

| 模块 | 行数 | 职责 |
|---|---|---|
| `lib/engine.js` | 1205 | DAG 调度核心：拓扑分层、并发 worker、重试/failover（含 `failoverExclude`）、同层 `layerStop`、预算、契约校验（含 `expectedTargets`/`targetAliases`）、`redundant > 1` 熔断透传、shell 节点、`writePool` |
| `lib/index.js` | 1122 | 五个工具的注册与宿主适配（网关解析与直写 `apiKey` 回退、job.json、`allowExec`、pool 校验、面板数据源与 `REPORT.md` 路由、defineTool 动态导入） |
| `lib/work.js` | 611 | 分工流水线纯函数：统一 `familyOf`、子任务归一化（含 `allowExec`）、写权限互斥、契约规范化、Stage 3 报告与回归/冲突/摘录提示词 |
| `lib/debate.js` | 590 | 论证会纯函数：导出 `modelFamily`、提案/评审/综合提示词（`inlineUpstream`、`failoverExclude`、`expectedTargets`）、`normalizeCritiqueTarget`、REPORT 渲染 |
| `lib/workrun.js` | 482 | 分工流水线执行器：Stage1/2/3 编排、同模型重试 1 次再升级旗舰、`killWorker`/`WORKER_NO_KILL` 保护、磁盘快照越界与覆盖检测、`fileDigest` 注入 |
| `lib/checks.js` | 335 | 契约断言执行器（复用 `dsh-team-hardening` 前置本地 `checkCommandArgv` 预检，缺席时内置；`cmd_exitcode` symlink `realpath` 复核；json_schema 校验动态加载 + 内置兜底） |
| `lib/allowlist.js` | 301 | **安全单一事实源**：shell/检查命令三档白名单（含 `git`）、`SAFE_GIT_GLOBAL_FLAGS` 与 `-C`/`--output`/短选项连写拦截、路径穿越/盘符/`~`/`--flag=/path` 拦截、环境去敏 |
| `lib/store.js` | 225 | 磁盘布局与读写（`run.json` / `nodes/` / `artifacts/` / `REPORT.md` / `job.json`），提供 `readManifestOrNull` / `readJob` 与 `listRuns` 回退读 `job.json` |
| `lib/planner.js` | 186 | 任务 → DAG 规划、确认表渲染，以及规划阶段 `shell` 节点静态安检 |
| `lib/client.js` | 180 | 右侧栏只读面板（折叠 `run-`/`deb-`/`work-` 前缀、`stopped-*`/`cancelled` 状态灯、查看 `REPORT.md`） |
| `lib/debaterun.js` | 179 | 论证会多轮循环：单 `runId` 目录汇聚并同步 `run.json`/`SUMMARY.md`、提前收敛、跨轮目标归一喂回、严格剩余 `maxTotalTokens` 预算扣减 |
| `lib/fsutil.js` | 177 | 安全 id、路径规范化/沙箱校验（含 realpath）、uuid 唯一临时名原子写 |
| `lib/pool.js` | 175 | 模型池实测（45s 超时、16 并发、6h 原子写缓存） |
| `lib/gateway.js` | 149 | 网关客户端（纯函数 + `fetch` 注入） |
| `lib/credentials.js` | 148 | 凭据解析（cordis 配置缩进栈，保留直写 `apiKey` + `.credentials.yaml` 回退） |
| `lib/errors.js` | 93 | `AppError` 分类、`isRetryable` 判定、密钥脱敏 |
| `lib/mutex.js` | 45 | 进程内按 key 的异步互斥队列（同 key 串行、异 key 并行、异常不断链） |

**纯函数与执行器分离**是这套结构的支点：提示词构建、契约规范化、报告渲染都是纯函数，网关一律以参数注入。所以 193 个单测可以零网络、零费用地覆盖重试、failover、契约违约、预算熔断、写权限冲突与沙箱拦截这些「平时很难触发的路径」。

---

## 3. 关键设计决策

### 3.1 池必须实测，不能相信模型名

网关上的模型列表不等于可用模型。`lib/pool.js` 对每个模型发 `maxTokens: 8` 的极小请求（45s 超时、16 并发），只保留真响应的。结果经 `atomicWriteJson` 缓存 6 小时到 `~/.dsh/dag-fanout/pool.json`；全量探测失败时退回内置 `CURATED_POOL` 并在结果里标 `degraded`——**不假装池子健康**。

本机缓存实测：**95 个模型，29 个判死，66 个可用**。判死原因集中在 HTTP 400（参数不被接受）、HTTP 429（账号级不可用 / 上游限流）。

### 3.2 同家族模型不同时上场

`modelFamily()` 与 `familyOf()` 剥掉网关前缀及渠道前缀（如 `sn-`），再剥离紧邻版本号并归一 `seed`/`doubao` 别名，使 `trae-cn/deepseek-v4.1-flash` 与 `raccoon/sn-deepseek-v4-1-flash-1017` 同归 `deepseek`、`loomy/qwen3.8-flash` 与 `trae-cn/qwen-3.7-plus` 同归 `qwen`、`codebuddy-cn/hy4flash` 与 `hy4std` 同归 `hy`。选辩手时家族分散优先，**同家族只取一个**；同时提案与评审节点挂 `failoverExclude`，避免 failover 把一位辩手切到同场另一位辩手的模型上。

### 3.3 契约不是建议，是硬约束

节点可挂 `outputContract`：

```json
{ "type": "json", "required": ["summary", "risks"] }
```

校验规则：产出必须可解析为 JSON（容忍 json 代码围栏与前后废话）、`required` 键必须存在且值非空（`""` / `[]` / `{}` 均视为缺失）、`requiredAny` 至少命中一个。违约即视为该模型未完成，走 failover。

评审组还带 `each` 子契约与 `expectedTargets` / `targetAliases`，逐条要求 `target / quote / weakness` 并校验覆盖全部待评目标、同时兼容第 2 轮起的裸 `P1` 或 `Participant A` 目标别名。`redundant > 1` 多候选路径同样逐个校验 `outputContract` 与非空文本，并透传 `BUDGET` / `TOKEN_BUDGET` / `ABORTED` 熔断错误（不被其他成功候选吞掉）。

### 3.4 失败分类与 failover

| 机制 | 行为 |
|---|---|
| 重试 | 只重试 429 / 5xx / 网络错误，2 次，退避 2s→8s；**超时不原地重试**（再等 180s 只会更久） |
| failover | 最多换 3 个候选，同厂商优先（支持 `failoverExclude` 避开在场模型）；`ABORTED` / `BUDGET` / `TOKEN_BUDGET` / `NO_AGENT_RUNNER` 不切换 |
| 长产物 | ≥ 8000 字符自动落盘 `artifacts/<id>.md` 并登记 sha256，下游默认只收 800 字摘录 + 文件引用（辩论评审与综合节点显式 `inlineUpstream: true`） |
| 预算闸 | 调用数（预估 ×1.5）、token（可选上限，兼容 OpenAI 与 DSH `TokenUsage`）、墙钟（默认 45 分钟）——同层共享 `layerStop`，任一触发即停并写明 `aborted` 原因 |

### 3.5 论证会：无裁判 + 匿名盲评 + 多轮收敛

结构是 `N 提案 + N 评审 + 1 综合`（3 辩手即 7 节点）。四条立场性与工程设计：

- **无裁判**：协调者只做「收敛报告」（共识 / 不可调和分歧 / 关键假设 / 条件性建议 / 待用户拍板），不做胜负判决。对比表只填客观字段，裁决留白。
- **匿名盲评**：互评与综合阶段把模型真名替换成 `Participant A/B/C`，并写死「不得提及模型名、厂商名、版本号」。**只有最终落盘的 REPORT.md 与执行日志恢复真名**，需要溯源时随时可查。
- **单目录多轮收敛 + 全文内联**：所有轮次统一写入主 `runId` 目录（round > 1 节点带 `.rN` 后缀不冲突），收尾汇总更新主目录 `run.json` 与 `SUMMARY.md`；评审与综合节点设置 `inlineUpstream: true`，避免长提案（>= 8000 字）被缩成 800 字文件指针。
- **跨轮严格剩余预算**：下传给每轮 `runDag` 的 `maxTokens` 按剩余额度 `maxTotalTokens - acc.tokens` 扣减，避免多轮辩论每轮重新花满上限。

### 3.6 分工流水线：契约先行 + 写权限互斥 + 成本分流

三段式，每段的责任边界清晰：

| 阶段 | 模型档位 | 产出 |
|---|---|---|
| Stage 1 拆解定契约 | 旗舰 | N 个子任务，每个带 `outputContract`（写入路径、导出符号、验收断言，支持可选 `allowExec`）与**互斥的写权限范围** |
| Stage 2 并发执行 | Flash 级（默认） | 经 `dsh-team-hardening` 的 `spawn_worker` 并行落盘；契约不达标先**同模型重试 1 次**，仍失败才升级旗舰兜底（`spawn-failed` 则跳过坏路由直接升级）；等待超时/异常时仍统计 token，有 `killWorker` 先终止再重试，否则记 `WORKER_NO_KILL` 停止重试防并发写盘 |
| Stage 3 总装验收 | 旗舰 | 并行重跑断言、比对开工前后磁盘快照与已完工文件哈希（捕获覆盖/删除与越权写入），并把 `regressions`、`conflicts` 及真实磁盘产物摘录一并交给旗舰验收 |

两条硬约束：

- **写权限互斥 = 事前声明 + 事后快照审计**：两个子任务声明写同一文件时 `normalizeWorkPlan` 直接拒绝；Stage 3 再用 `snapshotRoot` + `settledHashes` 检查实际磁盘变动，把完工后覆盖/删除及未声明文件的越权写入/删除记入 `conflicts`。
- **上下文瘦身**：派给 Stage 2 Worker 的 prompt 只含「全局接口契约 + 当前子任务描述」，**不含任何历史对话**。有单测直接断言这一点。

预算：默认硬上限 120,000 token，85% 预警、100% 熔断并保留已完成子任务产物；熔断后未派发的子任务标 `skipped`，Stage 3 跳过。

---

## 4. 验证

### 4.1 单元测试（193 个，全绿）

| 文件 | 数量 | 覆盖的核心路径 |
|---|---|---|
| `work.test.mjs` | 33 | 契约校验失败、`[light, light, flagship]` 同模型重试后再升级、真实目录快照检出越权写入/覆盖与 Stage3 证据注入、`waitWorker` 异常记账与无 `killWorker` 保护、预算熔断 |
| `security.test.mjs` | 28 | 白名单三档互斥（含 `git`）、元字符/`..` 穿越/`--flag=/path`/家目录/盘符拦截、`git` 短选项连写与 `-C`/`--output` 拦截、外部 checker 前置本地预检、`cmd_exitcode` symlink 逃逸拦截、严格 JSON 契约、`json_schema` + 内置兜底 |
| `contract.test.mjs` | 23 | 契约解析、围栏容忍、缺键/空值、`each` 子契约、违约触发 failover |
| `debate.test.mjs` | 21 | `modelFamily` 家族去重（含 `sn-` 前缀、紧邻版本号、`seed`/`doubao`）、节点结构、多轮 `.rN` 后缀、收敛报告渲染、失败辩手显式警告 |
| `p0.test.mjs` | 20 | 错误分类、脱敏、凭据 YAML、cordis 深层缩进解析与直写 `apiKey` 保留、`validatePlan` 规划阶段拦截危险 shell 命令、路径穿越防护、原子写 |
| `shell.test.mjs` | 18 | 命令切词与白名单、解释器/壳/路径式 bin/选项内嵌越界路径拒绝、`git` 只读子命令与 `-c`/`-C` 绕过拦截、超时强杀、超长输出截断落盘 |
| `failover.test.mjs` | 17 | 同厂商优先、`failoverExclude`、`ABORTED`/`BUDGET`/`TOKEN_BUDGET` 不切换、`redundant > 1` 空白拒绝与熔断透传、尝试顺序完整记录 |
| `debaterun.test.mjs` | 15 | 多轮编排集成：单 `runId` 目录汇聚与 `run.json` 同步、严格剩余 `maxTotalTokens` 扣减、`redundant=2` 预算熔断、Round 2 `target` 别名归一、超长提案 `inlineUpstream` 注入、收敛不吞失败、失败粘住 |
| `concurrency.test.mjs` | 10 | 同 key 串行/异 key 并行/异常不断链、uuid 临时名、`updateManifest` 与 `writeArtifact` 并发不丢更新、`job.json` 两段式 |
| `artifacts.test.mjs` | 8 | 长产物落盘 + sha256 登记、摘录注入、`inlineUpstream` / `noArtifact` 开关 |

运行方式（`npm test` 已按此处理）：

```bash
cd ~/.dsh/profiles/web/plugins/dsh-dag-fanout
npm test
```

> 踩坑记录：`node --test --test-timeout=10000` 在 Node v24 上会报 `expected absolute path: --test-concurrency=0`——`--test` 模式把后续参数当路径解析。正确写法是逐文件 `node --test-timeout=10000 "$f"`（**不带** `--test`）。

### 4.2 真实运行观测（26 次运行，本机）

| 指标 | 数值 |
|---|---|
| 运行总数 | 26（done 13 / done-with-failures 12 / running 1） |
| 节点记录 | 140 条（ok 105 / 失败 35） |
| 引擎累计调用计数 | 164 次（`run.json` 的 `spent.calls`） |
| 累计 token | 806,279（prompt 449,447 + completion 356,832，101 条节点记录带 usage） |
| 墙钟合计 | 4,140,000 ms ≈ 69 分钟（节点 `elapsed` 合计 7.5M ms，并行执行） |
| 生成的 REPORT.md | 3 份（最长 43,550 字节） |
| artifacts 落盘 | 5 个，72 KB |

失败原因分布（35 个失败节点，全部可解释）：

| 次数 | 原因 | 说明 |
|---|---|---|
| 20 | `HTTP 401 缺少或错误的 API Key` | 集中在 2 个 run 的全部 10 个节点，当时凭据解析有 bug，**已修**（`parseCordisConfig` 重写为缩进栈解析） |
| 6 | `agent node requires the host agent runner` | 宿主未提供 `runAgent`，`kind:"agent"` 节点不可用，属预期失败 |
| 3 | `timeout after 180000ms` | 单节点 180s 上限触发 |
| 4 | `failover exhausted` | 4 个候选模型全部未完成，如实失败而非静默降级 |
| 1 | `budget exceeded: 3 calls > limit 2` | **预算闸生效的正面证据** |
| 1 | `HTTP 400 param invalid` | 上游参数拒绝 |

节点模型分布（前五）：`trae-cn/deepseek-v4.1-flash` 29 次、`codebuddy-cn/glm-5.3` 24 次、`trae-cn/Doubao-Seed-2.0-Code` 18 次、`codebuddy-cn/kimi-k3.1-pro` 17 次、`trae-cn/mimo-v2.6-pro` 10 次。另外 `trae-cn/nonexistent-dead-model-xxx` 出现 3 次——那是 failover 自测故意用的死模型。

### 4.3 这份数据说明了什么

- **失败率不低（35/140），但每一种都能归因**。工程上真正要防的不是「失败」，而是「失败被伪装成成功」。
- **凭据那 20 个 401 是最有价值的一次事故**：它暴露了 YAML 解析只认顶层缩进的假设，真实配置是 6 格缩进嵌套，重写为缩进栈解析后加了两条回归单测。
- **预算闸确实会咬人**：`budget exceeded: 3 calls > limit 2` 是一个跑飞的任务被拦下的现场。

---

## 5. 已知限制

这个插件**不承诺**以下事情：

1. **不是通用工作流引擎**。没有条件分支、循环、人工审批节点、定时触发。它就是「有依赖的并发调用 + 契约校验 + 落盘」。
2. **不保证辩论结论正确**。多模型互评能压掉明显疏漏与品牌偏好，但几个模型一起错的情况照样存在。报告里写「拍板权在用户」是设计立场，不是免责话术。
3. **`dag_work` 的写权限互斥是事前声明 + 事后快照审计**：Stage 3 会用开工前后磁盘快照与已达标文件哈希检测完工后覆盖/删除与未声明文件的越权写入/删除，但仍无法在 OS 层实时阻止 Worker 越界写盘。
4. **`dag_work` 依赖 `dsh-team-hardening`**。缺它时只有这一个工具不可用，其余四个不受影响。
5. **预算单位是「估算」**。调用数闸基于预估 ×1.5；token 闸依赖网关如实返回 `usage`——网关不返回 usage 时 token 闸形同虚设。
6. **模型池是单点**。90+ 模型挂在一个网关后面，网关挂了全部工具都不可用。`gateway.js` 是纯函数 + `fetch` 注入，具备换实现的余地，但目前只有 OpenAI 兼容一种。

---

## 6. 后续路线

按「能带来判断力」排序，而不是按「看起来完整」排序：

| 优先级 | 项 | 理由 |
|---|---|---|
| P1 | 契约的**语义**校验（不只是结构） | 现在能抓「没产出文件」，抓不住「产出合规的废话」——这是当前最大的空洞 |
| P1 | `dag_work` 的 Stage 3 回归失败时自动回派 | 目前只记入 `regressions` 报告，不回派 Worker |
| P2 | 网关多实现（adapter 化） | 降低单点风险 |
| P2 | token 预算按模型单价折算金额 | 现在只数 token，不折钱 |
| P3 | 面板支持取消运行 | 目前取消只能靠墙钟与预算闸 |

---

## 7. 复现

```bash
# 安装：把仓库放到插件目录，重启 DSH 进程
git clone <repo> ~/.dsh/profiles/web/plugins/dsh-dag-fanout

# 测试：193 个单测，零网络零费用（干净 clone 直接跑通）
cd ~/.dsh/profiles/web/plugins/dsh-dag-fanout && npm test

# 端到端（需要真实网关，不在 npm test 里）
node tests/harness.mjs        # 冒烟：规划 → 跑 → 读
node tests/e2e-failover.mjs   # failover：故意用死模型验证自动切换
```

配置（网关 / 凭据 / 环境变量）见 [README.md](README.md)。

---

## 8. 结语

这个项目的价值不在「能并发调很多模型」——那件事三行代码就能做。价值在那些不好看的部分：池要实测、家族要去重、契约要能打回、失败要能归因、预算要能熔断、写权限要能互斥、匿名要能真正匿名。

把这些脏活做扎实，多模型才从「并行」变成「协作」。
