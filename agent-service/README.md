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

普通文本问数优先用已有正式引用调用 `metric_query`。普通 `observe` 取值还可在 `metric_refs` 中提交指标全名、目录别名或已知编码。
首次声明前，`previous_target` 仅表示已授权的上一轮目标，`current_target` 留空。本轮声明后不再展示上轮目标，撤权时不回退。
原问中待确认的指标词通过 `metric_terms_to_verify` 提供，按需用 `metric_search` 核实或澄清，不作为取数引用。`current_question_metrics` 的名称只匹配原文片段，附带的正式定义用于核对用户要求的业务口径和来源。
Agent 通过后端 `POST /api/v1/analysis/catalog/bind` 的可选参数 `resolve_terms=true` 核对当前授权目录。只有整批指标都能唯一绑定时才取数。重名时核对候选，缺少候选时用 `metric_search` 查找。更新时先升级后端，旧调用默认仍按编码绑定。
模型根据真实差异决定是否补查，用 `analysis_calculate` 比较已取到的事实或测算金额，
用 `analysis_chart` 选择已有来源配图，再直接撰写正文。
宿主通过内部 `analysis_answer` 校验正文与图表。它不再经过
计划、Frame 许可和多层报告修复；工具内部仅生成当前批次执行所需的后端参数。
`analysis_read` 只能读取当前分支中出现过的运行，后端重新核验权限和会话归属。
回读原榜可用 `focus.org_code` 和 `focus.metric_codes` 指定机构和指标。高低家数按严格大小计算，同值家数包含本机构。
完整参评范围内仅纳入同日有数机构，按原值计算中位数、金额均值和本行减参照的差额。`mean` 包含本行，至少还有一家时可用 `mean_excluding_self` 和 `difference_from_mean_excluding_self` 对标其他机构。展示前几名不改变统计范围。
明确编码的当日比率只提供中位数和相应的百分点差额。未签发的统计不自行补算。

`analysis_calculate` 复用本轮已查或鉴权回读的事实，两种参数互斥。

- `current_ref` 和 `base_ref` 比较同指标同口径事实。跨机构须同日，跨日期须同机构。返回差额及正基期相对增幅，名次只提供差额。原值协议下比例编码不明时不能解释为百分点。
- `bindings` 将变量绑定到引用，`formulas` 指定测算表达式和展示方式。例如 `{"bindings":{"a":"e1.v1","b":"e1.v2"},"formulas":[{"expression":"a/b","display":"percent"}]}`。同批金额须同日、同正式单位，可跨机构和指标。取值口径按每条公式的实际输入核验，同比、环比和较年初可以分式同批计算。同一公式混用口径时整批拒绝。只允许绑定变量、括号、四则运算、`abs`、`sum`、`avg`、`min`、`max`，分母须为正。比值用 `percent`，金额用 `decimal`。不接受手填数值。引用本轮已有测算时，Agent 将公式展开为原始引用，后端按原值重算。每次展开后限 2 至 20 个绑定、1 至 10 个表达式、最多 6 个查询来源。

后端用 Decimal 运算，交付时按计算回执重新核验全部来源。核对合计时计算总项减分项和，按差额回执的 `is_zero` 判断是否对平，不能用展示精度判断。按指定条件测算的比值和假设差额须标明口径，不能当作正式指标、实际收益或因果证明。组成和贡献仍需正式关系。
升级顺序为后端、Agent，无需迁移数据库。旧参数继续有效。回退先停用新 Agent 请求，保留能核验新测算回执的后端，旧后端不支持新公式及排名引用。
指定统计期没有数据时，`metric_availability` 按已授权指标和机构读取真实可用日期；报告中引用的日期
由后端重新查询确认，只用于说明，不替换原统计期，也不生成金额或排名依据。连续趋势不列离散日期，日期策略见下文「查询目标与排名比较范围」。
普通指标取数和日期发现使用 `scope=named` 配合 `org_names`（名称、别名或正式编码），或用 `all_banks` 查询有权农商行集合。
模型依据本轮问题、账号资料和已授权历史明确选择机构；工具不再按历史第一/最后一笔查询或账号自动选取。
旧 `current` 参数不再执行，可按参数反馈修正后继续；旧会话仍可读取。历史集合只保留语义，下次查询重新解析权限与签名。
已查到数据后的自由正文直接接到同一报告校验工具，不再额外调用模型包装正文。
尚无本轮查询或鉴权读取来源时，模型可选择调查工具或普通回复工具。已有明确待补字段、核实范围、目录结果或本轮正式口径说明时，自然正文可进入相应的普通回复工具。普通回复不能替代权限核实和正式取数。
指标检索词仅包含指标和口径。点名机构无法确认时用 `clarification`、`missing=["organization"]` 和 `org_names` 提交本轮原称。指标检索为空不能证明机构不存在或无权。多候选澄清保留模型引导和正式候选，口径问题中的自然量词可保留，明确金额、比率仍需依据。
机构权限咨询先用 `reply_type=organization_scope`，`org_scope` 可选全部、点名、排除或上轮结果。点名原称放 `org_names`，仅作背景的原称放 `org_context_names`。收到 `organization_scope_read` 后直接撰写自然正文或提交同类型的 `answer`。只问数量时首次传 `summary_only=true`，名单不进入该回执。

跨轮集合运算用 `scope_operation` 代替 `org_scope`。`select` 选择左侧集合，`difference`、`intersection`、`union`、`contains`、`compare` 分别用于差集、交集、并集、包含及比较。`left` 和 `right` 可选择 `authorized`、`named`，或上下文列出的 `h1` 到 `h3` 引用。`result` 是完整结果，`confirmed` 只含明确点名且已确认的部分，`base` 是原范围，`excluded` 是已排除对象。最近一轮可用 `previous_` 加对应后缀。只在用户明确指向已确认部分时使用 `confirmed`。每次都按当前权限复查全部操作数。空结果不扩展为全量，缺失来源须澄清。用户明确按历史集合取数时用 `group_ref`，不会自动把权限清单用作查询条件。

同时问能问哪些数据时附 `metric_request.mode=examples`，只问目录用 `metric_overview`。`metric_discovery_read` 提供确认范围、未决项、指标分组、数量和限制。普通正文无需占位符，在途旧版引用仍可渲染。全局示例不能证明某机构有数。还要求查具体数值时继续正式取数，最后在 `analysis_answer.discovery_answer` 提交这部分说明，业务值只写在 `body`，自然语言补充和正文一起送后端核验。

查记录可通过 `metric_availability` 的 `dimension=metrics` 或 `metric_request` 指定。并集用 `union`，逐家用 `each`，区间内每家都有记录用 `common`。起止日期成对填写。交集按编码核对全部分页，最多读取 12 页，证据不足时明确限制。有记录不保证同日有有效值。查询数值和计算仍须经过 `metric_query` 与正式分析交付。

旧调用在权限追问时仍兼容 `add_previous`、`confirmed_previous` 或 `complete_previous`。普通取数在 `target_change.organizations` 用 `replace`、`add`、`remove` 或 `resolve_pending`，仅有唯一待确认对象时可补入一个编码。依赖整个集合的结论设 `require_complete=true`。机构缺口保留在独立观测和报告中。恢复历史时重新核验身份和权限，历史授权来源不自动成为查询目标。
点名或排除对象未能确认、没有可沿用的上轮范围时，权限咨询与普通问数共用 `organization_check`。收到该回执后用 `clarification` 和 `missing=["organization"]`，模型在 `clarification_request` 中撰写补充请求，可另用 `answer` 写前置说明。兼容原有单段问句。草稿残缺或含未核实的数值、目录候选时在原预算内修正一次。名称未确认不能推断权限，实际拒权和服务故障仍分别处理。

具名机构统一读取后端 `resolve-field` 的 `metadata.members`。按输入位置核对用户原称、授权身份及匹配来源，按编码去重。仅目录精确命中不足以证明当前目标，需有原问摘录、明确编码或已绑定的上下文。自动纠错、近似命中和模型建议仍需确认。旧后端缺少逐项字段时，混合结果只保留有直接依据且能逐一对应的对象，字段矛盾时不执行。

部分核实的 `organization_check` 可同时携带 `confirmed_organizations` 和 `pending`。已确认部分只作为本轮澄清依据和历史鉴权来源，不能用作完整权限范围。仅问数量或排除条件未齐时不提前公布子集或剩余数。逐家观察可保留已确认成员及缺口，筛选、日期覆盖和共同统计日不能用缩小后的集合代替原目标。排名范围不全时只交付独立观测，主题执行和复用保留未完成状态。
点名查询中，未出现在本轮原文的附带背景不参与取证，仍须核对目标及本轮遗漏对象。重复失败的范围或目录参数只限制相同操作，允许修正条件或澄清。首次直答纠正后若发生新的可恢复参数错误，仍可在调查预算内再提示一次。无新取证的连续直答不反复重试。

取得目录后可补查业务知识和正式指标。复述本轮资料中明确提供的金额、比例等口径门槛时，用 `business_explanation` 提交说明。未标明说明类型的自由正文不能仅凭数值和资料相同自动当作口径解释。期间实际业务值仍需正式查询。
模型兼容配置显式指定 `tool_choice=auto` 时保留该配置，仍由提示词引导选择上述入口。
已有来源后仍保留报告数值、来源和权限校验，不根据正文措辞自动改走普通回复。

完整证据留在原生回执，模型只接收保留引用的紧凑表格、定义及缺口。
首轮和追问按本次返回的正式指标编码分别传递单位、取值口径及已确认的比例编码。普通查询在任务快照和数值回执中保留该指标的来源编码与取值口径。
新查询从目录读取 `metric_terms.unit` 和取值口径 `value_basis`。
正文引用 `{{e1.v1}}` 时，后端按该事实的单位生成展示值。金额按已登记的元、万元或亿元换算为万元，最多两位小数；数量沿用登记量词。明确要求原值时使用 `{{e1.v1|format=raw}}`。
新问数回执用 `report_display` 将正文默认金额展示交给模型和测算输入视图。旧回执仍使用原有 `display`。原始 `value`、`unit` 和明细行不变，计算、比较和复核继续使用原值。
单位未维护时保留原值并说明缺口。历史 `source_raw_v1` 回执按签发时的定义解释。
普通问数正文由后端依据正式指标确定默认展示格式；源比值（ratio）乘100，已是百分数（percent）直接展示，均最多2位。已核验比例绝对差使用百分点；编码未知保留紧凑数值并注明口径待确认。
工具计算的增幅按已确认百分数最多2位展示。去掉尾零，不添加“约”；非零小值仍用界限表达，不显示为零。
正文直接列带符号差额用 `{{e1.v1|signed}}`。需要同时展示增减方向和数值时用 `{{e1.v1|change}}`，零值显示持平。已写方向时用 `{{e1.v1|magnitude}}` 只展示幅度。只问升降或回执标为 `direction_only` 时用 `{{e1.v1|direction}}`。格式选项不验证相邻文字的业务判断。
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
`analysis_answer` 通常使用一份必填的 `body`，本轮 `attribution_request` 独立标明归因意图。
普通指标均正常查空时仍用 `body` 说明现有依据的限制，并按原问题提供核对方法或补数建议。只查数时无需建议。已执行的查询和缺数范围由后端复核，不用模型正文签发数据、审批或测算结果。旧的 `missing_inputs` 仍可单独提交。部分有值和执行失败沿用各自交付流程。
兼容旧请求的 `diagnosis`。两份正文相同时只处理一次，内容冲突时按原有预算纠正。
用户明确要求报告时，在 `analysis_answer`
中设置 `document_kind="report"`，以 Markdown 一级标题开始 `body`。整理上文先通过 `analysis_read`
重新核验所指来源。正式完整的报告回执带 `report.presentation.document_kind="report"` 及
`document_title`，聊天界面据此提供 PDF 下载。普通回答和部分结果沿用原有展示。
模型用同一份 `body` 引用筛选结果。每组筛选结论提供可直接使用的 `body_reference` 和原回执的条件、家数。仅汇总时隐藏筛选结果中的命中成员和极值。正式展示仍由后端按原回执展开。
模型根据校验反馈只修正相关事实和依赖结论，仍以同一份 `body` 提交，交付前重新核验全文。最终限定修订只能使用已取得的依据。
纯文字附表的首列序号只用于排版，实际排名仍须关联正式排名依据。金额测算可用 `magnitude` 展示绝对值，不据此生成跨期方向。省略未核实的行或结论时，结果标记为部分可用。
没有可靠正文时说明分析未完成，已取得的数据保留在结构化明细。恢复过程沿用已有回执，不额外调用模型或重复取数。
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

普通问数首次取数用 `target_change` 声明目标，失败后可以纠正。同轮补查可省略或再次声明，已取数的主目标保留原机构和期间，局部取数使用 `scope/org_names/date`。点击确认及旧在途协议保持原校验。

新问数的主期间统一填在 `target_change.time`。追问凭已确认的 `base_ref`，用 `inherit` 沿用固定期间或上轮唯一有效统计日；多日期最新结果不能推定为单日。最近一期用 `latest`，明确要求所有机构和指标均有值的共同日用 `latest_common`。指定期间保留原表达，需换算时连续区间给出起止，离散日期只列日期。宿主在重复判断前统一参数格式。

沿用上轮目标时，已核实的唯一统计日可直接继承。明确重新取最新时仍用最新策略。重复声明完全相同的具名机构时按原编码重新鉴权。跨轮探查日期可先核实覆盖范围，探查本身不改变正式统计期。

月度走势用 `trend`。按最新有效日回看时，`time: {"months": 6}` 表示含截止月的六个自然月，接受 1 至 36，固定截止日加 `end`。年内走势用 `months: "current_year"` 限定今年，或 `months: "latest_year"` 从最新有效日所在年年初起算。今年无值时不会回退到往年。后端问数执行接口仅在 `latest_snapshot` 的趋势查询中接受可选的 `trend_months`，省略时沿用原行为。先升级后端再升级 Agent，回退顺序相反，无需迁移数据库。

日期覆盖只证明有无记录。对同一轮、同一授权机构范围和正式指标，若完整的无界日期并集已排除其他日期，重复筛选不再继续。没有记录或只有一个记录日时可据实说明局限；有多个记录日仍须正式取值。局部范围、未完成分页、共同日期交集和执行失败均不能证明整体缺数。

用 `observe` 读取多个正式差额时可省略 `comparisons`，用 `compare` 计算两期取值时仍需指定期间。归因可直接选择正式指标，也可用 `attribution_refs` 引用历史比较。辅助指标用于分析，贡献按正式分项关系核算。

查询方案通过 `topic_query` 批量取数。独立提问未指定机构时省略 `scope` 和 `org_names`，按登录账号所属机构取数。追问只更换指标或日期时使用 `scope=inherit` 沿用已确认的机构。点名比较使用 `scope=named` 和完整机构名单。首次请求 `scope=all_banks` 时，`scope_source` 须摘录本轮用户指定成员行集合的原话，由后端核验。后端仅给出候选名称时，结合完整原问纠正参数后再取数。已确定的成员行范围可沿用。上线时先更新 Python 后端，再更新 Agent。成员行排名可展开同业样本，省级汇总报告使用正式汇总机构的数据。

条件筛选使用 `metric_query.criteria`。本轮明示的门槛可通过 `source.kind=quantity` 和原文摘录绑定，换机构或期间时可用 `inherit` 沿用父目标的条件。正式变动指标仅按增减筛选时，用 `positive_change` 配合 `gt` 或 `negative_change` 配合 `lt` 表达零边界。此时可省略摘录，兼容旧调用的摘录不参与筛选。数值门槛和沿用条件仍核对本轮原文。是否命中由后端按同机构、同日的原始事实计算，缺数机构单独列出。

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
排名回答的自动比较图按已核验的主榜名次展示正文引用的上榜机构。筛选名单和家数由程序生成，模型按需提供分析和建议。多条件机构筛选逐行列出命中名单和各项条件值，该表段的 `chart_refs: []` 仅用于自动选图，完整依据仍在 `evidence_refs` 中。正式报告通过 `report.presentation.default_result_view: "table"` 告知客户端默认以表格展示明细。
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

`GET /query-logs` 返回的 `scope` 表示服务端实际审计范围。共享库的 `platform` 对应超级管理员和具有全行查询范围的日志管理员，`organization` 对应分行日志管理员，按会话创建时的机构码判断。`personal` 表示只查本人，包括 JSONL 文件模式。`stats.users` 是分页前按提问账号去重的人数。筛选参数不能扩大权限。

`GET /query-logs/diagnostics` 与会话日志共用问数日志模块权限及归属规则。指定 `order` 时按活动时间排序，翻页传上次返回的 `next_cursor` 作为 `cursor`。切换筛选或顺序时清空游标。`session_name` 搜索会话名，`status` 匹配期间内任一轮次，`anomalies_only=true` 只选存在过程异常的会话。`anomaly_sessions` 为筛选结果中有过程异常的会话数。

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

本机配置的回答流式开关 `AGENT_ANSWER_STREAMING` 默认 `false`。数据库配置模式按本轮运行快照的 `answerStreaming` 生效，启动默认值不再二次拦截。开启时，提问流与重连观察流增加
`answer_delta`（`call_seq`、`mode: text/reply`、累计 `text`）与 `answer_reset`（同调用撤回）；
仅向请求头声明 `X-Agent-Answer-Streaming: v1` 的新前端发送，旧页面继续原事件序列。
模型通过 `analysis_answer.body` 提交的完整段落复用报告接口核验权限、来源、数值和单位后展示，不发送原始事实引用。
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
