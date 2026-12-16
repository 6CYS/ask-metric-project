import type { DiagnosticEvent } from "@/types/inquiryDiagnostics"
import { toolCallLabel, toolFailureNote } from "./toolCallSummary"

// 只解释稳定的错误码和结构化字段，不能用 500、请求路径或旧日志猜测文件缺失。
const reasons: Record<string, string> = {
  SEMANTIC_CONFIG_MISSING: "指标语义配置文件不存在",
  SEMANTIC_CONFIG_UNREADABLE: "无法读取指标语义配置文件",
  SEMANTIC_CONFIG_INVALID: "指标语义配置格式不正确",
  PROMPT_CONFIG_MISSING: "提示词配置文件不存在",
  PROMPT_CONFIG_UNREADABLE: "无法读取提示词配置文件",
  PROMPT_CONFIG_INVALID: "提示词配置格式不正确",
  MODEL_CONFIG_UNAVAILABLE: "模型配置不可用",
  CONFIG_NOT_INITIALIZED: "所需配置尚未初始化",
  CONFIG_STORAGE_UNAVAILABLE: "无法访问配置存储",
  CONFIG_VERSION_CONFLICT: "配置已更新，请刷新后重试",
  MODEL_CONFIG_WRITE_DISABLED: "当前环境未开放模型配置修改权限",
  USER_ACCESS_UNAVAILABLE: "用户模块授权配置不可用",
  QUERY_INITIALIZING: "查询服务正在初始化",
  QUERY_INITIALIZATION_FAILED: "查询服务初始化失败",
  QUERY_EXECUTION_INTERRUPTED: "查询执行中断",
  QUERY_EXECUTION_FAILED: "数据查询执行失败",
  QUERY_SOURCE_POOL_TIMEOUT: "等待数据源连接超时",
  QUERY_SOURCE_DISCONNECTED: "数据源连接已失效",
  QUERY_SOURCE_TIMEOUT: "访问数据源超时",
  QUERY_SOURCE_CONNECTION_FAILED: "与数据源的连接失败",
  QUERY_STATEMENT_REJECTED: "数据库未能执行查询语句",
  QUERY_SOURCE_FAILED: "数据源取数失败",
  QUERY_RESULT_PUBLICATION_FAILED: "查询结果处理或保存失败",
  PERMISSION_DENIED: "当前账号未获本次查询所需的权限",
  QUERY_PLANNING_FAILED: "查询计划生成失败",
  QUERY_PLAN_CONSTRAINT: "查询计划不符合执行条件",
  QUERY_PLAN_INVALID: "查询计划未通过校验",
  QUERY_DATE_RANGE_TOO_WIDE: "查询日期跨度超过单次查询上限",
  QUERY_RESULT_SCOPE_MISMATCH: "返回数据包含查询范围外的机构，已拦截",
  ANALYSIS_METADATA_CHANGED: "指标定义已更新，请重新查询",
  ANALYSIS_CATALOG_UNAVAILABLE: "指标检索服务不可用",
  ANALYSIS_SCOPE_TOO_LARGE: "机构与指标组合数量超过上限",
  ANALYSIS_DATE_AMBIGUOUS: "统计日期有多种解释，需要确认",
  ANALYSIS_CONFIGURATION_ERROR: "分析配置不可用",
  ANALYSIS_REPORT_REFERENCE: "回答引用的数据未通过核验",
  ANALYSIS_REPORT_NUMBER: "回答中的数字未通过校验",
  ANALYSIS_REPORT_FORMAT: "回答格式不符合交付要求",
  ANALYSIS_REPORT_EVIDENCE: "回答缺少符合要求的数据依据",
  ANALYSIS_FORBIDDEN: "当前账号无权执行这项分析",
  MODEL_FIRST_RESPONSE_TIMEOUT: "等待模型首次有效输出超时",
  MODEL_STREAM_IDLE_EXCEEDED: "模型输出中途停顿超时",
  MODEL_DEADLINE_EXCEEDED: "模型调用超过总时限",
  MODEL_REQUEST_TIMEOUT: "模型请求超时",
  MODEL_RESPONSE_INVALID: "模型返回内容格式异常",
  MODEL_RESPONSE_EMPTY: "模型未返回有效内容",
  MODEL_STREAM_FAILED: "模型响应流中断",
  MODEL_CONNECTION_FAILED: "无法连接模型服务",
  MODEL_HTTP_ERROR: "模型服务返回异常状态",
  MODEL_CONFIGURATION_INVALID: "模型服务配置不正确",
  MODEL_CONFIGURATION_MISSING: "缺少模型服务配置",
  MODEL_RATE_LIMITED: "模型调用频率超过限制",
  MODEL_QUOTA_EXCEEDED: "模型服务可用额度不足",
  MODEL_AUTHENTICATION_FAILED: "模型服务身份认证或授权失败",
  MODEL_CONCURRENCY_LIMIT: "模型并发请求数达到上限",
  MODEL_SERVICE_UNAVAILABLE: "模型服务暂时不可用",
  MODEL_OUTPUT_TRUNCATED: "模型输出被截断，回答未完整生成",
  BACKEND_TIMEOUT: "后端请求超时",
  BACKEND_CONNECTION_FAILED: "无法连接后端服务",
  BACKEND_RESPONSE_INVALID: "后端响应格式不正确",
  BACKEND_REQUEST_FAILED: "后端请求未成功",
  INTERNAL_SERVER_ERROR: "后端内部错误",
  TOOL_SCHEMA_VALIDATION: "工具参数未通过校验",
  ARGUMENT_ERROR: "工具参数不符合要求",
  REQUEST_INVALID: "请求参数未通过校验",
}

const routes: Record<string, string> = {
  "/api/v1/analysis/catalog": "指标检索",
  "/api/v1/analysis/calculations": "指标计算",
  "/api/v1/analysis/execute": "指标查询",
  "/api/v1/analysis/report": "生成回答",
  "/api/v1/model-config": "读取模型配置",
  "/api/v1/business-knowledge/search": "检索业务知识",
  "/api/v1/business-context/resolve-field": "解析查询条件",
}

export function diagnosticCode(event: DiagnosticEvent) {
  const f = event.fields
  return String(
    f.reason_code || f.error_code || (f.result_status === "ARGUMENT_ERROR" ? f.result_status : ""),
  )
}

export function diagnosticReason(event: DiagnosticEvent) {
  const f = event.fields
  const code = diagnosticCode(event)
  if (
    code === "QUERY_DATE_RANGE_TOO_WIDE" &&
    typeof f.actual_days === "number" &&
    typeof f.max_days === "number"
  )
    return `查询跨度 ${f.actual_days} 天，超过 ${f.max_days} 天上限`
  if (
    code === "TOOL_SCHEMA_VALIDATION" &&
    typeof f.fields === "string" &&
    f.fields.split(",").every((field) => field.trim() === "target_change.mode")
  )
    return "查询目标的调整方式不符合要求"
  for (const key of [code, String(f.error_code ?? "")]) {
    if (Object.prototype.hasOwnProperty.call(reasons, key)) return reasons[key]
    const note = toolFailureNote(key)
    if (note) return note
  }
  if (event.event_type === "backend.failed") {
    if (f.http_status === 401) return "后端身份验证未通过"
    if (f.http_status === 403) return "后端拒绝了本次访问"
    if (f.http_status === 404) return "请求的接口或资源不存在"
    if (f.http_status === 429) return "后端请求频率超过限制"
    return "后端调用失败，具体原因待核查"
  }
  if (event.event_type === "delivery.result")
    return f.delivery_result === "partial" ? "仅生成部分结果" : "未生成有效回答"
  if (event.event_type === "tool.blocked") return "工具调用被拦截"
  if (event.event_type === "query.conditions" && f.result_status === "failed")
    return "查询未成功，详见任务回执"
  if (event.event_type === "retry.start") return "开始自动重试"
  if (event.event_type === "retry.scheduled") return "已安排自动重试"
  if (event.event_type === "retry.end") return "重试未成功"
  return "具体原因未记录"
}

export function diagnosticStage(event: DiagnosticEvent) {
  const { route, tool } = event.fields
  if (typeof route === "string" && Object.prototype.hasOwnProperty.call(routes, route))
    return routes[route]
  if (typeof tool === "string") return toolCallLabel(tool)
  if (event.event_type.startsWith("model.")) return "模型调用"
  if (event.event_type.startsWith("backend.")) return "后端请求"
  if (event.event_type.startsWith("retry.")) return "自动重试"
  if (event.event_type.startsWith("query.")) return "数据查询"
  if (event.event_type.startsWith("delivery.")) return "交付结果"
  return "问数执行"
}

export function diagnosticAdvice(event: DiagnosticEvent) {
  const code = diagnosticCode(event)
  if (code === "SEMANTIC_CONFIG_MISSING") return "检查后端语义配置路径及文件是否存在。"
  if (code === "PROMPT_CONFIG_MISSING") return "检查后端提示词配置路径及文件是否存在。"
  if (
    code === "INTERNAL_SERVER_ERROR" ||
    code === "QUERY_EXECUTION_FAILED" ||
    code === "BACKEND_REQUEST_FAILED"
  )
    return "按请求时间和追踪编号核对后端日志。"
  if (code === "ANALYSIS_CALCULATION_UNIT_UNCONFIRMED")
    return "核对指标单位及百分比的存储方式，再重新计算。"
  if (code === "TOOL_SCHEMA_VALIDATION") return "核对工具参数与接口要求。"
  if (code === "MODEL_AUTHENTICATION_FAILED") return "检查模型服务凭据及调用权限。"
  return ""
}
