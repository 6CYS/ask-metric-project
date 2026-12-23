# 驾驶舱场景服务（第二阶段）

驾驶舱按 00133 的路径和字段调用 Scene。Scene 处理协议转换，Agent 处理问答、会话和多轮上下文，backend-next 核验身份、机构权限和取数结果。计财和现有问数页面仍走原入口。日报、推荐问题、反馈、场景管理、模型网关新版报文和正式单点登录留待后续联调。

```text
驾驶舱业务后端 → 行内 AI 网关 → 问数 Gateway F5 → Java Gateway
    ↓ Java Gateway 通过 Nacos 选取 Scene 实例，去掉 /api/scene
scene-service /cockpit
    ↓ 内部服务凭据 + 用户令牌
agent-service /internal/scenes/cockpit
    ↓ 原问数调用链
backend-next
```

## 接入条件

- 需同步部署支持场景会话号的 backend-next。内部 `POST /api/v1/agent-query-contexts` 接受原生 UUID 和 `scn_<场景编码>_<32 位小写十六进制>`，按完整编号绑定当前用户，外部 `conv_` 编号只在 Scene 转换。旧版后端仅支持 UUID，可能出现健康探针正常但实际创建查询上下文返回 422。发布时先更新后端和 Agent，再接入 Scene，验收必须包含真实取数及追问。

- 当前联调用驾驶舱 `AccessKey` 加 `Authorization: Bearer <问数用户令牌>`。前者只证明调用系统，后者由 Agent 通过问数后端逐次校验。建议由驾驶舱业务后端或可信网关注入，浏览器不持有服务密钥。单点登录换票方式待确认，只有 AccessKey 或请求体 `userId` 的旧调用会被拒绝。
- 不接受外部传入的用户、机构字段作为授权依据。用户无所属机构时拒绝访问。新问题未指定机构沿用问数平台本人机构默认值。续问沿用已确认条件，显式要求改查其他机构或全省时仍需核验权限。Scene 不在问题前拼接机构名。
- 只操作本人在驾驶舱新建的会话。个人问数与驾驶舱会话分开，管理员的问数日志仍遵从平台审计权限。旧江南会话不迁移，未知会话返回 404，不自动改为新会话。
- Agent 生成 `scn_cockpit_` 加 32 位十六进制的原生编号，Scene 对外映射成 `conv_` 加同一后缀，不持久化第二份会话。沿用现有 JSONL 或数据库存储，多实例沿用平台的共享数据库和租约机制。没有新增表或改动保留策略，不执行江南原全局 100 条裁剪。

## 接口范围

下表列出业务相对路径。驾驶舱业务后端将它们追加到 AI 中心下发的代理地址，Scene 内部接收的路径以 `/cockpit` 开头。当前内部联调的业务接口需同时提供两种鉴权头。健康入口不含用户数据。

| 方法 | 相对 BASE_URL 的路径 | 行为 |
| --- | --- | --- |
| POST | `/api/chat` | 首轮不带 `conversationId`，续问带回同一编号，取最后一条 user 消息 |
| GET | `/api/sessions?page=1&size=20` | 按最近活动倒序，分页大小 1–100。只读取当前页详情来统计消息数 |
| GET | `/api/sessions/{conversationId}` | 返回提问及对应回答文本，不返回工具和运行诊断 |
| DELETE | `/api/sessions/{conversationId}` | 删除本人单个驾驶舱会话，忙碌时返回 409 |
| POST | `/api/sessions/clear` | 按请求时本人的驾驶舱列表逐条删除。遇忙碌或失权时停止，报告已删除数量 |
| GET | `/health` | 当前服务存活状态。另有服务根路径 `/health` 和 `/health/ready` |

首次请求示例，使用 `Content-Type: application/json`。调用方可以通过响应头 `X-Call-Id` 关联 Scene 日志和 Agent 提问的 `request_id`。

```json
{"messages":[{"role":"user","content":"本行上月末的存款余额是多少？"}]}
```

收到 `done` 后，将其 `conversationId` 原样带入下一次请求，不需要回传历史答案。以下示例中的编号需要替换。

```json
{"conversationId":"<上轮返回的编号>","messages":[{"role":"user","content":"再和上年末比一下"}]}
```

### 与旧客户端联调时重点核对

1. `messages` 限 1–50 条，每条至多 10000 字符。当前提问受 Agent 上限约束，超过 4000 个 UTF-16 单元会明确返回 400，不会截断。
2. 采用 POST SSE。旧协议无法撤回草稿，因此首版核对同轮的最终快照及成功终态后才发一个 `delta` 和 `done`。等待时可能有 SSE 注释心跳。没有逐字显示，前端与代理需允许长连接。流中失败发 `error`，不发 `done`。开始前鉴权或参数失败返回 HTTP 错误和 JSON。
3. 首轮遇到澄清时返回完整澄清文字和 `done`，确保客户端拿到编号。响应头也提供 `X-Conversation-Id`。续问若只有单项指标需要选择且有可信候选，返回 `reask` 并结束，无 `done`。点击候选后用指标全名和原会话号续问。其他澄清保留文字。
4. 只有真实登录方式、网关透传和上述交互均符合驾驶舱要求后，才能确认是否只需修改 BASE_URL。上线前分别验证分行、全行和权限变更场景，检查首轮、跨期追问、越权、超时、断流和历史回看的一致性。

## 开发与配置

在本目录使用 Python 3.13。开发依赖已包括运行依赖，部署只需 `requirements.txt`。使用虚拟环境的解释器，Windows 将 `.venv/bin/python` 换为 `.venv/Scripts/python.exe`。

```bash
python -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q
.venv/bin/python -m ruff check app tests scripts
.venv/bin/python -m mypy app scripts/check.py
```

先更新 Agent 并重建运行产物。用现有安全机制给 Agent 和 Scene 分别注入相同的 `AGENT_SCENE_KEY`（32–256 位可见非空白 ASCII 字符）。Agent 未配置时内部场景入口关闭。Scene 还须单独注入不同的 `COCKPIT_ACCESS_KEY`。配置项见 [.env.example](.env.example)，该文件只列变量名，进程不自动读取 .env。密钥、登录令牌不得写入仓库或命令行参数。

默认 `127.0.0.1:8030`，`SCENE_AGENT_URL` 默认 `http://127.0.0.1:8020`，指向受信的 Agent 服务根地址。跨机需配置受保护链路及访问控制。`SCENE_TIMEOUT_SECONDS` 默认 180。就绪检查通过内部受保护的 Agent 探针确认连通性与服务凭据，不能替代真实用户问答。

```bash
.venv/bin/python -m app.main
```

Linux 前台启动可用 `bash scripts/start_api.sh`。若采用 systemd，先按实际用户、目录和环境配置修改 [服务单元示例](config/ask-metric-scene.service.example)，为运行用户提供独立可写的 `logs/`，在受控环境安装后才可使用 `bash scripts/restart_api.sh`。服务日志异步写入每日文件，启动时清理三天前的本服务日期日志，不记录凭据和问答正文。本服务还未编入既有行内发布包。

## Nacos 和网关接入架构

默认不注册。启用 `SCENE_NACOS_ENABLED` 时需配置地址、命名空间、分组、监听地址、可达的实例 IP 和所需鉴权。启动前检查 Agent 场景入口，注册临时实例 `ask-metric-scene`，正常退出时注销。当前仅实现服务注册，配置从 [默认文件](config/default.yaml) 和环境变量加载。现场还需部署进程、放行链路并配置转发。

按[驾驶舱接入定案](../docs/驾驶舱智能体对接方案与联调清单.md#请求路径)，驾驶舱独立登记，由 Higress 将资源绑定到场景前缀。下表中的地址各有用途。

| 配置位置 | 值及用途 |
| --- | --- |
| 驾驶舱业务后端 `BASE_URL` | 使用 AI 中心下发的代理地址，例如 `<AI 网关>/api/agent/{UUID}`。问答追加 `/api/chat`，历史追加 `/api/sessions` |
| AI 中心「主接口地址」 | `http://<问数 Gateway F5 VIP>:9000/api/scene/cockpit`。不带末尾斜杠和具体业务后缀 |
| 内部检查脚本 `SCENE_GATEWAY_URL` | `http://<问数 Gateway F5 VIP>:9000/api/scene`。脚本已自行追加 `health/ready` 或 `cockpit/api/chat` |

以下 Java Gateway 路由为目标配置，尚未完成行内验证。放在通用 `/api/**` 前，保留原问数和 Agent 转发。场景业务只接受已授权入口。外部不得直达内部 `/internal/scenes/**` 路径或自行注入内部服务凭据。

```yaml
- id: ask-metric-scene
  order: -110
  uri: lb://ask-metric-scene
  predicates:
    - Path=/api/scene,/api/scene/**
  filters:
    - StripPrefix=2
```

问答目标路径为 `POST /api/agent/{UUID}/api/chat` → `/api/scene/cockpit/api/chat` → `/cockpit/api/chat`。主接口地址可以带路径，子路径拼接、GET/POST/DELETE、查询参数、可信身份和 SSE 透传仍需通过 AI 网关验证。当前没有 `POST /cockpit` 路由。下方脚本用于检查内部服务，不能替代驾驶舱全链路验收。

回退时先恢复驾驶舱原地址并停止新入口流量。若同一套 Scene 还承载其他场景，保留共享实例。旧版 Agent 不认识场景前缀，已有场景会话时需保留隔离能力，避免回退后混入个人列表。

## 联调检查

- `bash scripts/test_api.sh` 检查本机就绪，默认 `http://127.0.0.1:8030`，可用 `SCENE_LOCAL_URL` 覆盖。
- `bash scripts/test_gateway.sh` 使用 `SCENE_GATEWAY_URL` 检查网关就绪。变量应填至 `/api/scene`，不含 `/cockpit`。
- `bash scripts/test_model.sh` 额外需要 `COCKPIT_ACCESS_KEY`、`SCENE_USER_TOKEN`（令牌本身）和 `SCENE_SMOKE_QUESTION`。只在获准的测试环境执行，会真实创建一条会话、发起问答并核对历史正文。它检查交付一致性，不评判模型答案和业务数据的正确性。
- Windows 可用虚拟环境 Python 运行 `scripts/check.py api`、`scripts/check.py gateway` 或 `scripts/check.py chat`。
