# dsh-dag-fanout

**让多个不同厂商的大模型像一支团队那样工作——互相挑错、分工写文件、全程落盘可审计，而不是各答一遍再拼接。**

> dsh-dag-fanout turns multiple LLMs from different vendors into one team — cross-critique, parallel file-level division of labor, and fully auditable runs on disk. Not "N models each answer, then merge."

![tests](https://img.shields.io/badge/tests-193%20passing-brightgreen) ![node](https://img.shields.io/badge/node-%3E%3D20.0.0-blue) ![tools](https://img.shields.io/badge/tools-5-informational) ![license](https://img.shields.io/badge/license-MIT-lightgrey)

![DAG pipeline](assets/dag-pipeline.png)
<!-- Real DSH panel screenshot can replace this diagram later -->

## 30 秒看懂

```text
你: dag_debate { idea: "这个功能该做成插件还是内置模块？", debaters: 3, rounds: 2 }
→ 3 个异构模型各自提案 → 必须逐字引用原话互相挑错 → 收敛成一份中性对比报告（不替你拍板）

你: dag_work { task: "给这个库加一个 CSV 导出模块，含单测和文档", maxSubtasks: 4 }
→ 旗舰模型拆任务 → 轻量模型并行写不同文件（写权限互斥，不打架）→ 旗舰验收
```

## 安装（1 分钟）

```bash
git clone https://github.com/123456azngz-dot/dsh-dag-fanout ~/.dsh/profiles/web/plugins/dsh-dag-fanout
# 重启 DSH，五个工具与右侧栏「DAG 流水线」面板即生效
```

需要 Node.js >= 20 和一个 OpenAI 兼容的 LLM 网关。细节与可选依赖见下方「安装」。

> 本仓库是 DSH（DeepSeek Harness）本地插件，不是 npm 包：`private: true` 是有意的，不要 `npm publish` / `npm install` 它。

---

## 它解决什么问题

单个模型做复杂任务有三个结构性缺陷：**视野单一**（一个模型想不到的，它永远想不到）、**没有交叉验证**（自己检查自己等于没检查）、**串行太慢**（一个长任务从头等到尾）。

市面上多数「多模型」方案停在「让几个模型各答一遍，再把答案拼起来」。那不是协作，是并排独白。本插件做的是另外三件事：

1. **让模型互相挑错**（`dag_debate`）—— 评审必须逐字引用原话并指出最致命弱点，靠 JSON 契约硬约束，敷衍会被判违约并换模型重试；
2. **让模型分工写不同文件**（`dag_work`）—— 子任务写权限互斥，规划阶段就拒绝两个 Worker 写同一个文件；
3. **让调度可审计**（全部工具）—— 每一次调用的模型、token、耗时、契约结果、失败原因都落盘，刷新页面不会丢。

---

## 五个工具

| 工具 | 一句话 | 什么时候用 |
|---|---|---|
| `dag_plan` | 把一句任务描述规划成多模型并发 DAG，返回确认表 | 想先看清「会花多少调用、用哪些模型」再决定跑不跑 |
| `dag_run` | 按依赖分层并发执行 DAG | 跑规划好的 DAG，或直接给任务让它自己规划再跑 |
| `dag_status` | 从磁盘读运行记录 | 查进度、看某个节点的完整产物、读论证会 REPORT.md |
| `dag_debate` | N 个异构模型辩论、互评、多轮收敛 | 需要**判断**而不是**产出**时：方案选型、架构取舍、决策评审 |
| `dag_work` | 旗舰拆解 → 轻量梯队并行写文件 → 旗舰验收 | 需要**产出**一个多文件工程时：一次并行写出互不冲突的代码 |

---

## 快速开始

```text
# 1. 规划（先看成本，不花钱跑）
dag_plan { task: "为一个命令行待办工具写 README：概述、三条特性、一个使用示例", maxNodes: 3 }

# 2. 开跑（同步；或加 start:true 转后台两段式）
dag_run { planPath: "<上一步返回的 planPath>" }

# 3. 看结果
dag_status { runId: "<runId>" }                 # 节点状态表
dag_status { runId: "<runId>", node: "B" }      # 某节点的完整产物
```

辩论会：

```text
dag_debate { idea: "这个功能该做成插件还是内置模块？", debaters: 3, rounds: 2 }
# → 逐轮方案卡片 + 互相点评 + 收敛报告 + 中性对比表（不替你拍板）
# → 产物落 ~/.dsh/dag-runs/deb-*/
```

并行分工：

```text
dag_work { task: "给这个库加一个 CSV 导出模块，含单测和文档", maxSubtasks: 4 }
# → 拆成写权限互斥的子任务 → Flash 级模型并发写 → 旗舰总装验收
```

完整脱敏示例见 [`examples/`](examples/README.md)。

---

## 安装

本插件是 **DSH 本地插件**（非 npm 包），手动放置即可：

```bash
git clone https://github.com/123456azngz-dot/dsh-dag-fanout ~/.dsh/profiles/web/plugins/dsh-dag-fanout
# 然后重启 DSH 进程，五个工具与右侧栏「DAG 流水线」面板即生效
```

**依赖**

- Node.js **>= 20.0.0**（`package.json` 的 `engines` 已声明；开发与测试基线为 v24.18.0）
- 一个 OpenAI 兼容的 LLM 网关（`/v1/models` + `/v1/chat/completions`）
- *可选*：`dsh-team-hardening` —— `dag_work` 需要它提供的 `spawn_worker` / `worker_wait`。缺失时该工具会明确报错，其余四个不受影响。
- *可选*：`@deepseek-ai/dsh-tools` —— 在场时工具注册带 schema 校验、`json_schema` 检查用真实现；**缺席也不影响**（`defineTool` 走恒等兜底，`json_schema` 走内置轻量校验）。所以 `git clone` 后无需宿主环境、无需 `npm install`，`npm test` 直接跑通（193 个全部不触网）。

---

## 设计要点

### 模型池是实测出来的，不是猜的

启动时向网关 `GET /v1/models` 拉真实列表，再用极小 `maxTokens: 8` 的请求逐个 ping（45s 超时、16 并发），**只把真能响应的模型放进池子**。结果缓存 6 小时到 `~/.dsh/dag-fanout/pool.json`。全部探测失败时退回内置 `CURATED_POOL` 并在结果里标 `degraded`——不假装池子健康。

### 同家族模型不同时上场

`trae-cn/deepseek-v4.1-flash` 和 `raccoon/sn-deepseek-v4-1-flash-1017` 在网关上是两个名字，但它们是同一个脑子。选辩手时会剥掉厂商前缀、按名字主干识别家族，**同家族只取一个**——否则三个辩手互相附和，辩论就失去意义。

### 契约不是建议，是硬约束

节点可以挂 `outputContract`：

```json
{ "type": "json", "required": ["summary", "risks"] }
```

产出不是可解析 JSON、或缺键、或键值为空（`""` / `[]` / `{}`），都算**没干成**——直接触发 failover 换下一个候选模型，而不是把半成品交给下游。解析容忍 ```json``` 围栏和前后废话。

评审组的契约还带 `each` 子契约，逐条要求 `target / quote / weakness`——这就是「必须引用原话」从提示词建议变成可验收条件的地方。

### 失败是设计的一部分

| 机制 | 行为 |
|---|---|
| 重试 | 只重试 429 / 5xx / 网络错误，2 次，退避 2s→8s；超时不原地重试（浪费更久） |
| failover | 最多换 3 个候选模型，同厂商优先 |
| 长产物 | ≥ 8000 字符自动落盘 `artifacts/<id>.md` 并登记 sha256，下游只收 800 字摘录 + 文件引用 |
| 三道预算闸 | 调用数（超预估 ×1.5）、token（可选上限）、墙钟（默认 45 分钟）——任一超限即停，并在 `run.json` 写明 `aborted` 原因。`dag_debate` 另有**跨轮总闸**：`maxTotalCalls`/`maxTokens` 跨轮累计校验，每轮启动前+结束后各查一次，防止 5 轮辩论变成 5 倍预算超支 |

**没有「静默成功」**：任何截断、降级、契约违约都会体现在 `run.json`、面板状态灯和报告里。

### 匿名盲评

互评与综合阶段的提示词里，模型真名被替换成 `Participant A / B / C`，并写死「不得提及任何模型名、厂商名或版本号」。评的是方案本身，不是「谁家模型说的」。**只有最终落盘的 REPORT.md 与执行日志才恢复真名**——需要溯源时随时可查。

---

## 架构

```text
lib/
  index.js        工具注册与宿主适配（5 个工具、面板数据源、job.json）
  engine.js       DAG 调度核心：拓扑分层、并发 worker、重试/failover、预算、契约校验
  planner.js      任务 → DAG 的规划与确认表渲染
  debate.js       论证会：提案/评审/综合三层提示词、多轮收敛、REPORT 渲染（纯函数）
  debaterun.js    论证会多轮循环：提前收敛、跨轮喂回点评、状态汇总、跨轮预算闸（依赖注入，可单测）
  work.js         分工流水线：子任务归一化、写权限互斥校验、契约规范化、报告渲染（纯函数）
  workrun.js      分工流水线执行器：Stage1/2/3 编排（依赖注入，可单测）
  checks.js       契约断言执行器（优先复用 dsh-team-hardening，缺席时内置）
  pool.js         模型池实测与家族去重
  gateway.js      网关客户端（纯函数 + fetch 注入）
  credentials.js  凭据解析（cordis 配置缩进栈 + .credentials.yaml 回退）
  store.js        磁盘布局与读写（run.json / nodes/ / artifacts/ / REPORT.md / job.json）
  client.js       右侧栏只读面板
  errors.js       AppError 分类与脱敏
  fsutil.js       安全 id、路径规范化与沙箱校验、uuid 临时名原子写
  allowlist.js    安全单一事实源：命令三档白名单、git 只读子命令、元字符拦截、环境去敏
  mutex.js        进程内按 key 的异步互斥队列（同 key 串行）
```

设计上把**纯函数**（debate / work / planner 的提示词构建与报告渲染）与**执行器**（engine / workrun / debaterun）分开，网关一律以参数注入，所以 193 个单测**全部不触网、不花钱**——假网关返回预设文本即可跑完重试、failover、契约违约、预算熔断这些路径。

---

## 磁盘布局

```text
~/.dsh/dag-runs/<runId>/
  run.json              清单：节点状态、token、墙钟、aborted 原因、warnings
  job.json              两段式后台任务状态（start:true 时）
  SUMMARY.md            引擎节点状态表
  REPORT.md             论证会 / 分工流水线的可读报告
  nodes/<nodeId>.json   每个节点的模型、耗时、调用次数、完整产物
  artifacts/<nodeId>.md 超长产物落盘 + manifest.json（sha256 溯源）
  pool.json             本次实测的模型池快照
```

面板与 `dag_status` 都只读这些文件——**刷新即恢复，不依赖进程内存**。

---

## 配置

**网关**：读 `~/.dsh/profiles/web/cordis.patch.yml` 与 `~/.dsh/cordis.yml` 里任意深度嵌套的 provider 块（6 格缩进的 `llm-pi-ai.config.providers.<name>` 也认），取 `baseURL` + `apiKeyEnv`；多 provider 时本地地址（`127.0.0.1` / `localhost`）优先。

**凭据**：先问宿主 `credentials` 服务；拿不到再读 `~/.dsh/.credentials.yaml`，按 `apiKeyEnv` → `BENDI_API_KEY` → `AWE_API_KEY` → `DEEPSEEK_API_KEY` 的顺序取第一个非空值。

### 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `DSH_HOME` | 数据根目录 | `os.homedir()` |
| `DAG_RUNS_DIR` | 产出根目录 | `<home>/.dsh/dag-runs` |
| `DSH_DAG_CONFIG` | 网关配置文件（覆盖默认两处） | 空 |
| `DSH_DAG_BASE_URL` / `DSH_DAG_API_KEY` | 网关覆盖（优先级最高） | 空 |
| `DSH_TEAM_HARDENING_CONTRACT` | `dag_work` 契约模块路径覆盖 | 空 |
| `DSH_DAG_CHECK_ALLOW_EXEC` | 设为 `1` 才允许 `cmd_exitcode` 跑解释器/构建工具（默认只放行只读命令） | 空（关闭） |

---

## 开发与测试

```bash
cd ~/.dsh/profiles/web/plugins/dsh-dag-fanout
npm test          # 10 个文件 193 tests，全绿
```

```text
artifacts 8 / concurrency 10 / contract 23 / debate 21 / debaterun 15 / failover 17 / p0 20 / security 28 / shell 18 / work 33
```

端到端自测（**需要真实网关**，不在 `npm test` 里）：

```bash
node tests/harness.mjs        # 冒烟：规划 → 跑 → 读
node tests/e2e-failover.mjs   # failover：故意用死模型，验证自动切换
```

> **踩坑记录**：`node --test --test-timeout=10000` 在 Node v24 上会报 `expected absolute path: --test-concurrency=0`——`--test` 模式把后续参数当路径解析。正确写法是逐文件 `node --test-timeout=10000 "$f"`（**不带** `--test`）。`npm test` 已按此处理。

改完代码需要**重启 DSH 进程**，新工具描述才会生效。

---

## 安全模型

这个插件会**执行命令**（`kind:"shell"` 节点与 `dag_work` 的 `cmd_exitcode` 契约），而命令来自模型输出。所以执行面按「模型可以指定本机任意程序」这个最坏假设来设计，白名单集中在 `lib/allowlist.js` 一处，两条执行路径共用，避免漂移。

| 面 | 规则 |
|---|---|
| 只读命令（默认放行） | `cat head tail wc ls stat file du df realpath basename dirname grep rg sort uniq cut tr diff jq sha256sum echo printf date git sleep` |
| git | 只放只读子命令（`status/log/diff/show/ls-files/rev-parse/…`）；`-c`、`-C`、`--output`、`--super-prefix`、`--exec-path`、`--upload-pack`、`--git-dir` 等危险参数与短选项连写（`-c...` / `-C...`）一律拒，子命令前仅放行安全无参全局选项 |
| 解释器（默认拒绝） | `node python pytest npm go cargo make javac java mvn gradle dotnet ruby php perl bun deno` —— 需 `dag_work` 传 `allowExec:true`、契约写 `allowExec:true` 或宿主设 `DSH_DAG_CHECK_ALLOW_EXEC=1` 才放行 |
| 硬拒绝（任何开关都解不开） | 壳（`sh/bash/zsh/dash`）、网络（`curl/wget/nc/ssh/scp/rsync`）、包管理（`apt/pip/npm`）、破坏性与写盘（`rm/mv/cp/mkdir/touch/tee/ln/dd/mkfs/mount`）、提权（`su/sudo`） |
| 命令注入 | argv 数组化 + `spawn(..., { shell: false })`；竖线、分号、与号、反引号、美元符、重定向符、换行只要出现在任一参数里就拒绝；`argv[0]` 不接受路径（必须走 PATH） |
| 环境去敏 | 执行前剥掉名字含 `key/token/secret/password/credential/auth/cookie/session` 的变量，子进程看不到任何密钥 |
| 文件边界 | 契约里的 `path` 与 `files` 拒绝绝对路径、`..` 穿越、盘符、`~` 展开；解析后用 `fs.realpath` 复核（防 symlink 逃逸）；命令参数同样拒绝 `..` 穿越、`~`、盘符及越出工作目录的绝对路径（含 `--flag=/path` 与 `-f/path` 形式），且 `cmd_exitcode` 对已存在的绝对路径参数追加 `realpath` 复核 |
| 并发写 | `updateManifest` / `writeArtifact` 按 runId 走进程内互斥队列；原子写用 `.tmp.<pid>.<uuid>` 唯一临时名再 rename |
| 严格 JSON 契约 | `dag_work` 的 Stage1 输出必须 `trim()` 后整体是 JSON 对象——不接受代码围栏、前后废话、数组或标量（`dag_plan` 等规划路径仍保留宽容解析） |

---

## 限制（请先读这一段）

这个插件不承诺以下事情，请不要按它没有的能力使用：

- **不是通用工作流引擎**。没有条件分支、循环、人工审批节点、定时触发。它就是「有依赖关系的并发调用 + 契约校验 + 落盘」。
- **不保证辩论结论正确**。多模型互评能压掉明显的疏漏和品牌偏好，但几个模型一起错的情况照样存在。报告里明确写着「拍板权在用户」，这是设计立场，不是免责话术。
- **`dag_work` 的写权限互斥是事前声明 + 事后快照审计**。Stage1 靠「两个子任务不许声明写同一文件」防冲突，Stage3 再通过开工前后磁盘快照与已达标子任务文件哈希（`snapshotRoot` + `settledHashes`）事后检测完工后被覆盖/删除及未声明文件的越权写入/删除并记入 `conflicts`；但仍无法在 OS 层实时阻止 Worker 越界写盘（真正隔离需容器或独立用户）。
- **`dag_work` 依赖 `dsh-team-hardening`**。缺它时只有这一个工具不可用。
- **预算单位是「估算」**。调用数闸基于预估 ×1.5，token 闸依赖网关如实返回 `usage`——网关不返回 usage 时 token 闸形同虚设。
- **白名单防的是「模型乱指程序」，不是沙箱**。它挡不住被放行的只读命令本身读到你允许它读的文件，也挡不住 Worker 用别的手段（比如它自己生成的代码）绕过——真正的隔离要靠容器或独立用户。
- **`allowExec` 是给人开的口子**。一旦打开，解释器能做的事就等于你账号能做的事；默认关着是有意的。

---

## English

A DSH local plugin that makes heterogeneous models **actually collaborate** instead of answering in parallel.

| Tool | What it does |
|---|---|
| `dag_plan` | Turn a task description into a multi-model concurrent DAG; returns a confirmation table (model per node, deps, estimated calls/duration) before spending anything. |
| `dag_run` | Execute the DAG layer-by-layer with bounded concurrency. Three budget gates (calls / tokens / wall-clock). `start:true` for two-phase background execution. |
| `dag_status` | Read run records from disk — no in-memory state, refresh-safe. `node:"REPORT"` reads the debate report. |
| `dag_debate` | N heterogeneous models (2–5, family-deduplicated) debate a topic: proposals → critiques under a **hard JSON contract** (must quote verbatim, must name the fatal weakness) → synthesis (no verdict, decision stays with you). Multi-round convergence, default 2, max 5. |
| `dag_work` | **Parallel division of labor**: flagship decomposes the goal into write-scope-disjoint subtasks → lightweight Flash-tier workers write different files concurrently (auto-escalate to flagship on contract failure) → flagship verifies. Hard budget 120k tokens, 85% warn / 100% trip. |

**Design highlights**: the model pool is *probed*, not guessed (tiny `maxTokens:8` ping per model, 6h cache, `degraded` flag when probing fails); same-family models are never pitted against each other; `outputContract` violations trigger failover instead of passing half-finished output downstream; long outputs spill to disk with sha256 provenance; anonymous blind review hides model identities during critique and restores them only in the final REPORT.md.

**Not** a general workflow engine — no branching, loops, or approvals. See the 限制 section for the honest list of what it does not do.

**Install**: drop the repo at `~/.dsh/profiles/web/plugins/dsh-dag-fanout`, restart DSH. Built and tested on Node v24.18.0. Needs an OpenAI-compatible gateway; `dag_work` additionally needs `dsh-team-hardening`.

**Tests**: `npm test` → 193 passing across 10 files, zero network required (works on a clean `git clone` without `npm install`).

---

## Star & 反馈

如果这个插件对你有用，点个 ⭐ Star 是对作者最大的鼓励。遇到问题或有想法，欢迎开 Issue——真实使用场景的反馈最能帮它变好。

## License

[MIT](LICENSE)
