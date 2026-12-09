/** 服务端请求关联中保存的同一轮执行统计；旧会话可以缺省。 */
export interface RoundExecutionSnapshot {
  schema_version: 1
  request_id: string
  operation_id: string
  started_at: number
  observed_at: number
  ended_at: number | null
  total_ms: number | null
  model_ms: number | null
  model_calls: number
  model_phase: "waiting" | "streaming" | "retry_wait" | null
  slow_phase: "first_response" | "stream_idle" | null
  timeouts: { id: string; code: string; occurred_at: number; recovery: "unrecovered" | "retrying" | "recovered" }[]
  capture_complete: boolean
}
