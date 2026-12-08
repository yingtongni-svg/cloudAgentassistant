# Fieldwork · 云端 Agent 助手工作台

Fieldwork 把 Codex CLI 放进浏览器工作台。新建会话即可交给助手开发工具、验证代码、分析材料或撰写报告。任务在服务端运行，离开页面后仍会继续。回来可查看执行记录、预览和下载成果，并在原会话里追问或修改。

## 启动

需要运行中的 Docker Engine 和 Docker Compose v2。克隆仓库后，从仓库根目录复制配置模板。

```sh
cp .env.example .env
```

在 `.env` 填写考试页面给出的 `MODEL_API_KEY` 和 `MODEL_ID`。默认 `MODEL_BASE_URL` 已指向考试网关，使用 OpenAI 兼容的 **Responses API** 流式接口。如果使用其他兼容服务，把它替换为该服务的 API 基地址，例如以 `/v1` 结尾的地址。

```sh
docker compose up -d --build --wait
```

打开 [http://localhost:4173](http://localhost:4173)。默认端口被占用时，在 `.env` 增加 `WORKSPACE_PORT=4180`，重新运行启动命令，并访问相应端口。修改模型配置后也可重新运行启动命令，Compose 会按配置重建容器实例。

| 配置 | 用途 |
| --- | --- |
| `MODEL_API_KEY` | 临时 API 密钥，仅服务端网关用于调用模型 |
| `MODEL_ID` | 考试页面提供的模型 ID |
| `MODEL_BASE_URL` | Responses API 基地址，服务端追加 `/responses` |
| `WORKSPACE_PORT` | 本机浏览器端口，默认 `4173` |
| `MAX_CONCURRENT_RUNS` | 同时执行的任务数，默认 `5`，可在 `1` 到 `5` 之间调低 |
| `MAX_MODEL_REQUESTS` | 上游模型请求并发数，默认 `1`，可按网关配额设为 `1` 到 `5` |
| `RUN_TIMEOUT_SECONDS` | 每轮执行时间上限，默认 600 秒 |

```sh
docker compose ps
docker compose logs --tail=40 workspace
docker compose stop
```

停止或重建容器后，命名卷仍保存会话、Codex 历史和文件。备份时先停止服务，再复制卷内的整个 `/data`。避免用 `docker compose down -v` 日常关停，`-v` 会移除工作台数据卷。

## 使用与演示

1. 点击「新建会话」，选择「开发一个小工具」，点击发送。展开「执行记录」查看命令、退出码和进度。完成后在右侧打开脚本或下载成果。追问「增加 `--json` 参数，保留原用法并运行一次验证」。
2. 打开另一个会话，从右侧下载示例 CSV，再上传。选择「分析工作材料」并发送。检查周报是否算出 **165 单、34,500 元、9 笔退货、约 5.45% 退货率**。随后要求补充「下周跟进」小节，保留原始数据。
3. 顶部最多打开五个会话标签，可直接切换并查看执行槽和排队数量。关闭标签后仍可从侧栏重新打开，后台任务会继续执行。刷新页面可恢复已打开的标签和当前会话。运行过久时点击「停止」，仍可获取已经写好的成果，然后继续发送任务。

材料保存在 `inputs/`，支持任意文件上传，单文件最多 10 MB，每个会话最多 40 份。同名上传覆盖旧文件，任务处于排队或执行时暂停上传。Agent 把交付文件放到 `outputs/`，常见文本文件在 128 KiB 内可直接预览，其他文件可以下载。浏览器以纯文本显示预览，HTML 和脚本以附件方式下载。

## 设计取舍

| 部分 | 实现 |
| --- | --- |
| 命令执行 | 固定 Codex CLI 版本。每轮启动一个 `codex exec --json` 子进程，将任务从 stdin 传入。记录 Codex thread ID 并在后续轮次调用 `exec resume`。 |
| 模型兼容 | CLI 访问私有 loopback 网关，网关将 Responses 流转发到考试 API，并保留考试网关接受的客户端 `function` 和 `custom` 工具。模型密钥留在应用网关，CLI 使用每次服务启动生成的内网令牌。 |
| 并发与状态 | 同一会话串行，默认最多五个会话并行，超出后按提交顺序排队。SQLite 持久化运行状态和最近 200 项事件，SSE 分别推送会话状态变化和当前会话的执行进度。服务重启时，运行中的任务标记为已中断，排队任务继续调度。 |
| 文件与隔离 | 每个会话使用自己的工作目录和 Codex 历史。CLI 使用 `workspace-write` 沙箱，工具网络关闭。Web 端按会话限定文件路径，并过滤符号链接和硬链接。 |
| 浏览器 | Node.js HTTP 服务与原生前端，无前端构建步骤。Compose 默认只将服务绑定到宿主机 loopback。 |

[Codex 非交互模式文档](https://learn.chatgpt.com/docs/non-interactive-mode)

## 验证

在 Node.js 24 环境运行 `npm test`，验证文件访问边界、五路并发与顺序排队、同一会话重复提交、停止、重启恢复和网关转发。生命周期测试用确定性 CLI 替身触发边界状态。

容器启动并配置模型后，下面的命令会使用真实 CLI 与考试 API 创建两个演示会话，分别执行首轮和追问，共四轮。脚本会检查任务完成、成果变更、周报数值、预览、下载与会话文件边界。它会在当前工作台中保留这两个会话并消耗模型调用额度。

```sh
EVIDENCE_PATH=demo/observed.json node demo/verify.mjs
```

如需改用其他本机端口，额外设置 `WORKSPACE_URL=http://127.0.0.1:4180`。演示素材可直接使用 [示例 CSV](web/sample.csv)。

### 实际运行记录

2026 年 12 月 8 日，Docker 内的 Codex CLI 通过考试模型 `linext-5.3-luna` 完成两个会话共四轮。容器重建后，两条会话的历史和成果仍可打开。检查持久化的 Codex 历史，两个追问分别复用了各自首轮创建的线程。

| 演示 | 验证结果 | 产物 |
| --- | --- | --- |
| CSV 汇总工具 | 正常输入退出码为 0，无效参数退出码为 2。追问增加了 `--json`，下载后复跑并校验前两名区域的金额与顺序。 | [脚本](demo/results/code/summarize.py) · [样例](demo/results/code/example.csv) · [代码预览](demo/code-preview.jpg) |
| 销售周报 | CSV 复算得到 165 单、34,500 元、9 笔退货。报告展示 5.45% 退货率，追问保留原有数据并补充两项跟进行动。 | [周报](demo/results/office/weekly-report.md) · [指标](demo/results/office/metrics.json) · [周报预览](demo/report-preview.jpg) |

[四轮实际运行记录](demo/observed.json)含命令数、退出码、文件名和助手回复。浏览器中还验证了会话切换、刷新恢复和文本预览。


## 已知限制

- 目标部署是可信单用户的本机 Docker 工作台。应用没有登录、租户隔离或公网服务配置。会话目录与 UI 文件边界用于组织个人工作，Codex 工作区沙箱允许读取部分容器内信息。Compose 放宽容器的 seccomp 配置以支持 Linux 用户命名空间，仍以非 root 用户运行并使用 CLI 沙箱。
- 并行任务共享同一模型 API 配额。默认同一时间只向考试网关发送一个模型请求，等待模型的任务与执行本地命令的任务可以同时推进。遇到 HTTP 429，网关按 `Retry-After` 或退避等待重试。自有网关配额足够时可以调高 `MAX_MODEL_REQUESTS`。模型须支持流式 Responses API 与客户端工具调用。仅支持 Chat Completions 的网关、托管工具和模型端工具搜索超出当前适配范围。密钥过期、额度问题或模型无权限时，可更新 `.env` 并重建容器。
- 多数纯文本、CSV 与代码可直接处理。复杂 Office、PDF、图像或音频任务受容器内解析工具和模型能力限制。容器预装 Node.js、Python 标准库、Git 和 ripgrep，Agent 工具侧不联网安装依赖。
- 停止、超时和异常发生时保留当前文件，命令的部分改动可能需要在下一轮完成。容器重启会中断当时的执行，浏览器刷新则不会。文件只保留当前版本。
