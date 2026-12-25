/**
 * FastAPI 后端客户端：agent 的业务取数只经由这里的受治理接口，
 * 每次调用透传当前用户的 Bearer，由后端完成目录校验、权限裁剪与模板化 SQL。
 * 本客户端不缓存任何业务数据。
 *
 * 幂等与取消：调用方提供稳定键（Idempotency-Key / X-Request-ID），
 * 不使用随机键；AbortSignal.any 合并调用方取消与 HTTP 超时。
 */

import { activeDiagnostic, activeDiagnosticTool, errorCode, errorFields } from "./inquiryDiagnostics.js";

export interface BackendUser {
  id: string;
  username: string;
  display_name: string;
  org_code: string;
  org_name: string;
  role_code: string;
  modules?: string[];
  can_query_all_organizations?: boolean;
}

export interface AvailabilityRequest {
  dimension: "metrics" | "dates";
  org_codes: string[];
  metric_codes?: string[];
  start?: string;
  end?: string;
  match?: "any" | "all";
  page?: number;
  page_size?: number;
}

export interface AvailabilityResult {
  status: "succeeded";
  request: AvailabilityRequest;
  mode: string;
  metric_count: number;
  org_count: number;
  org_names: string[];
  metric_names?: string[];
  items?: Array<{metric_code: string; metric_name: string}>;
  groups: Array<{date_count: number; earliest: string | null; latest: string | null; dates: string[]; has_more: boolean}>;
  page: number;
  page_size: number;
  has_more?: boolean;
  notice: string;
}

/** 目录检索命中类型：exact/contains/lexical 为确定性命中，semantic 仅为语义近似推荐 */
export type CatalogMatchType = "exact" | "contains" | "lexical" | "semantic";

export interface MetricSearchHit {
  metric_code: string;
  metric_name: string;
  metric_explanation?: string;
  description?: string;
  unit?: string | null;
  synonyms?: string[];
  score: number;
  match_type: CatalogMatchType;
}

export interface MetricSearchResponse {
  /** 确定性命中总数（切片前），与 items.length 之差即未返回的命中 */
  total: number;
  items: MetricSearchHit[];
  /** embedding 语义近似推荐，不计入 total，不得据此锁定编码 */
  semantic_suggestions: MetricSearchHit[];
}

export interface OrgSearchHit {
  org_code: string;
  org_name: string;
  aliases?: string[];
  score: number;
  match_type: CatalogMatchType;
}

export interface OrgSearchResponse {
  total: number;
  items: OrgSearchHit[];
}

/** 机构目录项（GET /business-context/org-catalog）：已按当前用户权限过滤 */
export interface OrgCatalogItem {
  code: string;
  name: string;
  aliases: string[];
}

export interface OrgCatalogResponse {
  items: OrgCatalogItem[];
}

/** resolve-field 的模型建议项：模型按有权机构清单自主判断的结论，excerpt 为用户原文片段（仅记录） */
export interface FieldSuggestion {
  code?: string;
  name?: string;
  excerpt?: string;
}

export interface TaskClarification {
  id?: string;
  prompt?: string;
  missing?: string[];
  fields?: unknown[];
  understood?: {
    metrics?: string[];
    orgs?: string[];
    time?: string;
    operations?: string[];
  };
  [key: string]: unknown;
}

export interface TaskCommandResult {
  task_id: string;
  conversation_id: string;
  version: number;
  status: "RUNNING" | "WAITING_USER" | "SUCCEEDED" | "FAILED" | "CANCELLED" | "EXPIRED";
  current_stage?: string;
  clarification?: TaskClarification | null;
  missing?: string[];
  query_shape?: string | null;
  resolved_question?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  idempotent_replay?: boolean;
  /** 轻量结果引用；完整事实经 result 接口分页读取 */
  result?: {
    result_id?: string;
    task_id?: string;
    source_run_id?: number | null;
    status?: string;
    row_count?: number;
    truncated?: boolean;
  } | null;
}

/** 回答正文片段：bold 标记加粗渲染 */
export interface AnswerSegment {
  text: string;
  bold: boolean;
}

/** 回答正文的结构化块：后端确定性渲染产出，缺省（null/缺字段）时前端回退纯文本解析 */
export type AnswerBlock =
  | { type: "paragraph"; segments: AnswerSegment[] }
  | { type: "list"; ordered: boolean; items: AnswerSegment[][] }
  | { type: "table"; header: AnswerSegment[][]; rows: AnswerSegment[][][]; aligns: ("left" | "center" | "right")[] };

export interface CalculationFact {
  fact_id: string; task_id: string; field: string; value: string; unit: string;
  metric_code: string; metric_name: string; org_code: string; org_name: string; date: string;
}
export interface CalculationSpec {
  expressions: Array<{name: string; label: string; expression: string; display?: "decimal" | "percent"; decimal_places?: number}>;
  bindings: Record<string, {fact_id: string}>;
  constants?: Record<string, {value: string; source_text: string}>;
  scope_policy?: "same_org_date" | "cross_date" | "cross_org" | "explicit";
}
export interface CalculationResult {
  status: string; calculation_id: string; task_id: string; scope_id: string;
  results: Array<{name: string; label: string; expression: string; value: string; display_value: string; unit: string; variables: string[]}>;
  inputs: Record<string, CalculationFact>;
  public_answer: string;
}
export interface QueryExecutionResult {
  facts?: CalculationFact[];
  task_id: string;
  status: "succeeded" | "failed" | "unsupported";
  query_shape?: string;
  columns: string[];
  rows: Record<string, unknown>[];
  row_count: number;
  truncated?: boolean;
  error_code?: string | null;
  error_message?: string | null;
  message?: string | null;
  /** 结构化回答正文；null/缺省表示无 */
  answer_blocks?: AnswerBlock[] | null;
  /** 受控计算结果（如机构对比明细），由后端确定性产出 */
  comparisons?: Record<string, unknown>[];
  /** 已执行查询的正式条件；空结果同样有证据，不能靠样例行还原上下文。 */
  evidence?: Record<string, unknown>;
}

/** 统一结果读取的分页视图（GET /query-tasks/{id}/result） */
export interface TaskResultPage {
  facts?: CalculationFact[];
  calculation_scope_id?: string | null;
  task_id: string;
  result_id: string;
  status: string;
  query_shape?: string | null;
  columns: string[];
  rows: Record<string, unknown>[];
  comparisons: Record<string, unknown>[];
  row_count: number;
  truncated: boolean;
  offset: number;
  limit: number;
  next_offset: number | null;
  has_more: boolean;
  message?: string | null;
  /** 结构化回答正文；null/缺省表示无 */
  answer_blocks?: AnswerBlock[] | null;
  evidence?: Record<string, unknown>;
}

/** 无界最新是受控取数策略；实际日期由后端完整结果证据确定。 */
export type BasicQueryTime = {start: string; end: string; dates?: string[]; preset?: never}
  | {preset: "latest"; start?: never; end?: never; dates?: never};
export interface QueryDatesEvidence {complete: boolean; actual_dates: string[]; uniform_date: string | null}

/** 结构化基础查询（basic-queries）契约：不调用模型，按正式编码与受控时间取数 */
export interface BasicQuerySpec {
  conversation_id?: string;
  calculation_context?: {scope_id: string; user_question: string};
  metric_codes: string[];
  schema_version?: 2;
  org_codes?: string[];
  organization_scope?: import("./business-context/types.js").OrganizationScope;
  scope_fingerprint?: string;
  /** 位次查询的比较总体；与 org_codes / organization_scope 关注对象分离。 */
  comparison_scope?: {org_codes?: string[]; organization_scope?: import("./business-context/types.js").OrganizationScope; scope_fingerprint?: string};
  time: BasicQueryTime;
  /** “近N年”默认滚动口径的完整年度备选（可选）；随 spec 提交，供前端“切换口径”重查。 */
  time_alternative?: {label: string; start: string; end: string};
  selection: "exact" | "latest" | "latest_in_range" | "all_in_range";
  operation?: import("./business-context/types.js").QueryOperation;
}

export interface BasicQueryResponse {
  query: BasicQuerySpec;
  result: QueryExecutionResult & {
    error_code?: string | null;
    evidence?: {
      catalog?: {
        metrics?: Array<{ code?: string; name?: string; unit?: string }>;
        organizations?: Array<{ code?: string; name?: string }>;
      };
      query_dates?: QueryDatesEvidence;
      coverage_notice?: string | null;
      missing_metric_notice?: string | null;
    };
  };
}

export interface BasicQueryStatus {
  task_id: string;
  version: number;
  status: "running" | "succeeded" | "failed" | "interrupted";
  result_id?: string | null;
  error_code?: string | null;
  error_message?: string | null;
}

export class BackendApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /** 后端结构化错误码（ApplicationError.code）；未知错误为空 */
    public readonly code?: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "BackendApiError";
  }
}

interface CallOptions {
  /** 调用方取消信号（原生 Context.abortSignal），与 HTTP 超时合并 */
  signal?: AbortSignal | undefined;
  /** 稳定请求标识：后端幂等记录按它回读，重试必须复用同一值 */
  requestId?: string | undefined;
  idempotencyKey?: string | undefined;
}

export class BackendClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs: number,
    private readonly traceId?: string,
  ) {}

  /** 保留各阶段幂等键，另用 Trace-ID 关联同一用户问答。 */
  withTraceId(traceId: string): BackendClient {
    return new BackendClient(this.baseUrl, this.token, this.timeoutMs, traceId);
  }

  private async request<T>(path: string, init: RequestInit = {}, options: CallOptions = {}): Promise<T> {
    const diagnostic = activeDiagnostic();
    const started = performance.now();
    let httpStatus: number | null = null;
    let requestId = options.requestId ?? null;
    const fields = () => ({tool_call_id:activeDiagnosticTool()??null,method:init.method??"GET",route:path.split("?")[0]?.split("/").slice(0,5).join("/")??null,
      request_id:requestId,trace_id:this.traceId??null,http_status:httpStatus,duration_ms:Math.round(performance.now()-started)});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    // 合并调用方取消与本地超时；区分取消与超时由调用方按 signal 来源判断
    const signal = options.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": "application/json",
        ...((init.headers as Record<string, string> | undefined) ?? {}),
      };
      if (options.requestId) headers["X-Request-ID"] = options.requestId;
      if (this.traceId) headers["X-Trace-ID"] = this.traceId;
      if (options.idempotencyKey) headers["Idempotency-Key"] = options.idempotencyKey;
      const response = await fetch(`${this.baseUrl}${path}`, { ...init, signal, headers });
      httpStatus = response.status;
      const responseId = response.headers?.get("X-Request-ID");
      // 未传幂等请求号时只补录后端自动分配的 UUID，不透传其他响应头。
      if (!requestId && responseId && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(responseId))
        requestId = responseId;
      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        let code: string | undefined;
        let details: unknown;
        try {
          const body = (await response.json()) as {
            code?: unknown;
            message?: unknown;
            detail?: unknown;
            details?: unknown;
          };
          if (typeof body.code === "string") code = body.code;
          if (typeof body.message === "string") message = body.message;
          else if (typeof body.detail === "string") message = body.detail;
          details = body.details;
        } catch {
          // 保留默认状态描述
        }
        throw new BackendApiError(response.status, message, code, details);
      }
      const result = (await response.json()) as T;
      diagnostic?.record("backend.response",fields(),"success");
      return result;
    } catch (cause) {
      const connectionFailed = cause instanceof TypeError && cause.cause instanceof Error && "code" in cause.cause;
      const code = controller.signal.aborted ? "BACKEND_TIMEOUT"
        : connectionFailed ? "BACKEND_CONNECTION_FAILED"
        : cause instanceof SyntaxError && httpStatus !== null ? "BACKEND_RESPONSE_INVALID"
        : errorCode(cause) ?? "BACKEND_REQUEST_FAILED";
      diagnostic?.record("backend.failed",{...fields(),...errorFields(cause),error_code:code},
        options.signal?.aborted?"info":"failed",!options.signal?.aborted);
      // 用户取消沿用原信号；连接或响应超时与后端返回的服务错误走同一恢复协议。
      if (options.signal?.aborted || cause instanceof BackendApiError) throw cause;
      if (controller.signal.aborted)
        throw new BackendApiError(504, "后端请求超时。", "BACKEND_TIMEOUT");
      if (connectionFailed)
        throw new BackendApiError(503, "后端连接暂不可用。", "BACKEND_CONNECTION_FAILED");
      throw cause;
    } finally {
      clearTimeout(timer);
    }
  }

  getMe(options?: CallOptions): Promise<BackendUser> {
    return this.request<BackendUser>("/api/v1/auth/me", {}, options);
  }

  businessSkillSnapshot(versionId?: string): Promise<unknown> {
    return this.request(`/api/v1/business-skills/runtime${versionId ? `/${encodeURIComponent(versionId)}` : ""}`);
  }

  agentRuntimeSnapshot(versionId?: string, options?: CallOptions, promptVersion?: string): Promise<unknown> {
    const query = promptVersion ? `?prompt_version=${encodeURIComponent(promptVersion)}` : "";
    return this.request(`/api/v1/runtime-config/agent-runtime${versionId ? `/${encodeURIComponent(versionId)}` : ""}${query}`, {}, options);
  }

  businessSkillList(): Promise<unknown> {
    return this.request("/api/v1/business-skills");
  }

  businessSkillChange(name: string, body: Record<string, unknown>, restore: boolean, adminToken?: string): Promise<unknown> {
    return this.request(`/api/v1/business-skills/${encodeURIComponent(name)}${restore ? "/restore" : ""}`, {
      method: restore ? "POST" : "PUT", body: JSON.stringify(body),
      ...(adminToken ? { headers: { "X-Model-Admin-Token": adminToken } } : {}),
    });
  }

  authorizeConfigWrite(adminToken?: string): Promise<{ authorized: true }> {
    return this.request("/api/v1/model-config/authorize-write", {
      method: "POST",
      ...(adminToken ? { headers: { "X-Model-Admin-Token": adminToken } } : {}),
    });
  }

  businessTopic(topic: string, knowledge = false, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request(`/api/v1/business-topics/${encodeURIComponent(topic)}${knowledge ? "/knowledge" : ""}`, {}, options);
  }

  searchBusinessKnowledge(query: string, contextTerms: readonly string[], options?: CallOptions): Promise<unknown> {
    return this.request("/api/v1/business-knowledge/search", {
      method: "POST", body: JSON.stringify({query, context_terms: contextTerms}),
    }, options);
  }

  knowledgeAnalysisPlan(id: string, options?: CallOptions): Promise<unknown> {
    return this.request(`/api/v1/business-knowledge/${encodeURIComponent(id)}/analysis-plan`, {}, options);
  }

  businessOverview(payload: Record<string, unknown>, key: string, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/business-overviews", {method: "POST", body: JSON.stringify(payload)}, {...options, idempotencyKey: key});
  }

  analysisCatalog(keyword: string, page: number, pageSize: number, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request(`/api/v1/analysis/catalog?keyword=${encodeURIComponent(keyword)}&page=${page}&page_size=${pageSize}`, {}, options);
  }
  analysisMethods(options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/analysis/methods", {}, options);
  }
  analysisBindMetrics(metricCodes: readonly string[], options?: CallOptions & {
    includeComparisons?: boolean; includeGrowthRates?: boolean; resolveTerms?: boolean;
  }): Promise<Record<string, unknown>> {
    // 旧后端严格限制请求体字段，查询参数可在分批升级时安全忽略。
    const query = options?.includeGrowthRates ? "?include_growth_rates=true" : "";
    return this.request(`/api/v1/analysis/catalog/bind${query}`, {
      method: "POST", body: JSON.stringify({metric_codes: metricCodes,
        ...(options?.resolveTerms ? {resolve_terms: true} : {}),
        ...(options?.includeComparisons ? {include_comparisons: true} : {})}),
    }, options);
  }
  analysisValidate(plan: import("./analysis/contracts.js").AnalysisPlan, question: string, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/analysis/validate", {method: "POST", body: JSON.stringify({plan, question})}, options);
  }
  analysisExecute(payload: Record<string, unknown>, key: string, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/analysis/execute", {method: "POST", body: JSON.stringify(payload)}, {...options, idempotencyKey: key});
  }
  analysisReport(payload: Record<string, unknown>, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/analysis/report", {method: "POST", body: JSON.stringify(payload)}, options);
  }

  analysisCohort(payload: Record<string, unknown>, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/analysis/cohort", {method: "POST", body: JSON.stringify(payload)}, options);
  }

  analysisCalculate(payload: Record<string, unknown>, key: string, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request("/api/v1/analysis/calculations", {method: "POST", body: JSON.stringify(payload)},
      {...options, idempotencyKey: key});
  }

  analysisStatus(key: string, conversationId: string, options?: CallOptions): Promise<{status: string; evidence?: Record<string, unknown>}> {
    return this.request(`/api/v1/analysis/runs/${encodeURIComponent(key)}?conversation_id=${encodeURIComponent(conversationId)}`, {}, options);
  }

  analysisEvidence(runRef: string, conversationId: string, options?: CallOptions): Promise<Record<string, unknown>> {
    return this.request(`/api/v1/analysis/evidence/${encodeURIComponent(runRef)}?conversation_id=${encodeURIComponent(conversationId)}`, {}, options);
  }

  resolveBusinessField(entity: string, rawValues: string[], options?: CallOptions & { includeSourceCalendar?: boolean }, referenceYear?: number,
    semanticSource?: {business_date: string; source_question: string},
    modelValue?: import("./business-context/types.js").DateModelValue | null): Promise<import("./business-context/types.js").FieldResolution> {
    const query = options?.includeSourceCalendar === false ? "?include_source_calendar=false" : "";
    return this.request(`/api/v1/business-context/resolve-field${query}`, {
      method: "POST", body: JSON.stringify({entity, raw_values: rawValues, ...(referenceYear !== undefined ? {reference_year: referenceYear} : {}), ...semanticSource,
        // 模型随原文提交的日期换算；缺省或宽松校验未通过时省略，由服务端确定性解析兜底。
        ...(modelValue ? {model_value: modelValue} : {})}),
    }, options);
  }

  inspectBusinessGoal(question: string, businessDate: string, options?: CallOptions, referenceYear?: number,
    history?: {conversation_id: string; session_id: string; sources: Array<{spec: BasicQuerySpec}>}): Promise<{
    question: string; requires_calculation?: boolean; reference_year: number | null;
    fragments: Array<{question: string; organizations: string[];
      calendar: {ranges: Array<{start: string; end: string; dates?: string[]}>; unresolved: string[]};
      mentions: import("./business-context/metricMentions.js").MetricMention[]}>;
  }> {
    return this.request("/api/v1/business-context/inspect-goal", {method: "POST", body: JSON.stringify({question, business_date: businessDate, ...(referenceYear ? {reference_year: referenceYear} : {}), ...(history ? {history} : {})})}, options);
  }

  resolveOrganizationScope(scope: import("./business-context/types.js").OrganizationScopeInput, options?: CallOptions): Promise<import("./business-context/types.js").FieldResolution> {
    return this.request("/api/v1/business-context/resolve-scope", {
      method: "POST", body: JSON.stringify({kind: scope.kind, source_text: scope.sourceText,
        ...(scope.kind === "authorized_cohort"
          ? {cohort: scope.cohort, ...(scope.verifySourceQuestion
               ? {verify_source: true, source_question: scope.verifySourceQuestion} : {}),
             ...(scope.exclude_codes?.length ? {exclude_codes: scope.exclude_codes} : {})}
          : {parent_name: scope.parentName})}),
    }, options);
  }

  /** 机构目录：当前用户权限内的机构清单（编码+名称+别名），供模型自主匹配用户所指机构 */
  orgCatalog(options?: CallOptions): Promise<OrgCatalogResponse> {
    return this.request<OrgCatalogResponse>("/api/v1/business-context/org-catalog", {}, options);
  }

  /** resolve-field 的模型建议通道：成员校验、编码来源与非字面命中标记仍由后端裁定 */
  resolveBusinessFieldSuggestion(entity: string, suggested: FieldSuggestion[], options?: CallOptions, sourceQuestion?: string, rawValues: string[] = []): Promise<import("./business-context/types.js").FieldResolution> {
    return this.request("/api/v1/business-context/resolve-field", {
      method: "POST", body: JSON.stringify({entity, raw_values: rawValues, suggested, ...(sourceQuestion ? {source_question: sourceQuestion} : {})}),
    }, options);
  }

  matchMetricQuestion(question: string, options?: CallOptions & { includeFuzzyCandidates?: boolean }): Promise<import("./business-context/metricMentions.js").MetricMentions> {
    const query = options?.includeFuzzyCandidates === false ? "?include_fuzzy_candidates=false" : "";
    return this.request(`/api/v1/business-context/metric-mentions${query}`, {
      method: "POST", body: JSON.stringify({question}),
    }, options);
  }

  /** 指标目录检索：后端混合召回（exact/contains/lexical + embedding 语义推荐），total 为切片前命中数 */
  searchMetrics(keyword: string, limit: number, options?: CallOptions): Promise<MetricSearchResponse> {
    const query = new URLSearchParams({ keyword, limit: String(limit) });
    return this.request<MetricSearchResponse>(`/api/v1/catalog/metrics/search?${query.toString()}`, {}, options);
  }

  /** 机构目录检索：后端确定性档位（exact/前缀/包含），不做模糊匹配 */
  searchOrganizations(keyword: string, limit: number, options?: CallOptions): Promise<OrgSearchResponse> {
    const query = new URLSearchParams({ keyword, limit: String(limit) });
    return this.request<OrgSearchResponse>(`/api/v1/catalog/organizations/search?${query.toString()}`, {}, options);
  }

  getTask(taskId: string, options?: CallOptions): Promise<TaskCommandResult> {
    return this.request<TaskCommandResult>(
      `/api/v1/query-tasks/${encodeURIComponent(taskId)}`,
      {},
      options,
    );
  }

  /** 统一结果读取：不可变快照的分页事实 */
  getTaskResult(taskId: string, offset = 0, limit = 100, options?: CallOptions, originalQuestion?: string): Promise<TaskResultPage> {
    if (originalQuestion !== undefined) {
      return this.request<TaskResultPage>(
        `/api/v1/query-tasks/${encodeURIComponent(taskId)}/result`,
        { method: "POST", body: JSON.stringify({ original_question: originalQuestion, offset, limit }) },
        options,
      );
    }
    const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    return this.request<TaskResultPage>(
      `/api/v1/query-tasks/${encodeURIComponent(taskId)}/result?${query.toString()}`,
      {},
      options,
    );
  }

  metricCatalogOverview(options?: CallOptions): Promise<{total: number; groups: Array<{unit: string; count: number; examples: Array<{code: string; name: string}>}>}> {
    return this.request("/api/v1/catalog/metrics/overview", {}, options);
  }

  dataAvailability(spec: AvailabilityRequest, options?: CallOptions): Promise<AvailabilityResult> {
    return this.request("/api/v1/data-availability", {method: "POST", body: JSON.stringify(spec)}, options);
  }

  createAgentQueryContext(sessionId: string, options?: CallOptions): Promise<{conversation_id: string}> {
    return this.request("/api/v1/agent-query-contexts", {method: "POST", body: JSON.stringify({session_id: sessionId})}, options);
  }

  calculate(spec: CalculationSpec & {conversation_id: string; scope_id: string;
    source_policy?: "current_scope" | "conversation_snapshots"; user_question?: string}, key: string, options?: CallOptions): Promise<CalculationResult> {
    return this.request("/api/v1/calculations", {method: "POST", body: JSON.stringify(spec)}, {...options, idempotencyKey: key});
  }

  /** 按幂等键只读回查基础查询真实状态；从未收到的键返回 404 BASIC_QUERY_NOT_FOUND，不执行查询。 */
  getBasicQueryStatus(idempotencyKey: string, conversationId: string, options?: CallOptions): Promise<BasicQueryStatus> {
    return this.request<BasicQueryStatus>(
      `/api/v1/basic-queries/${encodeURIComponent(idempotencyKey)}?conversation_id=${encodeURIComponent(conversationId)}`,
      {}, options,
    );
  }

  basicQueries(spec: BasicQuerySpec, idempotencyKey: string, options?: CallOptions): Promise<BasicQueryResponse> {
    return this.request<BasicQueryResponse>(
      "/api/v1/basic-queries",
      { method: "POST", body: JSON.stringify(spec) },
      { ...options, idempotencyKey },
    );
  }
}
