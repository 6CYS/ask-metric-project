import type { AssistantBlock } from "@/lib/assistantText"

export type InquiryPromptDocument = { behavior: string; style: string }
export type InquiryPromptVersion = {
  version_id: string
  version_number: number
  created_ms?: number
  created_by?: string
  action?: "import" | "rollback" | "publish"
  document: InquiryPromptDocument
}
export type InquiryPromptHistory = {
  current: InquiryPromptVersion
  revision: string
  history: InquiryPromptVersion[]
}

export type BusinessSkillHistory = {
  version_id: string
  skipped: number
  items: { version_id: string; version_number: number; created_ms: number; content: string }[]
}

export type BusinessSkillItem = {
  version_id?: string
  version_number?: number
  name: string
  display_name: string
  description: string
  content: string
  revision: string
  editable: boolean
  modified: boolean
  updated_at: string | null
  updated_by: string | null
}

/** 问数运行日志。字段与后端 QueryRunRead 保持一致。 */
export type QueryRunItem = {
  id: number | string
  task_id?: string
  conversation_id?: string
  user_message: string
  resolved_question?: string | null
  clarification_answers?: Array<Record<string, unknown>>
  intent: string
  query_shape?: string
  raw_org_text?: string | null
  matched_text?: string | null
  matched_org_name?: string | null
  org_match_type?: string | null
  status: string
  task_status?: string
  current_stage?: string
  failed_node?: string | null
  error_type?: string | null
  error_message?: string | null
  error_code?: string | null
  retry_count: number
  created_at?: string
  trace?: Array<Record<string, unknown>>
  timings_ms?: Record<string, number>
  debug?: Record<string, unknown>
}

/** 当前运行时实际采用的大模型配置，API Key 只返回是否已配置。 */
export type ModelRole = "chat" | "embedding" | "reranker"

export type ModelAuthenticationConfig = {
  type: "none" | "bearer" | "header"
  header: string
  prefix: string
}

export type ModelEndpointConfig = {
  enabled: boolean
  base_url: string
  path: string
  model: string
  send_model: boolean
  api_key_env: string
  authentication: ModelAuthenticationConfig
  timeout_seconds: number
  extra_body: Record<string, unknown>
}

export type ChatModelConfig = ModelEndpointConfig & {
  temperature: number | null
  max_tokens: number | null
  response_format: "text" | "json_object"
  send_response_format: boolean
  enable_thinking: boolean
  send_enable_thinking: boolean
  user_message_suffix: string
  chat_template_kwargs: {
    enable_thinking: boolean
    [key: string]: unknown
  }
}

export type ModelRuntimeConfig = {
  schema_version: 2
  provider: string
  models: {
    chat: ChatModelConfig
    embedding: ModelEndpointConfig & {
      dimensions: number | null
      encoding_format: "float" | "base64" | null
      user: string | null
    }
    reranker: ModelEndpointConfig & {
      top_n: number
      return_documents: boolean
      send_top_n: boolean
      send_return_documents: boolean
      documents_field: "documents" | "texts"
    }
  }
}

export type PromptTemplateConfig = {
  version: string
  display_name: string
  description: string
  editable_fields: Array<"system" | "user_template" | "query_prefix" | "query_template">
  enable_thinking: boolean
  system?: string | null
  user_template?: string | null
  query_prefix?: string | null
  query_template?: string | null
}

export type SmartConfigResponse = {
  model_revision?: string | null
  prompt_revisions?: Record<string, string>
  config: ModelRuntimeConfig
  prompts: { schema_version: number; prompts: Record<string, PromptTemplateConfig> }
  api_key_configured: Record<ModelRole, boolean>
  write_enabled: boolean
  write_token_required: boolean
}

export type ConfigVersion = {
  id: string
  resource_type: "prompt"
  resource_key: string
  version_number: number
  action: "publish" | "rollback"
  created_at: string
  created_by: string
  source_version_id?: string | null
}

/** 指标语义资产；说明、口径和同义词均参与前端模糊搜索。 */
export type MetricItem = {
  metric_code: string
  metric_name: string
  source_metric_code?: string | null
  base_name?: string | null
  value_basis?: string | null
  metric_explanation: string
  description: string
  unit?: string | null
  synonyms: string[]
  enabled: boolean
}

export type MetricOption = Pick<MetricItem, "metric_code" | "metric_name" | "enabled" | "synonyms" | "unit">

export type MetricPayload = Omit<
  MetricItem,
  "unit" | "source_metric_code" | "base_name" | "value_basis"
> & { unit?: string | null }

/** 机构目录记录，aliases 由后端和提交前逻辑共同去重。 */
export type OrgItem = {
  org_code: string
  org_name: string
  parent_org_code?: string | null
  hierarchy_level?: string | null
  aliases: string[]
  enabled: boolean
  created_at?: string | null
  updated_at?: string | null
}

export type OrgPayload = Pick<OrgItem, "org_code" | "org_name" | "aliases" | "enabled"> &
  Partial<Pick<OrgItem, "parent_org_code" | "hierarchy_level">>

export type OrganizationLevels = {
  root: string
  legal_entity: string
  branch: string
}

/** id 缺失表示后端根据 metric_values 表生成的只读默认数据集。 */
export type DatasetItem = {
  id?: number
  name: string
  datasource_type: string
  schema_name: string
  table_name: string
  dialect: string
  enabled: boolean
}

export type DatasetPayload = Omit<DatasetItem, "id">

export type ClarificationOption =
  | string
  | {
      code?: string
      name?: string
      kind?: "metric" | "organization" | "result"
      unit?: string | null
      display_label?: string
      patch?: SemanticPatch
      metric_code?: string
      metric_name?: string
      synonym?: string | null
      org_code?: string
      org_name?: string
      score?: number
    }

export type ClarificationField = {
  field: string
  target_field?: "metrics" | "orgs" | "time" | string
  type: "metric" | "organization" | "result" | "date_range" | "unsupported"
  label: string
  reason: string
  message: string
  selection_mode: "catalog" | "single" | "multiple" | "date_range" | "unsupported"
  min_selections?: number
  max_selections?: number | null
  options: ClarificationOption[]
  preserved_options?: ClarificationOption[]
  search_required?: boolean
  suggested_start?: string
  suggested_end?: string
}

/** 后端下发的备选时间口径；点选后前端仅原样回传 start/end，不做日期换算。 */
export type TimeVariant = {
  label: string
  start: string
  end: string
}
export type BusinessReportChartPlacement = {
  /** 最终正文按空行分隔的非空段落序号，从 1 开始；缺少节索引时指向摘要。 */
  after_paragraph: number
  section_index?: number
}
/** 图形面积使用原始值，金额和占比文案沿用服务端已核验的显示值。 */
export type BusinessPieChart = {
  type: "pie"
  title: string
  date: string
  unit: string
  source_refs: string[]
  points: Array<{ name: string; value: string; display: string; share: string }>
  placement?: BusinessReportChartPlacement
}

export type BusinessSeriesChart = {
  type: "bar" | "line"
  category_kind?: "organization" | "metric" | "time"
  title: string
  dates: string[]
  unit: string
  source_refs: string[]
  points: Array<{ name: string; value: string; display: string }>
  placement?: BusinessReportChartPlacement
}
export type BusinessGroupedChart = {
  type: "grouped_bar"
  title: string
  dates: string[]
  unit: string
  source_refs: string[]
  categories: string[]
  series: Array<{ name: string; points: Array<{ value: string; display: string }> }>
  placement?: BusinessReportChartPlacement
}
export type BusinessReportChart = BusinessPieChart | BusinessSeriesChart | BusinessGroupedChart

/** start 是摘要或对应章节原文中的 UTF-16 下标，text 是已核实的变化幅度及单位。 */
export type ReportChange = {
  start: number
  text: string
  direction: "up" | "down"
  section_index?: number
}

export type InquiryLineageNode = {
  metric_code: string
  metric_name: string
  change_display: string
  change_raw: string
  balance_display?: string
  contribution_pct?: string
}

export type InquiryLineage = {
  org_name: string
  date: string
  comparison: string
  parent: InquiryLineageNode
  children: InquiryLineageNode[]
}

/** 已由服务端校验的报告内容；只负责展示，不在前端重新生成业务结论。 */
export type PendingInvestigation = {
  status: "unverified"
  purpose: "follow_up" | "hypothesis"
  decision?: string
  condition?: string
  rationale?: string
  scope: string
  question: string
  approach: string
}

export type AnalysisReportView = {
  investigations?: PendingInvestigation[]
  /** 仅在单次查询回执确认唯一机构时使用，兼容明细行缺失编码的旧报告。 */
  single_organization?: true
  lineage?: InquiryLineage
  changes?: ReportChange[]
  document_kind?: "report" | "operating_report" | "answer"
  document_title?: string
  summary: string
  sections: Array<{ title: string; text: string }>
  scope: string
  source_notices: string[]
  limitations: string[]
  gaps: string[]
  partial: boolean
  charts?: BusinessReportChart[]
  body_mode?: "narrative"
  default_result_view?: "table"
  profile?: "brief" | "snapshot" | "trend" | "diagnostic" | "multi_topic"
  density?: "compact" | "medium" | "detailed"
  layout?: Array<"summary" | "data" | "analysis">
  labels?: {
    summary?: string
    data?: string
    analysis?: string
    gaps?: string
    sources?: string
  }
}

/** 单次问数的完整响应，既用于最终 SSE 事件，也会原样写入历史消息快照。 */
export type ChatResponse = {
  analysis_plan?: string[]
  analysis_report?: AnalysisReportView
  message_id: string
  conversation_id?: string | null
  intent: string
  answer: string
  /** 服务端给出的回答正文结构块；缺失/null/空数组时前端回退 markdown 解析。 */
  answer_blocks?: AssistantBlock[] | null
  result: null | {
    type: string
    table?: {
      columns: string[]
      rows: Record<string, unknown>[]
    }
  }
  metric_definition: null | {
    metric_code: string
    metric_name: string
    description: string
    unit?: string
  }
  clarification: null | {
    type: string
    options: ClarificationOption[]
    fields?: ClarificationField[]
    understood?: ClarificationUnderstood
    reply_examples?: string[]
  }
  /** 备选时间口径：存在时答案卡片提供切换 chips，空结果时也提示可切换口径重查。 */
  time_variants?: TimeVariant[]
    debug: null | Record<string, unknown>
    download?: {
      task_id: string
      row_count: number
      format: "xlsx"
    }
  }

export type SemanticPatch = {
  set: Record<string, unknown>
  add_ops: Record<string, unknown>[]
  remove_ops: Record<string, unknown>[]
}

export type BackendNextClarification = {
  id: string
  type: string
  prompt: string
  options: ClarificationOption[]
  fields?: ClarificationField[]
  understood?: ClarificationUnderstood
  reply_examples?: string[]
  missing?: string[]
  task_version?: number
}

export type ClarificationUnderstood = {
  metrics?: string[]
  orgs?: string[]
  time?: string
  operations?: string[]
}

export type BackendNextTaskResult = {
  result?: BackendNextExecutionResult | null
  task_id: string
  conversation_id: string
  version: number
  status: "RUNNING" | "WAITING_USER" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "EXPIRED"
  current_stage: string
  message_id?: string | null
  idempotent_replay?: boolean
  clarification?: BackendNextClarification | null
  continuation_token?: string | null
  slot_frame?: Record<string, unknown> | null
  logical_dsl?: Record<string, unknown> | null
  missing?: string[]
  query_shape?: string | null
  resolved_question?: string | null
  error_code?: string | null
  error_message?: string | null
  timings_ms?: Record<string, number>
  debug?: Record<string, unknown>
}

export type BackendNextExecutionResult = {
  run_id?: number | null
  task_id: string
  status: "succeeded" | "failed" | "unsupported"
  query_shape: string
  columns: string[]
  rows: Record<string, unknown>[]
  comparisons: Record<string, unknown>[]
  row_count: number
  truncated?: boolean
  latency_ms?: number | null
  error_code?: string | null
  error_message?: string | null
  message?: string | null
  task_version?: number | null
  task_status?: string | null
  idempotent_replay?: boolean
  timings_ms?: Record<string, number>
  debug?: Record<string, unknown>
}

export type BackendNextConversationMessage = {
  id: string
  role: "user" | "assistant"
  content: string
  created_at?: string | null
  task_id?: string | null
  payload?: Record<string, unknown> | null
}

export type BackendNextConversationTask = {
  id: string
  status: BackendNextTaskResult["status"]
  current_stage: string
  version: number
  original_question: string
  query_shape?: string | null
  error_code?: string | null
  error_message?: string | null
  logical_dsl?: Record<string, unknown> | null
  timings_ms?: Record<string, number>
  debug?: Record<string, unknown>
}

export type BackendNextConversationSnapshot = {
  id: string
  title: string
  preview: string
  messages: BackendNextConversationMessage[]
  tasks: BackendNextConversationTask[]
}

export type ModuleKey = "metrics" | "orgs" | "datasets" | "query-runs" | "llm" | "knowledge" | "evaluations"
export type UserRole = "USER" | "ADMIN" | "SYSTEM_ADMIN"
export type UserAccess = {
  user_id: string
  role_code: UserRole
  modules: ModuleKey[]
}
export type ManagedUser = AuthUser & {
  enabled: boolean
  modules: ModuleKey[]
  can_be_super_admin: boolean
}
export type UserPage = {
  items: ManagedUser[]
  total: number
  page: number
  admin_defaults: ModuleKey[]
}

export type AuthUser = {
  id: string
  username: string
  display_name: string
  org_code: string
  org_name: string
  role_code: UserRole
  modules?: readonly ModuleKey[]
  can_query_all_organizations?: boolean
}

export type LoginResponse = {
  access_token: string
  token_type: "bearer"
  expires_in: number
  user: AuthUser
}

export type Sm2PublicKeyResponse = {
  public_key: string
}

export type ConfigurationSetupStatus = {
  missing_resources: string[]
  write_enabled: boolean
  write_token_required: boolean
}

export type AgentRuntimeDocument = {
  schema_version: 1
  model: {
    baseUrl: string
    name: string
    apiKeyEnv: "AGENT_MODEL_API_KEY"
    authHeader: string
    authPrefix: string
    userMessageSuffix: string
    extraBody: Record<string, unknown>
    contextWindow: number
    maxTokens: number
  }
  modelRetry: { enabled: boolean; maxRetries: number; baseDelayMs: number }
  modelStreamIdleTimeoutMs: number
  modelFirstResponseTimeoutMs: number
  answerStreaming: boolean
  topicQueryEnabled: boolean
  compaction: { enabled: boolean; reserveTokens: number; keepRecentTokens: number }
}

export type AgentRuntimeSnapshot = {
  version_id: string
  revision: string
  document: AgentRuntimeDocument
}

export type BackendNextConversationListItem = {
  id: string
  title: string
  preview: string
  created_at?: string | null
  updated_at?: string | null
  message_count?: number | null
}

export type BackendNextConversationCleanupResult = {
  keep_latest: number
  deleted_count: number
  remaining_count: number
  protected_active_count: number
}

export interface QueryReadiness {
  status: "initializing" | "ready" | "failed"
  message: string
  completed: number
  total: number
}

export type QueryPlanDatePolicy = "per_metric_latest" | "common_core_snapshot"

export type QueryPlanPolicy = {
  date_policy: QueryPlanDatePolicy
  single_org_date_policy?: QueryPlanDatePolicy | null
  core_metric_codes: string[]
  rank_metric_codes: string[]
  compare_pairs: [string, string][]
}

export type BusinessKnowledgePayload = {
  title: string
  text: string
  enabled: boolean
  revision: string
  metric_codes?: string[]
  batch_query_enabled?: boolean
  query_policy?: QueryPlanPolicy | null
}

export type BusinessKnowledgeItem = Omit<BusinessKnowledgePayload, "revision"> & {
  id: string
  updated_at: string | null
}

export type BusinessKnowledgeList = {
  items: BusinessKnowledgeItem[]
  revision: string
}

export type KnowledgeWorkbookKind = "knowledge" | "plan"
export type KnowledgeWorkbookAction = "create" | "update" | "unchanged" | "error"
export type KnowledgeWorkbookPreview = {
  revision: string
  counts: Record<KnowledgeWorkbookAction, number>
  rows: Array<{
    row: number
    id?: string | null
    title: string
    action: KnowledgeWorkbookAction
    message?: string | null
    changes?: string[]
  }>
}

export type BusinessKnowledgeWriteResult = { item: BusinessKnowledgeItem; revision: string }
