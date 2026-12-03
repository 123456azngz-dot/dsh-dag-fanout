# Examples / 运行示例

All examples are **sanitized**: model names are placeholders (`example-provider/...`).
Replace them with models that actually exist in your gateway's pool before running.
所有示例均已脱敏：模型名是占位符，运行前请替换为你的网关模型池里真实存在的模型。

## 1. dag_plan → dag_run（规划后跑 DAG）

```text
dag_plan { task: "为一个命令行待办工具写 README：一段概述、三条特性、一个使用示例", maxNodes: 3 }
# → 返回确认表 + planPath

dag_run { planPath: "<上一步返回的 planPath>" }   # 同步跑到结束
dag_run { planPath: "<...>", start: true }        # 或后台启动，返回 jobId
dag_status { runId: "<runId>" }                   # 轮询状态
dag_status { runId: "<runId>", node: "B" }        # 看某个节点的完整产物
```

- 输入形状见 [dag-plan.json](dag-plan.json)（规划产物的样子）与 [dag-run.json](dag-run.json)（直接传 task 的请求参数）。

## 2. dag_debate（多模型论证会）

```text
dag_debate {
  idea: "要不要把日志系统从自研队列迁移到 Kafka？",
  debaters: 3,
  rounds: 2
}
# → runId（deb-YYYYMMDD-HHMMSS-xxxx）
dag_status { runId, node: "REPORT" }   # 读最终 REPORT.md（方案+点评+收敛报告）
```

参数见 [dag-debate.json](dag-debate.json)。

## 3. dag_work（并行分工流水线）

```text
dag_work {
  task: "补齐 lib/slugify.js 与 test/slugify.test.js",
  root: "/path/to/your/project",
  maxSubtasks: 2
}
# → Stage1 旗舰拆解 → Stage2 轻量 Worker 并行写不同文件 → Stage3 旗舰验收
dag_status { runId }                  # 看子任务状态表
dag_status { runId, node: "REPORT" }  # 读契约表 + 冲突检查 + 验收报告
```

参数见 [dag-work.json](dag-work.json)。注意：`root` 指向的目录必须存在且可写；两个子任务不能声明写同一个文件，否则 Stage1 规划会被拒绝。
