# Ask Metric 智能助手服务

可选主题批量查询通过 `AGENT_TOPIC_QUERY_ENABLED=true` 启用，默认关闭，原有工具始终保留。输入输出、目录批量绑定、日期与复用规则见[主题查询选择与执行契约](../docs/主题查询选择与执行契约.md)。

基于 pi AgentHarness 原生运行时（`@earendil-works/pi-ai` + `@earendil-works/pi-agent-core`）的问数代理服务。
pi 是唯一的 Agent 运行与对话控制核心：会话、模型上下文、压缩、执行状态与恢复全部使用原生能力
（本机 `JsonlSessionRepo` / 共享库 `StorageBackedSession` + `main` lane）；本服务承载鉴权、可信输入绑定、原生接线、Schema 驱动的业务 Frame 及页面投影。
三实例的配置、数据库迁移、兼容边界与其他待改造模块见[三实例共享会话配置说明](../docs/三实例共享会话配置说明.md)。默认本机模式保持不变。

新会话统一使用 `semantic_v2` 业务协议，已贯通精确查询、条件准备、确认、历史重显、复合目标、比较排名、覆盖发现、正式结果计算及结果驱动规划。
`fixed_v1` 协议及 `AGENT_BUSINESS_PROTOCOL`、`AGENT_COMPACT_TURN_ARGS` 配置已退役，不再是配置回退选项；
旧 fixed 会话保留历史消息、工具回执与结果展示，仅只读查看，继续提问返回明确的只读状态，在途旧操作不再自动恢复。
问数与多轮上下文的当前实现见[实现说明](../docs/pi-semantic-task/implementation-multiturn-context.md)，对话验收契约见[研发说明](../docs/问数与多轮上下文重构研发说明.md)。
实现、检查及回退见[阶段4说明](../docs/pi-semantic-task/implementation-phase4.md)，可复制问法见[手工验收案例](../docs/pi-semantic-task/manual-acceptance-phase4.md)。
Agent 的业务取数只调用 FastAPI 后端受治理接口并透传用户 Bearer，目录校验、权限裁剪、
SQL builder 生成和执行与受控计算全部保留在后端；Agent 仅在共享会话模式下执行自身持久化 SQL，不执行业务取数 SQL；Frame 仅保留字段、结果引用和摘要，结果快照按需读取。

`develop-ws` 的普通文本问数使用直接工具循环：`metric_search` 找正式指标，`metric_query` 查询，
模型根据真实差异决定是否补查，用 `analysis_calculate` 比较已取到的同指标事实，
用 `analysis_chart` 选择已有来源配图，再直接撰写正文。
宿主通过内部 `analysis_answer` 校验正文与图表。它不再经过
计划、Frame 许可和多层报告修复；工具内部仅生成当前批次执行所需的后端参数。
`analysis_read` 只能读取当前分支中出现过的运行，后端重新核验权限和会话归属。
已明确选择机构时，报告可传 `requested_org_codes` 供后端核验覆盖范围。该字段不授予查询权限。
查询回执可选的 `comparison_groups` 仅关联同口径的可见事实，标明比较对象、期间、方向与增幅可比性。
没有可比事实时不提供该组。下钻候选仅指向已授权的目录关系，不证明分项可加。
正式归因回答用 `diagnosis` 选择事实，用 `interpretations` 分段交付模型撰写的解读及其证据引用。
后端逐段核对本轮已展示的来源、机构和比较基期。未通过的段号由 `invalid_interpretations` 返回。
比较与可比原值冲突时返回 `invalid_comparison`。两类反馈在本轮共用一次模型修正机会。
模型只交付了事实表时，后端用 `missing_interpretation` 提示补写解读。
仍缺少解读时交付事实并标明未完成。旧客户端可省略解读字段。
升级时先更新 Python 后端，再更新 Agent，回退时顺序相反。

结果计算只提交被比较与参照事实的引用，跨机构须同日，跨日期须同机构。后端复用已有
Decimal 计算与回执存储，报告重新核对全部输入来源，不重复查询，也不接收任意公式或手填业务值。
当前支持同一正式口径的原值差额及正基期相对增幅；原值协议下比例编码不明仍可作上述算术，不能解释为百分点。名次只提供差额，零或负基期不输出相对增幅。
算术比较不证明机构贡献或业务原因，贡献仍需正式汇总关系。升级时先部署后端再部署 Agent；
旧报告请求省略新增的 `calculation_refs` 字段即可继续使用，无需数据库迁移。
指定统计期没有数据时，`metric_availability` 按已授权指标和机构读取真实可用日期；报告中引用的日期
由后端重新查询确认，只用于说明，不替换原统计期，也不生成金额或排名依据。
普通指标取数和日期发现共用 `target_change.organizations` 声明目标机构。点名时提交 `mode` 和 `names`（名称、别名或正式编码），可省略 `scope=named`。全体有权农商行用 `mode=replace` 和 `scope=all_banks`，可用 `exclude_names` 排除机构。
模型依据本轮问题、账号资料和已授权历史明确选择机构；工具不再按历史第一/最后一笔查询或账号自动选取。
旧 `current` 参数不再执行，可按参数反馈修正后继续；旧会话仍可读取。历史集合只保留语义，下次查询重新解析权限与签名。
已查到数据后的自由正文直接接到同一报告校验工具，不再额外调用模型包装正文。
尚无本轮查询或鉴权读取来源时，请求要求模型显式选择调查工具或普通回复工具；澄清和目录解释
通过 `respond_without_business_action` 交付，避免自然澄清正文误入必须有来源的报告入口。
模型兼容配置显式指定 `tool_choice=auto` 时保留该配置，仍由提示词引导选择上述入口。
已有来源后仍保留报告数值、来源和权限校验，不根据正文措辞自动改走普通回复。

完整证据留在原生回执，模型只接收保留引用的紧凑表格、定义及缺口。
首轮和追问按本次返回的正式指标编码分别传递单位、取值口径及已确认的比例编码。普通查询在任务快照和数值回执中保留该指标的来源编码与取值口径。
新查询从目录读取 `metric_terms.unit` 和取值口径 `value_basis`。
正文引用 `{{e1.v1}}` 时，后端按该事实的单位生成展示值。金额按已登记的元、万元或亿元换算为万元，最多两位小数；数量沿用登记量词。明确要求原值时使用 `{{e1.v1|format=raw}}`。
单位未维护时保留原值并说明缺口。历史 `source_raw_v1` 回执按签发时的定义解释。
普通问数正文由后端依据正式指标确定默认展示格式；源比值（ratio）乘100，已是百分数（percent）直接展示，均最多2位。已核验比例绝对差使用百分点；编码未知保留紧凑数值并注明口径待确认。
工具计算的增幅按已确认百分数最多2位展示。去掉尾零，不添加“约”；非零小值仍用界限表达，不显示为零。
正式比较值支持 `{{e1.v1|change}}` 和 `{{e1.v1|signed}}`。前者由后端根据原值写出增加、减少或持平，后者保留带符号的数值。表格中单独的数值引用也可直接展示原符号。
格式选项随真实引用提交为报告的`value_formats`，服务端返回`value_presentations`及行内`value_presentation`，
不修改事实或计算值。未提交格式选项的旧请求沿用原协议；`cite`手写金额只接受确定展示结果，不放宽数值容差。
明细表“指标值”按约定截断展示`raw_value`，绝对值不小于1最多三位小数，小于1的非零值最多三位有效数字，支持核验完整原值。指标目录维护接口将显式提交的 `unit` 写入 `metric_terms.unit`。
旧会话按保存时的单位与编码展示，不改写历史结果。先升级后端，再升级 Agent 和前端；无需调整表结构。
回退时先停用新 Agent，再回退后端与前端；旧后端不支持新格式请求，不能混用版本。
分析方法通过已有 `business_skill_read` 按需读取。
最近已完成回合先重新核验权限，再保留问题与正式回答；来源条件单独放入模型参考资料，
不追加到历史助手正文。中间目录与纠错过程不再挤掉整轮上下文，本轮调用保持完整。
默认保留最近三轮；更早的回指通过已有 `session_history_read` 分页定位和分段读取，
`analysis_read` 再从当前分支成功回执定位来源、复核原回合权限并向后端重读，返回本轮引用。
历史正文仅帮助找回条件和运行身份，不代替可交付事实；不扩大常驻历史窗口。
追问默认沿用已确认的实际统计期；不同指标原本日期
不同时分别保留，不能静默换成最新数据或拼成同日比较。
首次取数采用后端已解析的原文明确日期；目标期查空后可另查参考期，但保留原目标缺数回执。
已有本轮证据时通过报告出口交付，预算内仍可定向补查；走错普通回复出口不占报告正文的修正次数，总工具预算仍有效。
用户明确要求报告时，`analysis_answer` 可用已执行的方案提交 `report`，也可在 `body` 或 `diagnosis`
上设置 `document_kind="report"`，以 Markdown 一级标题开始专题正文。整理上文先通过 `analysis_read`
重新核验所指来源。正式完整的报告回执带 `report.presentation.document_kind="report"` 及
`document_title`，聊天界面据此提供 PDF 下载。普通回答和部分结果沿用原有展示。
报告数值错误沿用一次修正预算；仍失败时，后端按独立段落或章节重新核验，保留有效结论，
省略无法核实的结论及其依赖。没有可靠正文时简洁说明分析未完成，完整数值保留在结构化明细，
不把整份回答替换成逐指标播报，也不额外调用模型或重复取数。查询成功但原始结果确实为零行时，保留已核实的缺数说明；
单位不明、解析失败或接口报错不视为没有记录。跨机构比较使用分别授权的来源，报告层不要求机构集合互相包含。
鉴权失败立即停止，无法完成的回答如实交付未完成状态；数值校验不等于证明业务因果。
取数后的模型终态异常复用已有部分交付工具：保留现有重试顺序，仅对本轮新查询重新授权，
交付已核实内容或简洁的未完成说明，完整数值继续通过明细查看。该内部动作不向模型开放，不追加查询或模型请求；仅有历史结果、未解决的来源错误、
用户取消和上下文溢出不自动转成事实报告。重新核验失败时不输出缓存数值，并保留服务错误类别。

局部保留和简洁兜底使用 Agent 到 Python 的可选内部参数 `preserve_valid_conclusions`、`concise_incomplete`。
先升级 Python 后端，再升级 Agent；回退时先回退 Agent，再回退 Python。省略新参数的旧调用仍沿用原协议，冻结的 r2 前端无需更新。

每个请求持久化 `executionFlow=inquiry_v1`，升级前在途操作和结构化澄清点击仍走原路径。
后端 `execution_mode=inquiry` 只允许分批覆盖问题，指标签名、权限、范围、幂等和取消不变。
无需数据库迁移或新依赖。原 Frame 链路的说明保留在 [通用分析底座实施说明](../docs/通用分析底座实施说明.md)。

### 查询目标与排名比较范围

普通问数首次取数须声明 `target_change`。追问只换机构时用 `mode=update`、`base_ref` 和 `organizations`，其中 `mode=replace` 替换名单，`mode=add` 追加。省略 `organizations` 沿用机构，完全不变时用 `continue`。未改动的指标和已核实的单一统计日由宿主继承。

`required_metrics[].org_names` 只限制目标内每项指标的覆盖，分配不同指标时须覆盖所有机构。顶层 `scope/org_names/date` 只限定本批取数。两者都不能变更目标。点击确认及旧在途协议保持原校验。

查询方案通过 `topic_query` 批量取数。独立提问未指定机构时省略 `scope` 和 `org_names`，按登录账号所属机构取数。追问只更换指标或日期时使用 `scope=inherit` 沿用已确认的机构。点名比较使用 `scope=named` 和完整机构名单。首次请求 `scope=all_banks` 时，`scope_source` 须摘录本轮用户指定成员行集合的原话，由后端核验。后端仅给出候选名称时，结合完整原问纠正参数后再取数。已确定的成员行范围可沿用。上线时先更新 Python 后端，再更新 Agent。成员行排名可展开同业样本，省级汇总报告使用正式汇总机构的数据。

条件筛选使用 `metric_query.criteria`。本轮明示的门槛可通过 `source.kind=quantity` 和原文摘录绑定，换机构或期间时可用 `inherit` 沿用父目标的条件。对于正式比较指标，只有增减方向时可用 `positive_change` 或 `negative_change` 表达零边界。是否命中由后端按同机构、同日的原始事实计算，缺数机构单独列出。

`method=ranking, scope=all_banks` 可查询包含主机构的授权农商行集合，比较范围不替换后续追问的主机构。集合由后端重新解析和签名；权限变化、目标不在集合、日期不符仍须按正式错误处理，不能用单机构值冒充全省排名。其他目标外参考取数继续使用 `independent`。

普通目标协议下，单机构主目标执行 `ranking` 而未显式提交比较范围时，默认使用包含主机构的授权农商行集合。主目标与统计期不变，显式比较范围仍优先；权限拒绝不降级为另一范围。正式排名指标的直接读取使用 `observe`。知识检索和方法读取重复返回同版本内容时不算新进展；新主题、版本变化、权限失败和暂时故障仍分别处理。

工具完成日志记录受限的业务状态及错误码，不记录输入、结果正文和凭据。删除会话后可按 request/session/operation 关联区分参数拒绝、正常缺数与执行失败；完整业务证据仍以受归属保护的原生回执为准。

## 本地运行

获授智能配置模块的用户可在「智能配置 → skill管理」查看部署内的 Skill，当前普通问数接入
`inquiry-analysis`，支持修改正文、保存和恢复默认，其他 Skill 仅供查看。
管理接口位于 `/skills`；写入由后端 `/api/v1/model-config/authorize-write` 复用现有
配置写入开关与管理令牌规则。升级时先部署后端，再部署 Agent 和前端。
人工正文保存在 `AGENT_DATA_DIR/business-skills.json`，部署内的 `skills/` 保留默认版本；
备份及升级时保留数据目录。保存后无需重启，后续轮次使用新方法，运行中的请求保持本轮快照。

普通问数先按本轮原问检索已有业务知识，取数后按本轮实际指标补充相关资料，不自动续接上一轮主题。
资料不足时，模型可在取数前使用 `business_knowledge_search`，结合本轮问题及已授权历史明确检索主题。
两条入口复用现有检索接口，每次最多 3 条、总计 8000 字；显式检索计入调查预算，不要求每问调用。
本轮知识保留供模型继续调查，旧轮正文不带入下一轮；新轮读取当前启用内容。只取相关正文，不复制候选目录或助手草稿。
知识用于分析方法，不能替代正式口径和事实。取数与配图共用正式来源，补查仍按当前权限执行。
分析主动配有助理解的图；两个机构同日同指标的数据也可自动生成比较柱图，简单单值不强制绘图。
表格与图表可以同时交付。意图要求只用文字或表格时，报告显式传 `charts: []`。指定图表时使用所选图表，省略选图时可自动配图。流式正文可以先展示，自动配图等到报告参数完整后确定。
排名回答的自动比较图按已核验的主榜名次展示正文引用的上榜机构。多条件机构筛选逐行列出命中名单和各项条件值，该表段的 `chart_refs: []` 仅用于自动选图，完整依据仍在 `evidence_refs` 中。正式报告通过 `report.presentation.default_result_view: "table"` 告知客户端默认以表格展示明细。
旧报告仍按原结构兼容显示。

```bash
npm ci
cp .env.example .env   # 按需修改
npm run dev            # 默认 127.0.0.1:8020
```

常用检查：`npm run typecheck`、`npm run build`、`npm run test`。

## 会话问数日志

`GET /query-logs` 按会话返回运行摘要，参数为 `search`、`range=today|7d|all`、`errors_only=true|false`、`page`、`page_size`；统计覆盖全部筛选结果。`GET /query-logs/{session_id}` 返回按用户提问划分的问答轮次、模型及工具步骤、请求关联和查询任务编号。同轮多个查询任务及自动重试合并展示，尚未取数的模型失败也会保留。

接口只读原生会话账本及可兼容的旧会话，不恢复在途执行、不调用模型。当前账号归属和历史结果权限沿用聊天接口校验，测评会话不混入日志。查询 SQL 和参数仍由前端按任务编号读取后端受控接口；没有会话账本的独立后端任务不拼造为会话。

两个列表均支持按最近活动时间排序（`order=desc|asc`），通过 `org_code` 和 `user_id` 筛选提问人归属。会话日志的 `status` 按末轮状态筛选，`errors_only=true` 只选含失败轮次的会话。获授问数日志的账号可传 `include_anomalies=true` 读取当前页会话的 `anomaly_count`，传 `anomalies_only=true` 在分页前筛出含失败轮次或过程异常的会话。过程异常不计入失败轮数，诊断记录仅计所选期间内、尚未过期的最近 100 轮。

`GET /query-logs/diagnostics` 与会话日志共用问数日志模块权限。仅具有全行数据范围的账号可跨用户查看日志，其他账号只可查看本人会话。指定 `order` 时按活动时间排序，翻页传上次返回的 `next_cursor` 作为 `cursor`。切换筛选或顺序时清空游标。`session_name` 搜索会话名，`status` 匹配期间内任一轮次，`anomalies_only=true` 只选存在过程异常的会话。页面三项统计按本页计算，`anomaly_sessions` 为筛选结果中有过程异常的会话数。

未填写搜索词时，日志列表默认只使用会话摘要，保留登录和会话归属校验，不逐笔回查历史任务或解析机构范围。JSONL 模式首次读取或文件变更时从账本生成摘要，复用同账号下未变化的已结束会话摘要。进程重启后重新生成，不新增索引文件。统计覆盖筛选后的全部会话，翻页不改变统计口径。

全文检索和会话详情按当前权限核验回答，摘要缓存不保存回答、任务回执或授权结论。每个 Agent 实例的日志读取最多同时发出 8 个任务或机构复核请求。排查列表性能时，管理员可查看 `query_log_audit_access` 中 `action=list` 的 `timings_ms.total_ms`（Agent 接口总耗时，包含 `auth_ms` 登录校验）。页面的平均响应耗时统计的是历史问答。

无需新增表或修改现有表结构。新增工具耗时映射保存在既有请求 JSON 值中；历史耗时无法可靠关联时返回空值，不估算。共享数据库模式使用现有只读会话快照，本地模式直接读取 JSONL。升级先部署 Agent，再部署配套前端；旧查询任务接口继续保留。

## 冻结前端的执行阶段兼容

执行过程沿用 V3 的 `execution.model_phase`、工具回执与终态快照。模型思考、工具参数和待校验草稿不再产生 `streaming`；只有正式回执或经过既有来源、权限核验的正文预览开始交付后，才进入该阶段。回答工具的 `tool_start` 不作为用户进度，原始调用和失败回执仍保留；已经交付后，内部收尾不再让阶段退回查询。真实失败后的自动重试仍显示等待，超时事实、恢复结果和计时口径不变。

阶段变化与真实超时保存到既有请求关联中的 `execution`，写入按请求串行，并在保存最终统计前完成检查点写入。后端可选标记 `answer_started` 用于恢复时区分已交付正文与旧版本的模型流输出，冻结前端无需读取此字段；旧记录缺少该标记时不推断已进入回答阶段。重连过滤较旧、重复和其他操作的阶段事件，最终快照发布后不再接收中间进度覆盖。无需前端重构或重打包、数据库迁移、模型参数或超时阈值调整；回退 Agent 后原有字段仍可读取。

## 配置

见 `.env.example`。默认示例指向 DeepSeek 官方 OpenAI 兼容接口
（`AGENT_MODEL_BASE_URL=https://api.deepseek.com`、`AGENT_MODEL_NAME=deepseek-flash`）；
`AGENT_MODEL_API_KEY` 需填入 DeepSeek API Key，支持 `ENC[SM4:v1:...]` 密文，格式与后端
`backend-next/src/ask_metric/core/config_crypto.py` 一致，主密钥经
`ASK_METRIC_CONFIG_SM4_KEY_FILE`（推荐）或 `ASK_METRIC_CONFIG_SM4_KEY` 提供。
如改回行内网关，同步调整 `AGENT_MODEL_BASE_URL`、`AGENT_MODEL_NAME` 与
`AGENT_MODEL_EXTRA_BODY`（官方接口的 thinking 开关与部分网关的 `enable_thinking` 不同）。

行内模型使用 `accessKey` 鉴权时，设置 `AGENT_MODEL_AUTH_HEADER=accessKey`、
`AGENT_MODEL_AUTH_PREFIX=`；密钥仍由 `AGENT_MODEL_API_KEY` 提供。接入层同时把密钥交给
原生 SDK 并按配置发送鉴权头，自定义头模式不会额外发送默认的 `Authorization: Bearer`。
后端合成模型检查通过后，还需验证 Agent 的实际提问；两者使用不同的模型调用实现。

业务工具的通用 JSON 值通过 `anyOf` 分别声明字符串、数字、布尔、空值、对象和数组，
兼容 Outlines 网关对工具参数的解析；保留原字段描述和服务端业务校验。
接入验证需携带完整工具定义并覆盖实际使用的 `tool_choice`，简单工具样例不能替代这项验证。

`AGENT_MODEL_TOOL_CHOICE_POLICY=native|auto` 默认 `native`，保留宿主要求的工具选择策略。
部分兼容服务在 `required` 模式返回错误而 `auto` 可用时，可显式配置 `auto` 并重启 Agent。
该配置只调整模型请求参数，严格工具 Schema、任务许可、机构权限与答案证据校验仍然生效；
不能用它绕过工具调用或直接交付无证据的业务答案。

压缩配置只映射原生 `CompactionSettings`（`AGENT_COMPACTION_*`），启动时校验
`reserveTokens + keepRecentTokens < contextWindow` 且 `maxTokens < contextWindow`，不成立即拒绝启动。

旧 Frame 路径的普通取值可用 `AGENT_DIRECT_QUERY_DELIVERY=on|observe|off` 控制最后一轮模型总结：默认 `on`，
只有当前计划、全部目标、正式结果、完整性、当前授权及纯结果交付要求全部核验通过才直接交付。
分析、解释、排名、计算、未知语言要求、混合工具批次及不完整结果继续原流程；权限失败或执行未知
分别停止/回查原命令，不交给模型绕过。`observe` 记录资格但仍由Pi回答，`off` 关闭新operation直接交付。
接纳时冻结策略；版本化答案随真实工具回执持久化，关闭后仍能刷新和恢复已保存交付，不伪造模型消息。

旧 Frame 路径的 `AGENT_MODEL_CONTEXT_VIEW=compact_v1|raw` 默认 `compact_v1`：普通查询仅去除完全重复的表示；
已识别的成功分析回执采用工具生成的模型正文，完整绑定、计算及恢复明细仍保存在原生记录，
模型保留证据引用、机构日期、缺口、补查和报告依据。不兼容正文保留完整回执。
Skill 全文留在首次可见的读取回执，动态业务状态仅放在发送尾部，减少前缀缓存失效；授权校验保持实时。
`AGENT_SEMANTIC_PROMPT_VARIANT=compact_v1|full` 默认 `compact_v1`，
合并重复规则，工具集合和严格Schema不变。三项配置非法值拒绝启动，修改后重启服务。
这些旧配置不切换 `inquiry_v1` 主流程；新流程回退需恢复对应服务版本，并保留可读取新回执的历史投影。
无需业务数据库结构迁移。验收、完整性与权限边界见[Token优化实施说明](../docs/token-optimization.md)。

模型超时分两个阶段：`AGENT_MODEL_FIRST_RESPONSE_TIMEOUT_MS` 控制发出请求后首次有效输出的等待，
`AGENT_MODEL_STREAM_IDLE_TIMEOUT_MS` 控制开始输出后相邻有效输出之间的空闲时间，均默认 30000 毫秒。
非空文本、思考及工具参数增量均刷新空闲计时；响应头、开始事件、空增量不算进展。
`AGENT_MODEL_SLOW_NOTICE_MS`（默认 12000 毫秒）控制界面的慢响应提示。首次输出前或输出中途持续无进展时提示，
模型恢复输出或退出该次调用时清除。阈值需低于相应超时时限。该阈值属于界面运行参数，文件和数据库业务配置模式都从 Agent 启动配置读取；启用 Nacos 时在 Agent runtime 配置中设置。
持续输出不会因整次调用达到固定总时长而中断；首次响应超时或输出停顿（`MODEL_STREAM_IDLE_EXCEEDED`）
按既有模型重试配置重试未完成的生成，默认最多一次。截断或中断的工具参数不执行，已完成的工具不重放。
超时重试耗尽后，重新授权本轮已有证据，生成简短事实摘要并说明后续分析暂未完成。完整已核验结果可展开数据明细查看；没有可用证据时保留超时失败状态。
此摘要使用新增的 `fallback_summary` 报告字段，部署时先更新后端，再更新 Agent 和前端。

旧 `AGENT_MODEL_TIMEOUT_MS` 仅在新空闲变量未设置或为空白时作为空闲时限后备，语义已从总时限改为空闲时限。
更新后重启 Agent 服务生效，无需数据库或会话迁移。回滚旧版本前核对保留的环境文件：旧版本会重新按总时限
解释 `AGENT_MODEL_TIMEOUT_MS`，且不识别新空闲变量；旧 `MODEL_DEADLINE_EXCEEDED` 历史记录仍兼容展示。

### 通过 Nacos 服务发现接入 Gateway

Agent 支持通过 Nacos 3.x Client API 自行注册临时实例。需使用服务发现的节点在各自的
`agent.env` 中设置 `NACOS_REGISTER_ENABLED=true`，填写 Gateway 可访问的
`NACOS_INSTANCE_IP`，并让 `AGENT_SERVICE_HOST` 监听对应网卡。注册端口默认使用
`AGENT_SERVICE_PORT`。只有对外端口与监听端口不同时才设置 `NACOS_INSTANCE_PORT`。
Nacos 地址、命名空间、账号和 SM4 密码复用已有引导配置。服务名默认 `ask-metric-agent`，
分组默认 `DEFAULT_GROUP`，集群默认 `DEFAULT`，与 Gateway 的服务发现配置保持一致。

Agent 监听并通过现有就绪检查后注册，每 5 秒续约。实例过期后会重新注册，正常停机时注销。
Nacos 中的健康状态表示临时实例仍在续约，应用就绪状态通过 `/health/ready` 检查。
切换 Gateway 前，从 Nacos 服务列表确认各节点已健康注册，并验证 Gateway 将
`/api/agent/**` 优先转发给 `lb://ask-metric-agent`，剥掉两级前缀后访问 `/health/ready`。
单体代理部署默认关闭实例注册。读取 Nacos 启动配置仍由 `NACOS_CONFIG_ENABLED` 控制。

## 接口（协议 V3）

- `GET /health`：健康检查（无需鉴权）。
- `POST /sessions`、`GET /sessions`、`GET /sessions/{id}`、`DELETE /sessions/{id}`：会话管理；列表合并原生与旧格式会话后按 `created_at` 倒序，同一时间按 `session_id` 升序。时间字段为毫秒时间戳，`last_active_at` 不参与排序；历史消息由原生记录投影（含工具回执引用），删除活动会话返回 409。
- 批量删除沿用逐条接口及账号归属、活动状态校验；同一用户文件仓库的目录扫描与删除按序执行，避免并发删除使扫描遇到已移除文件。不同用户独立排队，不改变问数执行方式；部分失败仍由前端保留失败项供重试。
- `POST /sessions/{id}/prompt`：提问，SSE 事件流。请求体为 `{protocol_version: 3, request_id, message, answers?, clarification_target?, selected_answers?, time_override?}`；`request_id` 由浏览器每次确认发送生成，重试不变。旧协议请求返回 `CLIENT_UPGRADE_REQUIRED`。
- `GET /sessions/{id}/stream`：只读观察流（断线重连：快照 + 实时事件），不接纳新输入。
- `GET /sessions?view=active` 只返回当前账号正在执行的普通会话，格式为 `{active: [{session_id, operation_id}]}`。空数组表示没有活动操作，不能据此判断上一轮成功或失败。此查询不打开会话、不触发续跑，已加载会话的最终消息通过 `GET /sessions/{id}?resume=false` 读取。普通列表接口保持兼容。
- `POST /sessions/{id}/cancel`：传operation_id停止指定操作，或传request_id取消尚未收到accepted的请求；两者恰好一个。本机模式返回 204；共享库模式返回 202 表示停止信号已接收，持有写租约的实例随后执行。

`answers` 是前端点选已发布字段问题的结构化输入，元素仅含 `question_id`、`version` 和 `choice`，不得携带模型证据、channel 或正式编码。纯点选允许 `message=""`，但必须有非空 `answers`；空文本且无回答仍拒收。实时工具回执携带 `pending_questions` / `answer_receipts`，会话详情及 accepted/snapshot 快照携带当前 `question_states`。

SSE 事件：`accepted`（含快照）、`snapshot`、`tool_start`、`tool_end`、`run_terminal`
（分开表达 `run_status`/`answer_status`/`business_tasks`）、`error`；公共字段含
`protocol_version`、`session_id`，提问流另含 `operation_id`、`request_id`。
模型原始 `text_delta` 不直接交付。Pi根据正式工具事实组织解释与分析；完整普通取值由宿主核验后复制后端正式正文，
按目标组织结构块，答案随真实回执保存并统一投影到实时、历史和最终快照。宿主不进行数值推理或另建对话运行时。
已校验的 `READY + execute` 和 `REUSE_RESULT` 必须接续原生执行/回读工具；模型在此处的提前确认响应会转换为该Frame的确定下一动作。
失败不自动重试。步骤结果可提前展示，不能把中间成功当成整轮完成。
新用户消息持久化 `businessProtocol=semantic_v2`，投影返回 `business_protocol`，历史、重连与实时正文保持一致；旧 fixed/frame 历史只读兼容。
`run_terminal.timings_ms` 在提问流中记录鉴权、外层模型、工具和总耗时，另有
`first_visible_ms`（首次发送回答正文）与 `model_first_token_ms`（各次调用首次输出）。
首字指标在服务端发送 SSE 时记录，不含网络和浏览器渲染耗时；同名字段写入 `agent_request_timing` 日志。
`agent_tool_call` 的 `executed` 和 `finished` 阶段通过 `tool_call_id` 对应实际工具执行；
`finished.duration_ms` 记录工具执行耗时，`execution_outcome` 区分 `returned`、`threw`、`aborted`。
`returned` 只表示工具返回，业务是否成功仍看正式回执；准入拒绝或参数校验失败不记录执行耗时。
这些日志只保留参数摘要，不记录工具结果或异常正文；模型等待和浏览器渲染不计入工具耗时。

回答流式开关 `AGENT_ANSWER_STREAMING` 默认 `false`；启用此体验需设置 `true` 并重启 Agent。开启时，提问流与重连观察流增加
`answer_delta`（`call_seq`、`mode: text/reply`、累计 `text`）与 `answer_reset`（同调用撤回）；
仅向请求头声明 `X-Agent-Answer-Streaming: v1` 的新前端发送，旧页面继续原事件序列。
模型通过 `analysis_answer.body` 或 `diagnosis` 提交的完整段落复用报告接口核验权限、来源、数值和单位后展示，不发送原始事实引用。
普通 assistant 文本可能仍是规划，不直接流出；旧自然正文兼容路径继续通过正式回执交付。
每条观察流至多一个预览请求在途，合并等待期间的累计前缀；不追加模型调用、日期查询或人为打字延迟。
查询方案提供本轮的分析说明、关联指标和取数规则。业务人员可在方案说明中维护哪些指标适合比较、何时使用表格或图。回答按问题和已取得的证据组织；较长正文可按自然段分批核验，最终回答仍完整核验。
同一次模型尝试、相同来源上下文中，只核验新增的完整段落；来源、焦点、计算或绑定变化时重新核验全文。
后端每次仍检查来源权限与元数据，正式报告不复用预览结论。确定的段落错误停止该前缀的重复预览；临时服务失败只在后续完整片段到达时有限恢复，不增加模型或业务查询重试。
工具参数完整且允许自动配图时，预览可附带与已核验段落对应的图表。前端按帧更新正文；用户上翻后停止自动跟随。最终图表以正式回执为准。
详情与快照的 `answer_stream` 标识当前有效的 `call_seq` 和 `mode`，无有效预览时为 `null`；每次模型尝试使用独立序号。
同一活动操作、同一有效尝试的重连快照保留已显示预览，重试或失效时撤回，最终快照整体替换。临时文本不参与存档、复制或导出；
GET 重连从活动执行继续观察，不重新提交提问。停止后关闭临时投影，刷新以原生持久化会话为准。
取消发生在工具执行或首个模型响应前时，历史投影从原生 operation 终态恢复停止提示，并关联到对应轮次；不额外保存一份聊天状态，也不覆盖已经正式交付的回答。
部署时先更新后端报告的 `preview` 接口，再更新 Agent 与前端；关闭开关并重启 agent-service 即回退到最终快照展示。

模型统一以 semantic_v2 版本2协议调用 `resolve_business_turn`：新查询按 `target.query` 一次提交结构化机构、指标、时间、取数方式及操作；历史继承和局部修改使用 `operations`，排序修改提交结构化 `queryOperation`。程序绑定正式身份与权限并生成既有执行参数，结构化路径不再二次解析排序描述。原生会话和业务 Frame 不改写。
协议格式见[语义任务协议](../docs/pi-semantic-task/protocol.md)。
存贷款专项及通用分析在同一入口的衔接见[经营分析扩展](../docs/pi-semantic-task/enhanced-analysis.md)。

提议的字段及类型来自能力契约，值仍由业务服务核验目录、来源和权限；机构集合和下辖范围使用固定范围结构。
参数纠错须保留同一来源及本轮全部有效变化。已核验的候选确认独立保存；未完成的修改如实保留，不能靠省略字段绕过恢复。正式指标错字的自动纠正、原文审计与排名证据校验见[确认与恢复契约](../docs/business-context-reference-recovery.md)。
空授权范围、不支持的查询组合和不支持的覆盖查询范围返回 `retryable=false`；宿主结束本轮业务动作并交付原因，下一用户轮可继续新请求。
确定失败修复和完整日期表达解析规则继续生效。

历史二期真实模型对照脚本（旧格式兼容研究；不代表固定入口的模型验收）：

```bash
node --env-file=.env --import tsx scripts/check-compact-turn-args.ts --live --repeat 3 --supplementary --report /tmp/compact-phase2.json
```

报告区分语义回归、首调用输出 token、首字时间及未完成的真实页面/数据库工具治理门禁。
不带 `--live` 仅列计划，`--self-check` 离线核对门禁统计。验收结论见 `../docs/verification/`。
`--concurrency 1..3` 控制独立用例对的并发，默认 1；每个用例旧/新仍串行对照，每轮全部完成后再重复。性能对比须保留报告中的并发设置。
`answer_stream_started` / `answer_stream_reset` 日志只记录请求、调用编号和撤回原因，供统计撤回率。

真实模型开关对照（业务后端为隔离合成桩，不验证真实数据库）：

```bash
node --env-file=.env --import tsx scripts/check-answer-streaming.ts --live --report /tmp/answer-streaming.json
AGENT_ANSWER_STREAMING=true node --env-file=.env --import tsx scripts/check-query-intent-v2.ts --live --report /tmp/query-streaming.json
```

对照脚本默认各测 10 轮普通对话与 10 轮业务请求，两侧相邻交替；`--samples greeting-1,original`
可用于小范围复测。延迟统计排除未通过语义或完成检查的轮次，原始失败与撤回仍保留在报告中。

刷新或传输中断后，前端通过 GET 观察原会话，不重新 POST 问题。本机模式的已认证 GET 会恢复原生未完成
operation；共享库模式在其他实例租约有效时只读观察，租约过期后才可接管。是否存在 `current` 不能用来判断当前进程是否已有执行器。恢复仍使用原 request 和
各业务阶段的幂等键。新 Frame 澄清通过现有输入框补充，由 Pi 输出结构化变化；`clarification_target` 和 `selected_answers` 仅保留旧卡片协议兼容。输入框不新增模式开关。

除 `/health` 外均需 `Authorization: Bearer <后端访问令牌>`，身份每次请求经后端
`/api/v1/auth/me` 校验，不使用短期缓存。本机模式会话以原生 JSONL 持久化在
`AGENT_DATA_DIR/native-v1/u_<身份哈希>/`（默认 `./data`，生产为 `/var/lib/ask-metric/agent`），
重启后恢复；同一数据根只允许一个写实例（启动时 PID 锁保护）。用户令牌只保存在内存。
本机模式下，旧格式 JSON 会话（`AGENT_DATA_DIR` 根目录的 `*.json`）保留只读展示，不可续跑、不再写入。
共享库模式的历史、名称和执行状态保存在应用库；启用前必须执行增量迁移并核对旧历史导入，不把本机历史自动合入共享列表。配置及回退边界见[三实例共享会话配置说明](../docs/三实例共享会话配置说明.md)。

## 通用多轮业务上下文

默认工具：`resolve_business_turn`、`business_context_read`、`execute_business_frame`、`read_business_result`、
`catalog`、`read`、`business_skill_read`、`business_capability_explain`。

Pi 输出能力、历史引用、本轮字段目标声明、字段变化和执行意图；通用 Schema/Resolver 确定业务事实并验证 READY，
执行工具仅接受本轮 frameId。待用户澄清时，宿主按已保存 Frame 交付问题并结束本轮；新用户回合补充后产生新 Frame。
基础取值、覆盖、排名和计算均经过这条链路，原页面入口不变。
取值与排名通过独立 operation 表达，selection 只表达时间选择。机构集合由后端
`business-context/resolve-scope` 按正式层级和账号权限解析，执行前复核指纹；不使用空机构数组表示全行。

Frame 使用 Pi 原生事务 values 持久化，支持历史分支、独立焦点、CAS、请求幂等和服务重启。
取值快照复用后端 result_id；覆盖/计算快照与 Frame 分开保存。历史发送副本移除大型业务结果，
按引用读取时重新检查当前权限。

目录检索保留最多四项批量读取，失败项及近似候选不能被当作已确认字段。
旧查询工具不再向新回合提供；旧结果继续兼容只读，不重写历史。

完整契约、可复现检查、升级与回退见 [Pi 通用多轮业务上下文](../docs/pi-business-context.md)。
内部目标声明、历史字段引用、确认及恢复契约见 [历史字段引用、确认与恢复](../docs/business-context-reference-recovery.md)。
配套升级后端、Agent、前端，先排空活动回合；不增加依赖或数据库迁移。

运行阶段、计划版本、交付完成条件及恢复预算统一接入现有语义任务账本，详见[运行控制](../docs/pi-semantic-task/runtime-control.md)。业务正文从正式回执交付；目录/Skill 成功不能替代查询完成。旧会话回放沿用相同正文检查，不批量改写原记录。

结构化查询验收（当前真实模型、真实 Python 绑定与内存合成 SQL）：

```bash
node --env-file=.env --import tsx scripts/check-structured-query-model.ts --live
```

去掉 `--live` 仅检查合成目录、机构范围及 SQL fixture。报告记录实际模型参数、规范查询条件和 SQL；不连接实际业务数据库。
