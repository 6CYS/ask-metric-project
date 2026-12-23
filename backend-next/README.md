# Ask Metric GoldenDB 后端

业务知识、查询方案及报告布局的分阶段数据库存储、迁移和回退见
[配置数据库持久化](../docs/配置数据库持久化.md)。当前默认仍使用文件来源，切换须先完成导入和验证。
现场建表、导出和导入命令见[配置文件入库操作指南](../docs/配置文件入库操作指南.md)。

行内 GoldenDB + 只读 SIT 数据湖的配置、同步与待确认规则见
[`docs/sit-data-lake.md`](docs/sit-data-lake.md)。

FastAPI 后端负责账号与机构权限、指标目录、会话任务、SQL 确定性组装（SQLGlot builder）和全过程审计。
自然语言理解由独立 `agent-service`（Pi Agent）完成；旧后端语义链路（槽位模型、澄清协议、
外部渠道接口）已整体删除，历史任务记录仍可读取与导出。
应用元数据连接固定使用 `APP_DATABASE_URL`，经营指标查询固定使用只读
`QUERY_DATABASE_URL`；后者按配置使用 MySQL 或 Inceptor 方言适配器。

当前机构目录采用扁平结构，`org_terms` 只依赖机构编号、名称、别名和启停状态，不要求
`org_type` 或 `parent_org_code`。机构数据范围与工作台模块授权分别校验，见[用户管理](../docs/用户管理与模块授权.md)。

## 查询能力校验与模型输出契约

### 通用分析计划

`/api/v1/analysis` 提供正式目录发现、计划校验、运行执行/回查与证据报告。所有数值复用现有
基础查询、覆盖和计算服务，继续执行现有认证、机构权限与结果复查。无新增数据库迁移或依赖；
发布需同步 Backend、Agent、业务 Skills、前端及 `config/analysis-semantics.json`。
离线 wheel 安装时，启动入口须在导入应用前设置 `ASK_METRIC_RUNTIME_CONFIG_DIR`，指向随版本交付的 `backend/runtime/config` 绝对目录；业务主题、分析语义和默认 JSON 配置从此处读取。源码运行未设置时仍使用 `backend-next/config`。`BUSINESS_KNOWLEDGE_PATH` 应显式指向外置持久文件，升级保留现有内容，首次安装才复制模板。后端模型、提示词及语义配置的各自路径变量仍优先；不要以打包机 `.env` 覆盖现场配置。验收应调用实际业务资源加载入口，health/ready 不替代此检查。
接口与口径维护见 [通用分析底座实施说明](../docs/通用分析底座实施说明.md)。

### 通用表达式计算

`POST /api/v1/calculations` 按当前提问的数据引用执行表达式，采用 `simpleeval==1.0.8`
和 `Decimal`，计算证据复用任务 JSON 持久化，无数据库结构迁移。升级需同步后端、Agent
和前端，并把新增依赖纳入离线包。接口、精度、限制和验收见
[通用表达式计算工具](../docs/calculation-tools.md)。

### 结构化基础查询入口

`POST /api/v1/basic-queries` 接收正式 `metric_codes`、`org_codes`、显式日期范围和
`selection`（`exact`、`latest_in_range`、`all_in_range`），使用 Bearer 认证及必填
`Idempotency-Key`。该入口不调用模型，复用任务、目录/权限校验、模板执行和结果证据；
不接收 SQL、自然语言或同比等分析操作。完整合同与请求示例见
[外部 API 文档](../docs/external-api.md#3-结构化基础查询basic-queries)。

旧自然语言聊天入口（`/questions`、analyze、execute、澄清与会话接口）已随外部渠道迁移删除；
多轮追问由 agent-service 的 Business Frame 编排多次基础查询完成，计算交给受控工具。
升级无需数据库迁移或新增配置，也不会修改旧失败任务的槽位。升级后使用明确编码与日期验证取数。

执行前由 `QueryPlanner` 统一核对查询形态、操作、维度和筛选条件。
系统仍只执行已登记的指标查询模板，不提供逐笔交易或原始流水查询。
合法但不支持的查询返回 `QUERY_UNSUPPORTED`，不会调用业务查询数据库；旧的
`INITIAL_SCOPE_UNSUPPORTED` 和“一期单指标”拒绝文案不再由新查询返回。

后续上层 harness 可以复用相同的可信执行边界；目录、权限、日期、操作和模板校验仍由后端执行。

## 查询结果展示与追溯

新执行的查询在 API、任务结果和下载明细中保留换算、展示舍入前的数值；数据库 Decimal
以字符串序列化，保留原精度。前端表格按原单位显示：一般指标保留两位小数，户数和排名等整数指标显示整数，不展示单位列；显示格式不回写原始值。
期间对比仍展示本期值、基期值和派生差值/变化率，其中原值不换算，变化率保持计算所得比例。
机构对比的下载明细与页面一样使用逐条结果，不以派生比较记录替代原始记录。

自然语言回复使用确定性规则：已有“元→万元”和金额/户数/排名的展示规则仅作用于回复文本；
百分比按四舍五入最多保留三位小数，并删除小数末尾的零（如 `0.0220055003%` → `0.022%`、
`1.230%` → `1.23%`）。已带 `%` 单位的指标不再乘 100，仅程序计算的变化比例转为百分比；
未知单位不猜测。审计事实仍绑定未换算数值。已有历史任务不会重写，需重新查询才能得到新版结果。

## 独立问数与历史结果

每次 basic-queries 调用只按本次输入创建任务，不读取其他任务的条件或结果。
会话用于集中展示历史，不代表自动继承条件；多轮追问由 agent-service 一侧编排。

历史会话及结果可查看、下载，不会重新查询业务库。自然语言历史指代、结果裁剪和基于历史结果
继续查询已退出；旧语义链路的提问、分析、澄清、执行和外部渠道接口已删除，请求返回 404。
已保存的结果和消息不改写，不提前接入 harness。

## 归因功能退出与升级

机构贡献度归因已整体移除：原 LangGraph 归因运行器、专属 Skill/关系配置、归因模型参数和
进度/取消接口早已退出；后续的受治理归因通道（`metric_attribution` 工具、
`selection=attribution`、可加性门控与受控计算渲染）也已删除，不支持通过开关恢复。
`/api/v1/basic-queries` 传入旧值 `selection=attribution` 返回 422 参数校验错误。

升级原试验环境时：

1. 停止旧服务并备份持久配置。移除旧 `ANALYSIS_*` 环境项；无需为普通问数安装 LangGraph。
2. 合并仓库 `config/prompts.json` 到实际 `PROMPT_CONFIG_PATH` 指向的文件：更新
   `slot_extraction` 的基础查询协议（`intent_routing` 已退役），删除 `analysis_target` 和 `analysis_action`，
   并按上节移除跨任务提示词。
   保留已经维护的目录保护、澄清文案和其他自定义配置，不整份覆盖生产持久配置。
   新协议删除了分析历史占位符；管理页面不允许变更占位符集合，须通过受控的配置文件发布完成。
   `config/prompts.query-only.json` 保留客户已有部署的兼容路径；已使用该路径的环境无需改路径，
   仍须按同一查询协议合并实际持久配置并移除旧 `MULTITURN_*` 环境项。
   默认提示词与兼容文件分别按部署实际路径核对，不直接用其中一份覆盖另一环境的自定义配置。
3. 重新安装当前依赖并同步部署前后端，重启后验证独立查询、历史结果读取与导出。
   前端不再轮询 `analysis-progress` 或调用 `analysis-cancel`，这两个接口返回 404。

旧归因记录按普通历史记录查看与导出，不再有只读拦截或证据权限复核
（`LEGACY_ANALYSIS_READ_ONLY` 已移除），也不参与新查询的条件解析。
已有 `0003_analysis_checkpoints` 迁移及历史表映射保留，避免破坏既有迁移链；
普通查询不访问这些归因表。本次升级不执行删表、数据清理或迁移回退。

## 运行

首次部署请先阅读 [本地部署指南](../docs/本地部署指南.md)，完成双库、非空签名密钥、
正式目录、模型配置和首个账户准备。不要把根目录环境模板当作后端模板。

在 `backend-next/`、已启用虚拟环境的终端执行：

```sh
python -m pip install -e .
python -m uvicorn ask_metric.main:app --app-dir src --host 127.0.0.1 --reload --port 8010 --no-access-log
```

开发检查才需要 `python -m pip install -e ".[dev]"`。配置参考 `.env.example`。
应用库结构只允许通过 `alembic-goldendb.ini` 管理；实际变更须先生成 SQL 供 DBA 审核。
离线导出也会检查结构变更开关，非专用测试库还需要第二个授权开关；完整命令见上述指南。

## 日志

开发环境默认打印受控控制台日志；生产环境默认强制写入可配置的 `LOG_DIRECTORY`，并拆分为
`app.log`、`summary.log` 和 `alert.log`。默认单文件上限50MB、保留3天，跨日或达到上限后归档
到日期目录。HTTP请求自动生成交易 START/END 摘要，并透传全局流水、服务调用流水及
trace/segment/span链路标识；模型和SSO外调生成新的40位 `R` 流水并输出 SUBSTART/SUBEND。
全局流水和SpanID采用六段40位格式，分别以 `G`、`R` 开头；生成所需的 `APP_NODE_CODE`、
`APP_IDC`、`APP_UNIT` 对应主机注入的 `App_Node_Code`、`App_IDC`、`App_Unit`。生产启动
Uvicorn 时使用 `--no-access-log`，避免默认访问日志与规范格式混排。系统管理员可以调用
`GET/PUT /api/v1/logging/level` 查询或动态调整日志级别。


异常日志保留异常类型、调用帧和因果链的定位信息；不输出原始异常正文、源码行或局部变量，避免模型响应、SQL 参数及业务数据进入日志。

### Nacos 集群与 Gateway

后端直连开发时 Nacos 默认关闭；经 Gateway 访问时，在 `.env` 中启用注册：

```dotenv
NACOS_ENABLED=true
NACOS_SERVER_ADDR=192.0.2.11:8848,192.0.2.12:8848,192.0.2.13:8848
NACOS_NAMESPACE=public
NACOS_GROUP=DEFAULT_GROUP
NACOS_SERVICE_NAME=ask-metric-python
NACOS_CLUSTER_NAME=DEFAULT
NACOS_INSTANCE_IP=192.0.2.10
NACOS_INSTANCE_PORT=8010
NACOS_INSTANCE_ID=ask-metric-01
NACOS_USERNAME=nacos
NACOS_PASSWORD=
NACOS_EPHEMERAL=true
NACOS_FAIL_FAST=false
```

`NACOS_INSTANCE_IP` 必须是 Gateway 可访问的后端内网地址，跨容器或跨主机时不能填写
`127.0.0.1`。各后端实例应使用不同的 IP/端口组合和 `NACOS_INSTANCE_ID`。SDK 维护临时实例
连接、心跳及重连，应用正常退出时主动注销。Nacos 暂时不可用默认不阻止后端启动；如果要求
注册失败即终止启动，设置 `NACOS_FAIL_FAST=true`。

Gateway 必须使用完全相同的 namespace、group 和 cluster，并将后端 URI 设置为
`lb://ask-metric-python`。Nacos 集群节点地址使用英文逗号分隔。网络策略除允许客户端访问
Nacos HTTP 端口（通常为 `8848`）外，还需允许 Nacos 客户端 gRPC 端口（通常为 `9848`）。

### SM4 加密运行配置

生产环境的 Nacos 密码、数据库 URL、模型 API Key、JWT/管理令牌和 SM2 私钥支持使用
`ENC[SM4:v1:...]` 密文保存。先生成独立的 16 字节主密钥（32 位 hex），将其放入仅运行
用户可读的文件；主密钥文件不得提交到 Git，也不得与密文写在同一个配置文件中：

```bash
umask 077
openssl rand -hex 16 > /etc/ask-metric/config-sm4.key
chown root:askmetric /etc/ask-metric/config-sm4.key
chmod 0640 /etc/ask-metric/config-sm4.key
python -m ask_metric encrypt-config --key-file /etc/ask-metric/config-sm4.key
```

命令会隐藏读取一个明文配置值并输出密文。将输出写入 `backend.env`，并配置：

```dotenv
ASK_METRIC_CONFIG_SM4_KEY_FILE=/etc/ask-metric/config-sm4.key
NACOS_PASSWORD=ENC[SM4:v1:...]
APP_DATABASE_URL=ENC[SM4:v1:...]
QUERY_DATABASE_URL=ENC[SM4:v1:...]
```

应用在配置校验前完成解密，数据库、Nacos、迁移及目录同步共用同一入口。密文使用随机 IV
的 SM4-CBC，并以 SM3-HMAC 校验完整性；缺少密钥、格式错误或密文被篡改时启动会失败。

### 登录有效期与刷新恢复

用户通过数字农商 SSO 进入；独立 `/admin/login` 使用已有 `SYSTEM_ADMIN` 账号，
后端接口为 `POST /api/v1/auth/admin/login`。SSO 开启时，管理员和普通用户均走 SSO，只有超级管理员可使用密码入口。
业务配置未初始化不阻断管理员登录；缺失业务内容在相应请求中明确报错。
配置初始化、写入令牌及生产安全要求见 [管理员入口与配置修复](../docs/管理员入口与配置修复.md)。

`JWT_EXPIRE_MINUTES` 控制登录后的固定有效期，默认 `480` 分钟（8 小时）；页面刷新不会重新
登录或延长有效期。调整实际环境配置并重启后，对新登录生效，已签发令牌仍按原 `exp` 过期。

浏览器登录及 SSO 通过同源 `/api/v1/auth/` 接口申请会话 Cookie。Cookie 使用 `HttpOnly`、
`SameSite=Strict`、限定 Path，不设置 Domain；生产默认使用 `__Secure-ask_metric_session` 和
`Secure`。浏览器脚本不读取 Cookie，不把访问令牌写入 localStorage/sessionStorage。刷新时调用
`POST /api/v1/auth/session`，重新校验原 JWT 和当前账号、机构、角色、会话版本，返回原访问令牌
供页面内存使用；不签发新令牌、不续期。正常业务接口仍仅接受 Bearer，不接受 Cookie 认证。
退出登录撤销服务端会话并删除 Cookie；账号停用、角色或机构变化、其他位置重新登录后，旧会话
均不能恢复。网络暂时异常不视为令牌过期，退出请求失败会明确提示重试。

浏览器认证请求携带 `X-Ask-Metric-Session: 1`，服务端检查来源与 Fetch Metadata；响应禁止缓存。
旧 API 客户端不带此头时保持原 Bearer 登录协议。CORS 仍不允许跨域携带凭据。

部署与升级要求：

- 同步更新前后端；升级后首次需要正常登录一次，建立新的恢复 Cookie，无数据库迁移。
- 生产默认使用 Secure Cookie，支持由行内网关终止 TLS、内部代理到后端使用 HTTP。明确选择
  HTTP 浏览器入口时，显式设置 `BROWSER_SESSION_COOKIE_SECURE=false`，并保持
  `APP_ENV=production`；此时使用无 Secure 前缀的 `ask_metric_session`。HTTPS 请求始终使用
  Secure Cookie。该配置不改变 HttpOnly、SameSite、Path、同源校验或业务接口 Bearer 鉴权。
- 保留浏览器原始 Host（含端口），并由可信代理传递正确的协议。若多层代理导致后端看到内部
  地址，在 `CORS_ORIGINS` 中明确登记浏览器入口的完整 origin（协议、主机、端口，不含路径），
  不使用通配符。这只用于已有允许来源配置，不开启跨域 Cookie。
- `development/test` 的本机 HTTP 使用独立名称 `ask_metric_session_dev`；本机 HTTPS 仍使用
  Secure Cookie。Vite 代理和正式 Nginx 同源 `/api` 均须指向同一个后端。

### 数字农商单点登录

生产环境启用 SSO 时，在环境文件中配置 `SSO_ENABLED=true` 和数字农商用户信息校验接口的完整 URL：

```dotenv
SSO_ENABLED=true
SSO_USER_INFO_URL=https://<digital-rural-host>/yusp-app-oca/api/ssoconfig/userInfo
SSO_TIMEOUT_SECONDS=10
SSO_SOURCE_SYSTEM=jsrcb
```

前端入口使用 `/login?token={数字农商token}`。后端会在服务端携带 Bearer token 调用上游接口，
校验成功后先按配置映射上游机构，再查 `org_terms` 的启用机构、更新账号归属并签发本系统 JWT。
来源机构可以只存在于数字农商，映射后的目标机构必须已启用。未配置映射的机构使用原机构码。
同一行员重新登录沿用原账号，按映射后的机构执行现有问数权限规则。已停用的本地账号拒绝登录，机构映射保留账号角色。

分布式部署将机构映射写入 `ASK_METRIC_CONFIG` 分组的 `sznsznws_backend_security.yaml`。如果运行时或数据源文档也含该字段，后端启动会指明需要移除它的文档。

```yaml
sso_org_code_mapping: '{"320099000":"320000000"}'
```

单体部署在环境文件设置 `SSO_ORG_CODE_MAPPING='{"320099000":"320000000"}'`。字段缺省或设置为空对象
时使用原机构码。发布时先将所有 Python 实例升级到支持该字段的版本，再发布 Nacos 配置并逐台
重启 Python。回退到旧版 Python 前先从 Nacos 移除该字段。行员下一次 SSO 登录成功后更新机构归属。

## 模型与模板配置

`config/model-config.json` 使用通用 OpenAI 兼容配置，不绑定厂商。Chat、Embedding 和 Reranker
分别支持：

- 独立启停、API 路径、模型名和超时；Base URL 通过 `MODEL_CHAT_BASE_URL`、
  `MODEL_EMBEDDING_BASE_URL`、`MODEL_RERANK_BASE_URL` 从进程环境或外置环境文件读取，
  不在源码配置中固化厂商公网地址或行内 IP；
- 无认证、Bearer 或自定义 Header 认证；
- 独立密钥环境变量，密钥不写入 JSON、日志或 API 响应；
- Chat JSON 输出、`chat_template_kwargs`、Embedding 维度、Reranker 的
  `documents`/`texts` 字段等差异；
- 三类模型均支持受校验的 `extra_body` JSON，可透传 `top_p`、`seed` 和厂商扩展参数，
  无需修改请求代码。系统管理的核心字段和鉴权字段不能由 `extra_body` 覆盖。

提示词位于 `config/prompts.json`。所有业务查询与数据覆盖 SQL 统一由 SQLGlot builder
（`src/ask_metric/infrastructure/query/sql_builder.py`）确定性组装，业务值始终绑定参数，
生成后仍通过只读校验。MySQL 用于外网/本地模式；`QUERY_DATABASE_DIALECT=inceptor`
使用 Inceptor 字段映射，事实表及核心字段继续由受校验的 `SIT_*` 配置提供。

已移除 SQL 模板文件、模板配置接口和 UI；`QUERY_SQL_ENGINE`、`QUERY_TEMPLATE_CONFIG_PATH`、
`SQL_RESOURCE_DIR` 不再生效。历史持久 SQL 文件不由升级过程删除，整包回退时仍可使用旧快照；
新版本一律执行随代码发布的 builder。模型与提示词的编辑、版本历史和回滚保持可用。

配置读取要求智能配置模块权限。写入和连通性测试沿用以下部署配置。

```dotenv
MODEL_ADMIN_WRITE_ENABLED=true
MODEL_ADMIN_TOKEN=ENC[SM4:v1:...]
```

本机开发可改为 `MODEL_ADMIN_TOKEN_REQUIRED=false`，此时获授智能配置的用户无需再填写管理
令牌即可保存和测试模型配置。该模式仅允许用于 `APP_ENV=development` 或 `test`；生产环境启动时
会拒绝关闭二次令牌校验。

浏览器提交管理令牌时使用 `X-Model-Admin-Token`；后端不会返回任何模型密钥。命令行连通性检查：

```powershell
python scripts/verify_model_provider.py
```

当前行内测试接口使用以下兼容配置：Chat 通过自定义 `accessKey` 请求头认证，发送
`chat_template_kwargs.enable_thinking=false`，并在用户消息末尾追加 `/no_think`；Embedding
发送 `model=atom`、`encoding_format=float` 和 `user=user`；
Reranker 只发送 `query` 与 `texts`。上述请求参数差异由 `model-config.json` 中的开关控制，
可在管理员页面修改。真实 accessKey 只填写到 `MODEL_CHAT_API_KEY`，不得
提交到 Git。

重排响应兼容两种格式：标准 `results: [{index, relevance_score}]`，以及行内
`scores: [分数, ...]` 与 `texts: [候选文本, ...]` 并列数组。行内格式要求两个数组
与请求候选数量一致，`texts` 与请求文本顺序、内容完全一致，分数必须是有限数值；
后端按原候选位置转换为 `index/relevance_score`，由语义引擎按分数排序和筛选。
不接受缺失、重排或替换文本的响应，避免将分数关联到错误指标。该适配无需新增配置，
不影响内存向量缓存。结构不符时记录 `model_rerank_response_invalid reason=...`，
不记录原始响应或候选正文；HTTP 200 日志仅表示传输成功，不能代替响应校验。

### 指标目录内存向量缓存

默认模糊匹配不依赖外部向量库。每个后端进程共享一个指标目录向量缓存：后端启动时即在后台
将当前目录中的指标名称、别名和描述分批发送给 Embedding，结果保存在进程内存中；
后续请求只向 Embedding 发送当前查询文本，在内存中计算相似度，再按配置调用 Reranker。
在线精确匹配不调用 Embedding；配置中关闭 Embedding 时跳过启动向量预热，沿用词面匹配。

配置位于实际 `SEMANTIC_CONFIG_PATH` 文件中的 `metric_matching`：

```json
{
  "embedding_batch_size": 16,
  "embedding_cache_wait_seconds": 60
}
```

每批默认 16 条（允许 1～128），等待其他请求加载目录的上限默认 60 秒（允许大于 0、
不超过 600）。旧持久配置缺少这两项时自动使用默认值，无需覆盖原配置。
这两个参数不改变模型 HTTP 超时；HTTP 超时仍由实际 `MODEL_CONFIG_PATH` 中 Embedding 的
`timeout_seconds` 控制。分批降低单次请求负载，但不能保证模型服务本身永不超时。

目录名称、别名或描述变化后，仅补算变化的文本，并淘汰已删除文本；目录顺序变化不重算。
Embedding 模型、有效服务地址、维度、请求配置或凭据变化时重新加载，防止混用不同向量空间。
同一地址与模型名背后的模型若被直接替换且配置未变，需重启后端使缓存失效。
并发冷请求只允许一个请求加载目录；其他请求超出等待上限会返回忙碌，可稍后重试。
成功批次会保留，失败批次下次重试；只有完整、数量和维度一致且数值有效的目录才用于检索。

目录向量使用 Python 标准库 `array('f')` 连续 float32 矩阵，按行只读访问，无新增离线依赖；
10,000 条 × 1,024 维的矩阵本体为 40,960,000 字节，约 39.1 MiB，另有目录文本、行索引和批次响应开销。
不改变模型调用协议、指标文本构造、余弦计算公式、召回数量与重排规则，不改变业务查询原始数值精度。
float32 转换可能使极近分数或阈值边界出现微小差异，不能承诺任意输入排序逐位一致。
缓存不落盘，不保存用户查询向量；多 worker 各自持有缓存、分别预热，重启后重新加载。
目录更新时为正在执行的查询保留旧矩阵快照，更新期间会短暂同时占用新旧矩阵内存。

启动期间 HTTP 服务可访问，`GET /api/v1/query-readiness` 返回 `initializing`、`ready` 或 `failed`，
及脱敏提示、已完成条数和总条数（相同文本去重）。前端显示“问数系统指标检索功能正在初始化”，
禁用提问提交，完成后自动开放；历史结果仍可查看。失败后每隔 30 秒自动重试并复用成功批次。
后端同步对 basic-queries、data-availability 等取数接口返回 HTTP 503；不会创建半成品任务。
`/health` 只检查进程存活；`/health/ready` 在目录初始化完成且原有应用表检查通过后返回 200。
初始化期间 `/health/ready` 返回 503 属于预期状态，不应据此反复重启进程；一万条目录默认分约 625 批，
部署就绪等待时间应覆盖模型实际吞吐。可通过初始化状态接口查看进度后再做模型和真实查询验收。
就绪仅代表目录预热完成，不代替理解模型、重排模型和查询数据库的端到端验收。
生产正常启动默认开启预热；`APP_ENV=test` 的隔离测试默认不联系外部服务，启动测试显式启用并注入桩。
缓存只用于当前请求目录的候选召回，不改变正式目录校验、机构授权或查询能力校验。

`app.log` 中的 `catalog_vectors` 记录目录条数、此次补算/复用条数与加载耗时，不记录指标文本、
向量或密钥。正常热查询应显示 `embedded=0`；`model_api` 日志仍可区分各模型接口耗时。
`/v1/embeddings`、`/v1/rerank` 等路径发生错误时，任务阶段归类为 `ENTITY_RESOLUTION`。

## 安全边界

- 登录密码国密链路：前端从 `GET /api/v1/auth/sm2-public-key` 取 SM2 公钥，每次登录生成
  一次性 SM4 密钥，密码用 SM4-CBC 加密、SM4 密钥用 SM2（C1C3C2）加密后传输，链路上不出现
  明文密码；密码在库中使用加盐 SM3 哈希存储（`sm3$` 前缀），存量 argon2 账号登录成功后
  透明迁移。SM2 私钥只配置在 `SM2_PRIVATE_KEY`，生产环境必填。使用
  `python scripts/generate_sm2_keypair.py --output /protected/path/sm2.env` 生成新文件，
  再通过既有配置加密流程导入；工具不打印私钥、不覆盖已有文件，Linux 文件权限为 0600。
  Windows 下应选用仅部署管理员可访问的目录（文件权限由目录 ACL 控制）；
- 每次密码登录重新获取 SM2 公钥，前后端均禁止缓存，不依赖旧登录 token。
  本地持续开发也应配置持久 `SM2_PRIVATE_KEY`，避免热重启更换临时密钥。
  公钥获取后到提交前仍应避免轮换密钥；多实例必须使用同一受保护配置。
- 模型只生成回答文本，不生成 SQL；
- SQL 只能由 builder 生成，标识符不接受模型或用户输入，业务参数全部绑定；
- 查询连接必须使用数据库侧只读账号，应用 Unit of Work 不会复用查询连接；
- 仅总行（320000000）可按配置获得全行查询权限及设置系统管理员，分行仅可查本机构。
- Schema 变更、生产库测试、配置写入均有独立显式开关。

## 代码检查

本地回归测试使用内存桩与固定模型响应，不连接数据库或真实模型：

```powershell
python -m pytest tests verification -q
```

正式指标与机构仍由目录校验；日期合法性、机构权限和查询模板能力仍由后端检查。
合法但不支持的场景由查询能力检查明确拒绝，不会降级为普通取值。

`config/semantic-config.json` 当前影响运行行为的配置项为 `organization_aliases`（机构别名，
用于目录匹配和历史结果回读核对）与 `metric_matching`（目录向量预热批次参数）；文件中的其他键
是旧语义链路遗留，仅做兼容解析，不再影响运行行为。

```powershell
python -m ruff check src scripts
```

## 部署前同步正式指标目录

在已安装依赖的后端目录执行正式 CLI。先按部署方式向进程注入实际环境配置；源码启动读取
该目录的 `.env`，服务部署使用实际 `backend.env` 的受控环境加载方式。命令不接受 `--config`。
指标目录源连接优先使用 `METRIC_CATALOG_DATABASE_URL`，未设置时使用
`QUERY_DATABASE_URL`，均须只读；应用目录写入 `APP_DATABASE_URL`；
表名、字段名和配置版本排序复用 `SIT_*`，不得把凭据直接写入命令。

```bash
python -m ask_metric sync-metric-catalog --all-snapshots --dry-run
python -m ask_metric sync-metric-catalog --all-snapshots
```

第一条只预览，确认汇总后才执行第二条写入应用库；正式 CLI 不带 `--dry-run` 就会写入。
多口径省略匹配依赖 `0005_metric_source_structure` 的三个可空目录列。先按上文 Goldendb
迁移流程导出 SQL 供 DBA 审核，迁移应用库后再执行本节目录同步，以回填源编码、基础名称和
取值口径。未完成迁移及回填时，旧目录仍可读取完整名称；只有相邻省略项能从当前启用目录的
唯一完整名称补全时才可确定编码，同名或多种补全保持待确认。该兼容路径不能证明源血缘正确，
正式目录同步写入源结构列前必须完成迁移。不要只依据迁移版本号判断列已存在，还须检查
`metric_terms` 实际列和源字段回填情况。
默认只读最新事实快照；`--all-snapshots` 扫描全部快照中的不同指标定义。
配置表 `indcr_no` 严格关联事实表 `orig_indcr_no`，配置名称仅去掉开头一次“机构”，
再直接拼接事实表 `indcr_nm`。最终编码来自事实表 `indcr_no`，不猜测或改写正式口径。
缺少关联的记录计入跳过数量；同编码不同名称时整批中止，不写入应用库。

可用 `--units /path/to/metric-units.json` 提供完整名称到原始单位的 JSON 对象；
`--infer-units` 按已确认规则补充单位，未知单位中止写入，业务数值不参与换算。
未传单位参数时保留现有单位。不使用 `--full` 做普通增量同步；该参数有额外目录清理语义。
重复同步按编码更新并启用，保留原有别名及未出现的目录项，不同步指标数值、不修改源库。
同步成功后重启后端刷新目录缓存和向量，初始化完成后再开放问数。

## 指定机构快照及范围校验

机构目录源连接优先使用 `ORG_CATALOG_DATABASE_URL`，未设置时使用 `QUERY_DATABASE_URL`；
以 `org_no`、`org_chn_nm` 写入正式机构目录，源账号须只读。
默认读取最新快照，`--snapshot-date YYYY-MM-DD` 可指定已核对的源快照。
在完成上节环境配置后，先预览再写入：

```bash
python -m ask_metric sync-org-catalog --strict-scope --dry-run
python -m ask_metric sync-org-catalog --strict-scope
```

`--org-aliases /path/to/org-aliases.json` 接收机构编码到别名数组的映射，只允许本次范围内编码，
追加并去重，不覆盖原有人工别名。空值、超长编码或名称、同码异名、机构数量不符时中止。
默认确认范围为 61 家；`--strict-scope` 同时拒绝应用库中已启用的范围外机构。
遇到编码或范围冲突先核对权限和历史引用，不通过扩大同步范围消除错误。
这些操作不变更数据库结构，也不修改数据湖；目录变更后重启服务刷新缓存。

### Token 用量

`model_usage` 日志记录模型实际调用阶段（目录向量预热、检索重排等），记录供应商实际输入、输出和总
Token、模型名、请求标识、Trace-ID、耗时及请求字节数。失败或供应商未返回的字段为 null；
`usage_known=false` 不能计作零消耗。HTTP 成功但响应解析失败的已发生用量仍被记录。
不记录提示词、问题、回答或凭据；本日志是诊断用量，不能直接代替供应商账单。

### 总行与分行查询范围

总行唯一机构编码为 `320000000`。将后端 `ALL_ORGANIZATION_ORG_CODES` 设为
`["320000000"]`，重启加载配置。仅接受这个单元素字符串数组。配置缺失、格式错误、
包含其他编码或重复编码时，后端告警并关闭跨机构查询。总行管理员仍可登录修复配置。
旧用户白名单 `ALL_ORGANIZATION_USER_IDS` 不再生效。

| 所属机构 | 角色 | 配置正确时的查询范围 | 管理权限 |
| --- | --- | --- | --- |
| 总行 | USER / ADMIN | 全行可查，覆盖全部启用机构 | 按账号授权 |
| 总行 | SYSTEM_ADMIN | 全行可查，覆盖全部启用机构 | 全部模块及用户管理 |
| 分行 | USER / ADMIN | 本机构可查 | 按账号授权 |
| 分行 | SYSTEM_ADMIN | 禁止创建、登录和继续使用旧会话 | 无 |

机构层级只用于确定业务对象，不扩展账号授权。未指定机构时默认查询所属机构。
分行明确指定其他机构、跨机构对比或全行排名时拒绝整次请求，不用本机构代替。
历史结果、查询明细和导出按当前权限复核。此前已下载的文件不受后续调岗影响。

升级前核对启用总行、至少一个可用的总行管理员和存量分行管理员。人工核实异常账号，
按实际归属和岗位处理，不自动迁到总行。SSO 映射后或批量同步时，超级管理员调出总行会
保留原机构及角色，停用账号并使旧会话失效，后续同步不会自动恢复。普通用户调岗后
旧会话失效，重新登录按新机构授权。先运行 `scripts/sync_bank_identity.py` 的默认预检，
查看 `admin_transfers_requiring_review` 再决定是否执行。配置修复和账号核验见
[管理员入口与配置修复](../docs/管理员入口与配置修复.md)。

本次无需变更表结构。回退程序前先核实异常管理员已停用或完成角色调整，避免旧版按角色
扩大权限。回退不自动恢复已停用账号，不回退会话版本。

### 机构字段的逐项解析

`POST /api/v1/business-context/resolve-field` 在 `entity=organization` 时返回
`metadata.members`。数组按 `raw_values` 的顺序保留重复项。只有建议时按 `suggested`
的顺序返回。有原值时，建议只辅助核对原文或标记候选，不增加输入项。

| 字段 | 含义 |
| --- | --- |
| `rawValueIndex`、`rawValue` | 从零开始的输入位置及输入称呼。受限项在没有原文依据时可隐去称呼 |
| `status` | 该项的 `resolved`、`ambiguous`、`needs_confirmation` 或 `not_found` |
| `code`、`name`、`match_kind` | 仅已解析且可见的项返回。来源分为精确匹配 `exact`、唯一包含 `contains`、纠错 `corrected` 和模型建议 `model_inferred` |
| `source_excerpt` | 提供 `source_question` 且可关联时返回的原文片段。待确认项的摘录仅用于澄清 |
| `from_suggestion` | 采用纯建议时为真。建议名称经纠错时，`match_kind` 仍保留 `corrected` |

批次仍通过 `value` 或 `metadata.partialMembers` 返回按编码去重的集合。
`issues`、候选和 `pendingRawValues` 通过输入位置关联。混合结果也保留可见纠错记录。
`candidate_count` 只统计授权可见的候选，列表最多返回 1000 项。
全部解析成功但包含越权对象时仍拒绝整批请求。混合结果中无法核实的项不披露隐藏身份。
未匹配不能推断机构不存在或账号无权。

同一授权身份有多个唯一别名时优先取提交的原称，否则取原问中的一个确定摘录。
模型提交账号编码或正式名时，原问的自称仍按认证账号绑定。
可选的 `metadata.pending_source_codes` 仅列出全部出现位置都在待确认原称内的授权编码。
它用于区分嵌套名称与独立提及，不能据此选中机构或认定可查。

调用方应区分目录命中、原问意图与实际可查数据。缺少摘录的 `exact` 只说明该输入匹配目录，
仍须另行核对用户原文或已授权的历史引用。不能用整句 `source_codes` 代替逐项来源，
也不能将纠错、建议或不完整集合直接视为用户已确认的完整目标。取数仍须独立鉴权。
旧调用方可继续读取原字段，旧后端缺少逐项结果时不得据此推断精确命中。无需数据库迁移。

## 目录概览

`GET /api/v1/catalog/overview?catalog=metrics&limit=8` 返回启用指标总数及有限示例；
`catalog=organizations` 返回当前账号查询权限内的启用机构数量及示例。
需要现有 Bearer 登录鉴权，机构权限复用查询授权规则；`limit` 为 1–20，默认 8。
返回 `total`、`examples`、`examples_only`、`data_availability`，不返回完整目录或查询编码。

`CATALOG_OVERVIEW_METRIC_CODES` 为 JSON 编码数组，最多 100 个，配置默认示例见 `.env.example`。
按配置顺序展示并去重，停用及无效编码自动过滤；不足时不随机补齐，空数组仅显示数量。
示例配置不影响正式目录、语义匹配及查询权限。修改部署环境配置后重启后端生效。
目录当前没有可复用分类字段，因此首版不生成类别或假设业务覆盖日期；实际数据需查询确认。
无数据库结构变更，不依赖真实数据湖取数，未添加跨用户摘要缓存。

## 数据可用日期

`POST /api/v1/data-availability` 受登录、查询就绪状态及机构权限约束。
按数据湖业务日期 `data_dt`（MySQL标准表为 `stat_date`）去重，不使用加载日期 `etl_date`。
未指定指标时不附加指标目录条件；指定指标或机构时校验正式目录并增加绑定条件。
未指定机构时取授权目录范围，显式越权机构拒绝。日期空值排除，不校验指标值或筛选最新批次，
因此它回答“哪些日期有记录”，不保证每项指标值有效。实际取数仍保留原有有效值规则。

请求包含可选 `metric_codes`、`org_codes`、`start`、`end`、`match`（默认 `any`）、
`page`（默认1）、`page_size`（默认10，上限50）。未指定时间表示不限制日期，不能猜测年份。
`any` 为至少一项有记录；`all` 为所有所选机构指标组合均有记录，需要同时明确两侧且最多100个组合。
响应只含一个日期汇总组，不展开逐项覆盖表。总数、最早最新及当前页由同一条SQL统计。

前端用自然语言展示总数与日期，较多时明确仅列部分，旧历史不再堆叠表格。
无结果直接说明；未完成或失败不作为无数据。未新增缓存或表。

数据覆盖查询随版本内 builder 发布，无独立 SQL 文件或登记配置。MySQL 查询超时沿用现有配置，
Inceptor 依赖部署驱动与服务端超时。大范围日期统计仍需结合实际数据规模评估性能。


### 按机构和日期发现有记录的指标

`data_availability` / `POST /api/v1/data-availability` 新增 `dimension`：默认 `dates` 保持日期查询；
`metrics` 按授权机构、业务日期及可选指标条件查询有记录的正式启用指标。
例如 `{"dimension":"metrics","org_codes":["320000000"],"start":"2026-06-30","end":"2026-06-30"}`。
单次 SQL 去重计数并分页，响应 `mode=metrics`、`metric_count`、`items`（指标编码和名称）；
默认每页 10 项、最多 50 项，按编码稳定排序。前端用自然语言显示总数及本页名称，不展开日期表。
未指定时间不自动补日期；范围内至少一条记录即计入，不保证每个机构、日期都有有效数值。
此模式仅支持 `match=any`，共同日期查询仍使用 `dimension=dates`。
升级须同步 Agent、前后端和实际持久配置中的 `data_available_metrics` 模板登记，
部署对应方言的 `data_available_metrics.sql`；无需建表或数据库迁移。


### pi 工具选择与基础查询边界

高层任务选择由 pi 负责。基础查询任务直接以 `LOGICAL_DSL` 阶段创建并执行，不调用意图或槽位模型，
也不执行归因、异常洞察等任务分支。目录、日期、操作组合和权限校验保留；不支持的操作组合在
规划阶段拒绝，不能降级普通取值。历史 `INTENT_ROUTING`、`SLOT_EXTRACTION` 等阶段、旧任务和结果
仍可读取，不迁移或删除既有数据。

`POST /api/v1/data-availability` 为 pi 提供专门覆盖查询：`dimension=metrics` 返回范围内有记录的正式指标，`dates` 返回有记录的日期；二者不承诺每天均有有效数值。结果包含查询范围、总数和分页，继续按当前用户权限执行只读 SQL。

升级时重启后端与 agent。仓库默认 prompts 已移除 `intent_routing`；旧持久配置中的该项在加载时忽略，不再显示为可用提示词。不要覆盖自定义模型连接、凭据或其他提示词。
