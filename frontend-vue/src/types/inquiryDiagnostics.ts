export interface DiagnosticEvent {
  event_id: string
  event_type: string
  occurred_at: number
  execution_segment_id: string
  event_seq: number
  node_id: string
  outcome: "info" | "success" | "failed" | "warning"
  fields: Record<string, string | number | boolean | null>
}
export interface DiagnosticRound {
  execution?: import("./roundExecution").RoundExecutionSnapshot
  session_id: string
  request_id: string
  operation_id: string
  model_name: string
  node_id: string
  started_at: number
  ended_at: number | null
  duration_ms: number
  outcome: string
  has_anomaly: boolean
  execution_anomaly?: boolean
  capture_level: "summary" | "detailed"
  capture_status: "checkpoint" | "finalized"
  failure_stage: string | null
  error_code: string | null
  outcome_error_code?: string | null
  delivery_status?: "partial" | "settled" | "pending"
  delivery_result?: {
    status: "complete" | "partial" | "no_answer" | "no_data"
    row_count: number
    failed_queries: number
    unfinished_queries: number
    query_execution_status?: string
    data_status?: string
  }
  assessment?: {
    execution_status?: import("./queryLogs").LogStatus
    delivery_label?: string
    label: string
    delivery: string
    limitation: string
    issues: {
      stage: string
      code: string
      explanation: string
      evidence: string
      event_id: string
      count: number
      tool_call_id: string | null
      model_call_id: string | null
    }[]
  }
  truncated: boolean
  dropped_event_count: number
  captured_event_count: number
  capture_warnings: string[]
  summary: {
    model_calls: number
    tool_calls: number
    retries: number
    compactions: number
    input_tokens: number | null
    output_tokens: number | null
    cache_read_tokens: number | null
    total_tokens: number | null
    known_total_tokens: number
    usage_known_calls: number
    usage_unknown_calls: number
  }
}
export interface DiagnosticDetail extends DiagnosticRound {
  signals?: Pick<DiagnosticListItem, "flags" | "stages" | "attention">
  context_trace?: Record<string, number | string | boolean | null>
  context?: {trace?: import("./queryLogs").LogTrace & {steps: import("./queryLogs").LogStep[]};round_number:number|null; question:string|null; history:{round_number:number;question:string;answer_excerpt:string;request_id:string|null}[];history_status:string;question_truncated:boolean;history_truncated:boolean}
  explanation?: {
    business_goal:string;round_number:number|null;execution:string;business_result:string
    issues:{event_id:string;location:string;confirmed_fact:string;expected:string;recovery:string;recovery_event_id:string|null;cause_status:string;cause:string;code:string}[]
    steps:{event_id:string;at:number;action:string;observed_status:string;model_request:{label:string}|null;model_call_id:string|null;tool_call_id:string|null;input:string|null;input_summary:string;output:{status:string|null;rows:number|null;task_id:string|null;result_id:string|null;run_ref:string|null}}[]
    model_requests:{model_call_id:string;label:string;request_number:number;attempt:number|null;retry_number:number|null}[]
    completeness:Record<string,string|number|boolean|string[]>
  }
  events: DiagnosticEvent[]
  model_context_window: number
  model_max_tokens: number
  first_response_timeout_ms: number | null
  stream_idle_timeout_ms: number | null
  max_retries: number
  app_version: string | null
  harness_version: string
  boot_id: string
  config_version: string | null
  prompt_version?: string
  prompt_version_number?: number
  skill_version: string | null
  topic_version: string | null
  expires_at: number
}
export interface DiagnosticSession {
  owner?: import("./auditOwnership").AuditOwner
  can_read_log?: boolean
  session_id: string
  owner_user_id: string
  owner_username: string | null
  owner_display_name: string | null
  title: string
  own: boolean
  created_at: number
  last_active_at: number
  more: boolean
}
export interface DiagnosticSessionList {
  facets?: import("./auditOwnership").AuditFacets
  total?: number
  anomaly_sessions?: number
  items: (DiagnosticSession & {
    round_count: number
    anomaly_count: number
    latest: DiagnosticRound | null
  })[]
  next_cursor: string | null
  shared_storage: boolean
}
export interface DiagnosticSessionDetail extends DiagnosticSession {
  rounds: DiagnosticRound[]
  missing_rounds: { request_id: string; started_at: number }[]
}

export interface DiagnosticListItem {
  session_id: string
  request_id: string
  operation_id: string
  owner: import("./auditOwnership").AuditOwner
  question: string | null
  round_number: number | null
  started_at: number
  duration_ms: number | null
  flags: string[]
  stages: string[]
  attention: boolean
  status: import("./queryLogs").LogStatus
  delivery: "complete" | "partial" | "no_answer" | "no_data" | null
}
export interface DiagnosticRoundList {
  items: DiagnosticListItem[]
  page: number
  page_size: number
  total: number
  facets: import("./auditOwnership").AuditFacets
  stats: {failed:number;anomalies:number;slow:number;sessions:number;slow_ms:number}
}
