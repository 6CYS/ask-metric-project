export type LogStatus = "success" | "failed" | "cancelled" | "waiting_user" | "running" | "unknown"
export interface LogStep {
  id: string
  name: string
  status: LogStatus
  duration_ms: number | null
  note: string
  usage?: { input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null; total_tokens: number | null }
}
export interface LogTrace {
  answer_quality?: { origin?: string; review: string[] }
  revision_notes?: Array<{before:string;after:string;reason:string}>
  first_visible_ms: number | null
  model_first_token_ms: number[]
  goal?: string
  parent_round?: number
  parent_goal?: string
  conditions: string[]
  bases: string[]
  plans: string[]
  checks: string[]
  delivery?: string
  sources: string[]
}
export interface LogRound {
  trace?: LogTrace
  id: string
  number: number
  question: string
  answers: string[]
  attachments?: {row_count?:number; truncated?:boolean}[]
  started_at: number | null
  ended_at: number | null
  duration_ms: number | null
  status: LogStatus
  retry_count: number
  operation_id: string | null
  request_id: string | null
  model: string | null
  error_code: string | null
  task_ids: string[]
  steps: LogStep[]
  query_started: boolean
  access_restricted: boolean
  context: { organizations: string[]; dates: string[]; metrics: string[] }
}
export interface LogSession {
  owner?: import("./auditOwnership").AuditOwner
  session_id: string
  title: string
  created_at: number
  last_active_at: number
  rounds: LogRound[]
  legacy: boolean
}
export interface LogSessionItem extends Omit<LogSession, "rounds"> {
  round_count: number
  anomaly_count?: number
  failed_count: number
  status: LogStatus
  last_question: string
  matched_text: string | null
}
export interface LogSessionList {
  scope?: "platform" | "organization" | "personal"
  facets?: import("./auditOwnership").AuditFacets
  items: LogSessionItem[]
  total: number
  page: number
  page_size: number
  stats: {
    sessions: number
    rounds: number
    users?: number
    failed_rounds: number
    average_duration_ms: number | null
  }
}
export interface LogFilters {
  org_code?: string
  user_id?: string
  org_search?: string
  user_search?: string
  status?: string
  search: string
  range: "today" | "7d" | "all"
  errors_only: boolean
  anomalies_only?: boolean
  include_anomalies?: boolean
  order?: "asc" | "desc"
  page: number
  page_size: number
}
