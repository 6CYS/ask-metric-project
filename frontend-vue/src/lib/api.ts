import type { KnowledgeHistory } from "@/lib/businessKnowledge"
import { clearCatalogCaches, metricCatalogCache, organizationCatalogCache } from "@/lib/catalogCache"
import { agentApiBase, backendApiBase as backendNextBase } from "@/lib/apiBase"
import type {
  QueryReadiness,
  BackendNextTaskResult,
  DatasetItem,
  DatasetPayload,
  ConfigVersion,
  ModelRuntimeConfig,
  PromptTemplateConfig,
  SmartConfigResponse,
  MetricItem,
  MetricOption,
  MetricPayload,
  OrgItem,
  OrgPayload,
  OrganizationLevels,
  QueryRunItem,
  AuthUser,
  ManagedUser,
  UserAccess,
  UserPage,
  LoginResponse,
  Sm2PublicKeyResponse,
  BusinessKnowledgeList,
  BusinessKnowledgePayload,
  BusinessKnowledgeWriteResult,
  KnowledgeWorkbookKind,
  KnowledgeWorkbookPreview,
  BusinessSkillItem,
  BusinessSkillHistory,
  InquiryPromptDocument,
  InquiryPromptHistory,
  ConfigurationSetupStatus,
  AgentRuntimeSnapshot,
  AgentRuntimeDocument,
} from "@/types/api"
import { encryptLoginPassword } from "@/lib/gm"
import type { QuerySqlDetail, QuerySqlReference } from "@/types/querySql"
import type {
  MetricRelationList,
  MetricRelationWrite,
  MetricRelationWriteResult,
  MetricRelationshipWorkbook,
} from "@/types/metricRelationships"
import { getAccessToken, invalidateSession } from "@/lib/authSession"

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = "ApiError"
  }
}

const metricRelationshipsPath = "/api/v1/catalog/metric-relationships"

export function listApprovedRelationships() {
  type Approved = Omit<MetricRelationList["items"][number], "source" | "editable">
  return request<{ items: Approved[] }>(
    apiUrl(backendNextBase, "/api/v1/catalog/approved-metric-relationships"),
    { cache: "no-store" },
  )
}

export function listMetricRelationships() {
  return request<MetricRelationList>(apiUrl(backendNextBase, metricRelationshipsPath), { cache: "no-store" })
}

const relationshipWorkbookUrl = apiUrl(backendNextBase, metricRelationshipsPath + "/workbook")

export function exportRelationshipWorkbook(signal: AbortSignal) {
  return downloadAuthenticated(relationshipWorkbookUrl, "指标关系.xlsx", signal)
}

export function previewRelationshipWorkbook(file: File, revision: string, signal: AbortSignal) {
  return request<MetricRelationshipWorkbook>(
    `${relationshipWorkbookUrl}/preview?revision=${encodeURIComponent(revision)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      body: file,
      signal,
    },
  )
}

export function createMetricRelationship(payload: MetricRelationWrite) {
  return request<MetricRelationWriteResult>(apiUrl(backendNextBase, metricRelationshipsPath), { method: "POST", body: JSON.stringify(payload) })
}

export function updateMetricRelationship(id: string, payload: MetricRelationWrite) {
  return request<MetricRelationWriteResult>(apiUrl(backendNextBase, `${metricRelationshipsPath}/${encodeURIComponent(id)}`), { method: "PUT", body: JSON.stringify(payload) })
}

export function deleteMetricRelationship(id: string, revision: string) {
  return request<{ revision: string }>(apiUrl(backendNextBase, `${metricRelationshipsPath}/${encodeURIComponent(id)}?revision=${encodeURIComponent(revision)}`), { method: "DELETE" })
}

// Cookie 仅随同源认证请求发送；不启用跨域凭据或放宽服务端 CORS。
const browserSessionRequest = {
  credentials: "same-origin" as const,
  headers: { "X-Ask-Metric-Session": "1" },
  cache: "no-store" as const,
}

/** 保留结构化错误码供登录流程判断，兼容其他接口的 detail 和非 JSON 响应。 */
async function getRequestError(response: Response, token?: string | null): Promise<ApiError> {
  const text = await response.text()
  let message = text.trim() || `Request failed: ${response.status}`
  let code: string | undefined
  try {
    const data = JSON.parse(text) as { detail?: unknown; code?: unknown; message?: unknown } | null
    if (typeof data?.code === "string") code = data.code
    if (typeof data?.message === "string" && data.message.trim()) {
      message = code && !code.startsWith("AUTH_") ? `${data.message} (${code})` : data.message
    } else if (data?.detail !== undefined) {
      message = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)
    }
  } catch {
    // 其他业务接口仍可使用原始错误信息，登录页只按错误码选择提示。
  }
  if (response.status === 401 && token) invalidateSession(token, code)
  return new ApiError(message, response.status, code)
}

async function request<T>(path: string, init?: RequestInit, authenticated = true): Promise<T> {
  const token = getAccessToken()
  const response = await fetch(path, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(authenticated && token ? { Authorization: `Bearer ${token}` } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) throw await getRequestError(response, authenticated ? token : null)
  if (response.status === 204 || response.headers.get("content-length") === "0") return undefined as T
  return response.json() as Promise<T>
}

async function downloadAuthenticated(path: string, fallbackName: string, signal?: AbortSignal) {
  const token = getAccessToken()
  const response = await fetch(path, {
    ...(signal ? { signal } : {}),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  if (!response.ok) throw await getRequestError(response, token)
  const disposition = response.headers.get("content-disposition") ?? ""
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/)?.[1]
  const filename = encoded ? decodeURIComponent(encoded) : fallbackName
  downloadBlob(await response.blob(), filename)
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function getBackendNextQueryReadiness(signal?: AbortSignal) {
  return request<QueryReadiness>(apiUrl(backendNextBase, "/api/v1/query-readiness"), { signal, cache: "no-store" }, false)
}

/** 每次登录获取当前公钥，避免后端重启或密钥轮换后仍使用旧公钥。 */
async function getSm2PublicKey(): Promise<string> {
  const response = await request<Sm2PublicKeyResponse>(
    apiUrl(backendNextBase, "/api/v1/auth/sm2-public-key"),
    { cache: "no-store" },
    false
  )
  return response.public_key
}

export function getLoginOptions() {
  return request<{ sso_enabled: boolean }>(apiUrl(backendNextBase, "/api/v1/auth/options"), { cache: "no-store" }, false)
}

export function getConfigurationSetupStatus() {
  return request<ConfigurationSetupStatus>(apiUrl(backendNextBase, "/api/v1/runtime-config/status"), { cache: "no-store" })
}

export function initializeManagementConfiguration(adminToken: string) {
  return request<{ created_resources: string[]; missing_resources: string[] }>(
    apiUrl(backendNextBase, "/api/v1/runtime-config/initialize"), {
      method: "POST", headers: { "X-Model-Admin-Token": adminToken },
    },
  )
}

const agentRuntimePath = "/api/v1/runtime-config/agent-runtime"

export function getAgentRuntime(signal?: AbortSignal) {
  return request<AgentRuntimeSnapshot>(apiUrl(backendNextBase, agentRuntimePath + "?management=true"), {
    cache: "no-store",
    signal,
  })
}

function agentRuntimeWrite(
  document: AgentRuntimeDocument,
  revision: string,
  adminToken: string,
  apiKey?: string,
  signal?: AbortSignal,
): RequestInit {
  return {
    headers: { "X-Model-Admin-Token": adminToken },
    body: JSON.stringify({ document, revision, ...(apiKey?.trim() ? { api_key: apiKey.trim() } : {}) }),
    cache: "no-store",
    redirect: "error",
    signal,
  }
}

export function updateAgentRuntime(
  document: AgentRuntimeDocument,
  revision: string,
  adminToken: string,
  apiKey?: string,
  signal?: AbortSignal,
) {
  return request<AgentRuntimeSnapshot>(apiUrl(backendNextBase, agentRuntimePath), {
    ...agentRuntimeWrite(document, revision, adminToken, apiKey, signal),
    method: "PUT",
  })
}

export function testAgentRuntime(
  document: AgentRuntimeDocument,
  revision: string,
  adminToken: string,
  apiKey?: string,
  signal?: AbortSignal,
) {
  return request<{ ok: boolean; duration_ms: number; summary: string }>(
    apiUrl(backendNextBase, agentRuntimePath + "/test"),
    { ...agentRuntimeWrite(document, revision, adminToken, apiKey, signal), method: "POST" },
  )
}

export async function loginUser(username: string, password: string, administrator = false) {
  // 国密传输：明文密码不出浏览器，SM4 加密密码、SM2 加密一次性 SM4 密钥。
  const sm2PublicKey = await getSm2PublicKey()
  const encrypted = encryptLoginPassword(password, sm2PublicKey)
  return request<LoginResponse>(apiUrl(backendNextBase, administrator ? "/api/v1/auth/admin/login" : "/api/v1/auth/login"), {
    ...browserSessionRequest,
    method: "POST",
    body: JSON.stringify({
      username,
      encrypted_key: encrypted.encryptedKey,
      iv: encrypted.iv,
      password: encrypted.passwordCipher,
    }),
  }, false)
}

export function ssoLoginUser(token: string) {
  return request<LoginResponse>(apiUrl(backendNextBase, "/api/v1/auth/sso"), {
    ...browserSessionRequest,
    method: "POST",
    body: JSON.stringify({ token }),
  }, false)
}

export function getCurrentUser() {
  return request<AuthUser>(apiUrl(backendNextBase, "/api/v1/auth/me"))
}

export function restoreBrowserSession() {
  // 页面刷新后内存令牌为空，浏览器自动携带 HttpOnly Cookie；前端不读取 Cookie。
  return request<LoginResponse>(apiUrl(backendNextBase, "/api/v1/auth/session"), {
    ...browserSessionRequest,
    method: "POST",
  }, false)
}

export function logoutUser() {
  clearCatalogCaches()
  return request<void>(apiUrl(backendNextBase, "/api/v1/auth/logout"), {
    ...browserSessionRequest,
    method: "POST",
  })
}

// 开发地址由 Vite 代理使用；浏览器保持同源，避免登录成功但目录/就绪检查跨域失败。

function apiUrl(base: string, path: string) {
  return `${base}${path}`
}

export function listQueryRuns(page = 1, pageSize = 10) {
  return request<{ items: QueryRunItem[]; total: number; page: number; page_size: number }>(apiUrl(backendNextBase, `/api/v1/catalog/query-runs?page=${page}&page_size=${pageSize}`))
}

export function getQueryRunOrganizations(taskId: string) {
  return request<{ raw_org_text?: string | null; matched_org_name?: string | null; notice?: string | null }>(
    apiUrl(backendNextBase, `/api/v1/catalog/query-runs/${encodeURIComponent(taskId)}/organizations`),
  )
}

export function getQueryRunDetail(taskId: string) {
  return request<QueryRunItem>(apiUrl(backendNextBase, `/api/v1/catalog/query-runs/${encodeURIComponent(taskId)}`))
}

export function getQuerySqlDetail(reference: QuerySqlReference, offset = 0, limit = 20, signal?: AbortSignal) {
  const parameters = new URLSearchParams({ offset: String(offset), limit: String(limit) })
  if (reference.run_id !== undefined) parameters.set("run_id", String(reference.run_id))
  return request<QuerySqlDetail>(
    apiUrl(backendNextBase, `/api/v1/catalog/query-runs/${encodeURIComponent(reference.task_id)}/sql?${parameters}`),
    { signal, cache: "no-store" },
  )
}

export function getSmartConfig() {
  return request<SmartConfigResponse>(apiUrl(backendNextBase, "/api/v1/model-config"))
}

const inquiryPromptPath = "/api/v1/runtime-config/inquiry-prompt"

export function getInquiryPrompt(signal?: AbortSignal) {
  return request<InquiryPromptHistory>(apiUrl(backendNextBase, inquiryPromptPath), {
    cache: "no-store",
    ...(signal ? { signal } : {}),
  })
}

export function publishInquiryPrompt(
  revision: string,
  change: { document: InquiryPromptDocument } | { rollback_version_id: string },
  adminToken: string,
) {
  return request<InquiryPromptHistory>(apiUrl(backendNextBase, inquiryPromptPath), {
    method: "PUT",
    headers: configAdminHeaders(adminToken),
    body: JSON.stringify({ revision, ...change }),
  })
}

export function listInquiryTools(signal: AbortSignal) {
  return request<{ items: { name: string; label: string }[] }>(`${agentApiBase}/skills/tools`, {
    cache: "no-store",
    signal,
  })
}

export function listBusinessSkills(signal?: AbortSignal) {
  return request<{ items: BusinessSkillItem[] }>(`${agentApiBase}/skills`, { cache: "no-store", ...(signal ? { signal } : {}) })
}

export function listBusinessSkillVersions(name: string, signal: AbortSignal) {
  return request<BusinessSkillHistory>(
    apiUrl(backendNextBase, `/api/v1/business-skills/${encodeURIComponent(name)}/versions`),
    { cache: "no-store", signal },
  )
}

export function rollbackBusinessSkill(skill: BusinessSkillItem, versionId: string, adminToken: string) {
  return request<BusinessSkillItem>(`${agentApiBase}/skills/${encodeURIComponent(skill.name)}`, {
    method: "PUT",
    headers: configAdminHeaders(adminToken),
    body: JSON.stringify({ rollback_version_id: versionId, revision: skill.revision }),
  })
}

export function updateBusinessSkill(skill: BusinessSkillItem, content: string, adminToken: string) {
  return request<BusinessSkillItem>(`${agentApiBase}/skills/${encodeURIComponent(skill.name)}`, {
    method: "PUT", headers: configAdminHeaders(adminToken),
    body: JSON.stringify({ content, revision: skill.revision }),
  })
}

export function restoreBusinessSkill(skill: BusinessSkillItem, adminToken: string) {
  return request<BusinessSkillItem>(`${agentApiBase}/skills/${encodeURIComponent(skill.name)}/restore`, {
    method: "POST", headers: configAdminHeaders(adminToken),
    body: JSON.stringify({ revision: skill.revision }),
  })
}

function configAdminHeaders(adminToken: string) {
  return { "X-Model-Admin-Token": adminToken }
}

export function updateSmartModel(config: ModelRuntimeConfig, adminToken: string, apiKeys: Partial<Record<"chat" | "embedding" | "reranker", string>> = {}, configRevision?: string | null) {
  return request<SmartConfigResponse>(apiUrl(backendNextBase, "/api/v1/model-config/model"), {
    method: "PUT",
    headers: configAdminHeaders(adminToken),
    body: JSON.stringify({ config, api_keys: apiKeys, config_revision: configRevision }),
  })
}

export function testSmartModel(
  role: "chat" | "embedding" | "reranker",
  adminToken: string,
  config: ModelRuntimeConfig,
  apiKeys: Partial<Record<"chat" | "embedding" | "reranker", string>> = {},
) {
  return request<{ role: string; ok: boolean; duration_ms: number; summary: string }>(apiUrl(backendNextBase, `/api/v1/model-config/model/test/${role}`), {
    method: "POST",
    headers: configAdminHeaders(adminToken),
    body: JSON.stringify({ config, api_keys: apiKeys }),
  })
}

export function updatePromptConfig(name: string, prompt: PromptTemplateConfig, adminToken: string, revision?: string) {
  return request<PromptTemplateConfig>(apiUrl(backendNextBase, `/api/v1/model-config/prompts/${encodeURIComponent(name)}`), {
    method: "PUT", headers: { ...configAdminHeaders(adminToken), ...(revision ? { "If-Match": revision } : {}) }, body: JSON.stringify(prompt),
  })
}

export function listPromptVersions(name: string) {
  return request<ConfigVersion[]>(apiUrl(backendNextBase, `/api/v1/model-config/prompts/${encodeURIComponent(name)}/versions`))
}

export function rollbackPromptConfig(name: string, versionId: string, adminToken: string, revision?: string) {
  return request<PromptTemplateConfig>(apiUrl(backendNextBase, `/api/v1/model-config/prompts/${encodeURIComponent(name)}/versions/${encodeURIComponent(versionId)}/rollback`), {
    method: "POST", headers: { ...configAdminHeaders(adminToken), ...(revision ? { "If-Match": revision } : {}) },
  })
}

export function listUsers(search: string, page: number, pageSize: number, signal: AbortSignal) {
  const params = new URLSearchParams({ search, page: String(page), page_size: String(pageSize) })
  return request<UserPage>(apiUrl(backendNextBase, "/api/v1/users?" + params.toString()), { cache: "no-store", signal })
}

export function updateUserAccess(payload: UserAccess) {
  return request<ManagedUser>(apiUrl(backendNextBase, "/api/v1/users/access"), {
    method: "PUT", body: JSON.stringify(payload),
  })
}

export function listMetricOptions(purpose: "chat" | "knowledge") {
  return request<{ items: MetricOption[] }>(apiUrl(backendNextBase, `/api/v1/catalog/metrics?purpose=${purpose}`))
}

export function listMetrics(purpose: "view" | "management" = "management") {
  return request<{ items: MetricItem[] }>(apiUrl(backendNextBase, "/api/v1/catalog/metrics" + (purpose === "view" ? "?purpose=view" : "")))
}

export async function createMetric(payload: MetricPayload) {
  const result = await request<MetricItem>(apiUrl(backendNextBase, "/api/v1/catalog/metrics"), { method: "POST", body: JSON.stringify(payload) })
  metricCatalogCache.clear()
  return result
}

export async function updateMetric(metricCode: string, payload: MetricPayload) {
  const result = await request<MetricItem>(apiUrl(backendNextBase, `/api/v1/catalog/metrics/${encodeURIComponent(metricCode)}`), { method: "PUT", body: JSON.stringify(payload) })
  metricCatalogCache.clear()
  return result
}

export async function deleteMetric(metricCode: string) {
  const result = await request<void>(apiUrl(backendNextBase, `/api/v1/catalog/metrics/${encodeURIComponent(metricCode)}`), { method: "DELETE" })
  metricCatalogCache.clear()
  return result
}

export function listOrgs(purpose: "view" | "management" = "management") {
  return request<{ items: OrgItem[]; hierarchy_levels: OrganizationLevels }>(
    apiUrl(backendNextBase, "/api/v1/catalog/organizations" + (purpose === "view" ? "?purpose=view" : "")),
    { cache: "no-store" },
  )
}

export async function createOrg(payload: OrgPayload) {
  const result = await request<OrgItem>(apiUrl(backendNextBase, "/api/v1/catalog/organizations"), { method: "POST", body: JSON.stringify(payload) })
  organizationCatalogCache.clear()
  return result
}

export async function updateOrg(orgCode: string, payload: OrgPayload) {
  const result = await request<OrgItem>(apiUrl(backendNextBase, `/api/v1/catalog/organizations/${encodeURIComponent(orgCode)}`), { method: "PUT", body: JSON.stringify(payload) })
  organizationCatalogCache.clear()
  return result
}

export async function deleteOrg(orgCode: string) {
  const result = await request<void>(apiUrl(backendNextBase, `/api/v1/catalog/organizations/${encodeURIComponent(orgCode)}`), { method: "DELETE" })
  organizationCatalogCache.clear()
  return result
}

export function listDatasets() {
  return request<{ items: DatasetItem[] }>(apiUrl(backendNextBase, "/api/v1/catalog/datasets"))
}

const businessKnowledgePath = "/api/v1/catalog/business-knowledge"

function knowledgeWorkbookUrl(kind: KnowledgeWorkbookKind, revision?: string) {
  const suffix = revision === undefined ? "" : `?revision=${encodeURIComponent(revision)}`
  return apiUrl(backendNextBase, `${businessKnowledgePath}/workbook/${kind}${suffix}`)
}

export function exportKnowledgeWorkbook(kind: KnowledgeWorkbookKind) {
  return downloadAuthenticated(knowledgeWorkbookUrl(kind), kind === "plan" ? "查询方案.xlsx" : "业务知识.xlsx")
}

export function importKnowledgeWorkbook(kind: KnowledgeWorkbookKind, file: File, revision?: string) {
  return request<KnowledgeWorkbookPreview>(knowledgeWorkbookUrl(kind, revision), {
    method: "POST",
    headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
    body: file,
  })
}

export function listBusinessKnowledge(metricCode?: string) {
  const suffix = metricCode ? `?metric_code=${encodeURIComponent(metricCode)}` : ""
  return request<BusinessKnowledgeList>(apiUrl(backendNextBase, businessKnowledgePath + suffix), { cache: "no-store" })
}

export function listBusinessKnowledgeVersions(id: string, signal: AbortSignal) {
  return request<KnowledgeHistory>(
    apiUrl(backendNextBase, `${businessKnowledgePath}/${encodeURIComponent(id)}/versions`),
    { signal, cache: "no-store" },
  )
}

export function createBusinessKnowledge(payload: BusinessKnowledgePayload) {
  return request<BusinessKnowledgeWriteResult>(apiUrl(backendNextBase, businessKnowledgePath), { method: "POST", body: JSON.stringify(payload) })
}

export function updateBusinessKnowledge(id: string, payload: BusinessKnowledgePayload) {
  return request<BusinessKnowledgeWriteResult>(apiUrl(backendNextBase, `${businessKnowledgePath}/${encodeURIComponent(id)}`), { method: "PUT", body: JSON.stringify(payload) })
}

export function setBusinessKnowledgeEnabled(id: string, payload: { enabled: boolean; revision: string }) {
  return request<BusinessKnowledgeWriteResult>(apiUrl(backendNextBase, `${businessKnowledgePath}/${encodeURIComponent(id)}/enabled`), { method: "PATCH", body: JSON.stringify(payload) })
}

export function createDataset(payload: DatasetPayload) {
  return request<DatasetItem>(apiUrl(backendNextBase, "/api/v1/catalog/datasets"), { method: "POST", body: JSON.stringify(payload) })
}

export function updateDataset(datasetId: number, payload: DatasetPayload) {
  return request<DatasetItem>(apiUrl(backendNextBase, `/api/v1/catalog/datasets/${datasetId}`), { method: "PUT", body: JSON.stringify(payload) })
}

export function deleteDataset(datasetId: number) {
  return request<void>(apiUrl(backendNextBase, `/api/v1/catalog/datasets/${datasetId}`), { method: "DELETE" })
}

export function exportBackendNextTaskResult(taskId: string) {
  return downloadAuthenticated(apiUrl(backendNextBase, `/api/v1/query-tasks/${encodeURIComponent(taskId)}/result-export`), "查询结果.xlsx")
}

/** 不可变查询结果的分页视图（GET /query-tasks/{id}/result）；完整事实只从后端读取 */
export interface BackendTaskResultPage {
  task_id: string
  result_id: string
  status: string
  columns: string[]
  rows: Record<string, unknown>[]
  comparisons: Record<string, unknown>[]
  row_count: number
  truncated: boolean
  offset: number
  limit: number
  next_offset: number | null
  has_more: boolean
  message?: string | null
}

export function getBackendTaskResult(taskId: string, offset = 0, limit = 100) {
  const query = new URLSearchParams({ offset: String(offset), limit: String(limit) })
  return request<BackendTaskResultPage>(
    apiUrl(backendNextBase, `/api/v1/query-tasks/${encodeURIComponent(taskId)}/result?${query}`),
    { cache: "no-store" }
  )
}

export function getCachedMetricCatalog() {
  const load = () => listMetricOptions("chat")
  return getAccessToken() ? metricCatalogCache.read(load) : load()
}

export function getCachedOrganizationCatalog() {
  const load = () => request<{ items: OrgItem[]; hierarchy_levels: OrganizationLevels }>(
    apiUrl(backendNextBase, "/api/v1/catalog/organizations?purpose=chat"),
  )
  return getAccessToken() ? organizationCatalogCache.read(load) : load()
}

/** 读取任务诊断，沿用当前用户 Bearer 和后端任务权限校验。 */
export function getBackendNextTask(taskId: string) {
  return request<BackendNextTaskResult>(apiUrl(backendNextBase, `/api/v1/query-tasks/${encodeURIComponent(taskId)}`), { cache: "no-store" })
}
