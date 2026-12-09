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
  }
  assessment?: {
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
  skill_version: string | null
  topic_version: string | null
  expires_at: number
}
export interface DiagnosticSession {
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
