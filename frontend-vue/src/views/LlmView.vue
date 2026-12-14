<script setup lang="ts">
import { computed, onActivated, ref } from "vue"
import { Activity, AlertTriangle, BookOpenText, BrainCircuit, Braces, CheckCircle2, History, KeyRound, LoaderCircle, RefreshCw, RotateCcw, Save, ShieldCheck } from "@lucide/vue"

import AppShell from "@/components/AppShell.vue"
import PageHeader from "@/components/PageHeader.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseNumberField from "@/components/ui/BaseNumberField.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseSwitch from "@/components/ui/BaseSwitch.vue"
import LoadingSkeleton from "@/components/ui/LoadingSkeleton.vue"
import InquiryPromptPanel from "@/components/llm/InquiryPromptPanel.vue"
import InquiryToolsPanel from "@/components/llm/InquiryToolsPanel.vue"
import SkillConfigPanel from "@/components/llm/SkillConfigPanel.vue"
import AgentRuntimePanel from "@/components/llm/AgentRuntimePanel.vue"
import ModelDiagnosticsPanel from "@/components/llm/ModelDiagnosticsPanel.vue"
import {
  getSmartConfig,
  listPromptVersions,
  rollbackPromptConfig,
  testSmartModel,
  updatePromptConfig,
  updateSmartModel,
  getConfigurationSetupStatus,
  initializeManagementConfiguration,
} from "@/lib/api"
import type { ConfigurationSetupStatus, ConfigVersion, ModelRole, ModelRuntimeConfig, PromptTemplateConfig, SmartConfigResponse } from "@/types/api"

type Tab = "agent" | "model" | "prompts" | "skills" | "tools" | "diagnostics"
type PromptField = "system" | "user_template" | "query_prefix" | "query_template"

const activeTab = ref<Tab>("model")
const skillRefreshKey = ref(0)
const inquiryPrompts = ref(true)
const configResponse = ref<SmartConfigResponse | null>(null)
const modelDraft = ref<ModelRuntimeConfig | null>(null)
const selectedPromptName = ref("")
const promptDraft = ref<PromptTemplateConfig | null>(null)
const versions = ref<ConfigVersion[]>([])
const adminToken = ref("")
const apiKeys = ref<Record<ModelRole, string>>({ chat: "", embedding: "", reranker: "" })
const extraBodyDrafts = ref<Record<ModelRole, string>>({ chat: "{}", embedding: "{}", reranker: "{}" })
const isLoading = ref(true)
const isSaving = ref(false)
const isRefreshing = ref(false)
const testingRole = ref<ModelRole | null>(null)
const message = ref("")
const errorMessage = ref("")
const setupStatus = ref<ConfigurationSetupStatus | null>(null)
const initializing = ref(false)
const needsSetup = computed(() => setupStatus.value?.missing_resources.some(
  (key) => ["backend-models", "backend-prompt-index", "agent-runtime"].includes(key),
))

const promptEntries = computed(() => Object.entries(configResponse.value?.prompts.prompts ?? {}))
const stats = computed(() => [
  { label: "Provider", value: configResponse.value?.config.provider ?? "--", detail: "当前模型服务提供方" },
  { label: "Chat 模型", value: configResponse.value?.config.models.chat.model ?? "--", detail: "语义解析与结果总结" },
  { label: "配置写入", value: configResponse.value?.write_enabled ? "已启用" : "只读", detail: "当前后端实例的运行时写入状态" },
])
const promptFields: Array<{ key: PromptField; label: string }> = [
  { key: "system", label: "系统提示词" },
  { key: "user_template", label: "用户提示词模板" },
  { key: "query_prefix", label: "检索前缀" },
  { key: "query_template", label: "查询模板" },
]
const modelRoles: Array<{ key: ModelRole; label: string; description: string }> = [
  { key: "chat", label: "Chat / 语义模型", description: "意图识别、语义结构化与结果总结" },
]
const visiblePromptFields = computed(() => promptFields.filter((field) => typeof promptDraft.value?.[field.key] === "string"))
const currentPromptVariables = computed(() => {
  const values = visiblePromptFields.value.flatMap(({ key }) => templateVariables(promptDraft.value?.[key] ?? ""))
  return [...new Set(values)].sort()
})
const canWrite = computed(() => Boolean(
  (configResponse.value ?? setupStatus.value)?.write_enabled
  && (!(configResponse.value ?? setupStatus.value)?.write_token_required || adminToken.value.trim()),
))

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function templateVariables(value: string) {
  return [...value.matchAll(/(?<!\{)\{([a-zA-Z_][a-zA-Z0-9_]*)\}(?!\})/g)].map((item) => item[1])
}

function clearStatus() {
  message.value = ""
  errorMessage.value = ""
}

function setModelDraft(config: ModelRuntimeConfig) {
  modelDraft.value = clone(config)
  extraBodyDrafts.value = Object.fromEntries(
    modelRoles.map(({ key }) => [key, JSON.stringify(config.models[key].extra_body ?? {}, null, 2)]),
  ) as Record<ModelRole, string>
}

function applyExtraBodyDrafts() {
  if (!modelDraft.value) return
  for (const { key, label } of modelRoles) {
    let parsed: unknown
    try {
      parsed = JSON.parse(extraBodyDrafts.value[key])
    } catch {
      throw new Error(`${label}的附加请求参数不是有效 JSON。`)
    }
    if (parsed === null || Array.isArray(parsed) || typeof parsed !== "object") {
      throw new Error(`${label}的附加请求参数必须是 JSON 对象。`)
    }
    modelDraft.value.models[key].extra_body = parsed as Record<string, unknown>
  }
}

async function loadAll(refresh = false) {
  if (refresh) isRefreshing.value = true
  else isLoading.value = true
  clearStatus()
  try {
    const [configResult, statusResult] = await Promise.allSettled([getSmartConfig(), getConfigurationSetupStatus()])
    setupStatus.value = statusResult.status === "fulfilled" ? statusResult.value : null
    if (configResult.status === "rejected") throw configResult.reason
    const nextConfig = configResult.value
    configResponse.value = nextConfig
    setModelDraft(nextConfig.config)
    selectPrompt(selectedPromptName.value || Object.keys(nextConfig.prompts.prompts)[0] || "")
    if (refresh) skillRefreshKey.value++
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "配置加载失败。"
  } finally {
    isLoading.value = false
    isRefreshing.value = false
  }
}

function selectPrompt(name: string) {
  const value = configResponse.value?.prompts.prompts[name]
  if (!value) return
  selectedPromptName.value = name
  promptDraft.value = clone(value)
  versions.value = []
  clearStatus()
  loadPromptHistory().catch((reason: unknown) => {
    if (name === selectedPromptName.value) {
      errorMessage.value = reason instanceof Error ? reason.message : "提示词历史读取失败。"
    }
  })
}

async function initializeMissing() {
  if (!canWrite.value || initializing.value) return
  initializing.value = true
  clearStatus()
  try {
    await initializeManagementConfiguration(adminToken.value)
    await loadAll(true)
    if (!errorMessage.value) message.value = "已初始化缺失的模型管理配置，请填写实际模型参数。已有配置保持不变。"
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "配置初始化失败。"
  } finally {
    initializing.value = false
  }
}

async function saveModel() {
  if (!modelDraft.value || !canWrite.value || isSaving.value) return
  isSaving.value = true
  clearStatus()
  try {
    applyExtraBodyDrafts()
    const changedKeys = Object.fromEntries(
      Object.entries(apiKeys.value).filter(([, value]) => value.trim()),
    ) as Partial<Record<ModelRole, string>>
    configResponse.value = await updateSmartModel(modelDraft.value, adminToken.value, changedKeys, configResponse.value?.model_revision)
    setModelDraft(configResponse.value.config)
    apiKeys.value = { chat: "", embedding: "", reranker: "" }
    message.value = "模型配置已保存。"
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "模型配置保存失败。"
  } finally {
    isSaving.value = false
  }
}

async function testModel(role: ModelRole) {
  if (!modelDraft.value || !canWrite.value || testingRole.value) return
  testingRole.value = role
  clearStatus()
  try {
    applyExtraBodyDrafts()
    const changedKeys = Object.fromEntries(
      Object.entries(apiKeys.value).filter(([, value]) => value.trim()),
    ) as Partial<Record<ModelRole, string>>
    const result = await testSmartModel(role, adminToken.value, modelDraft.value, changedKeys)
    message.value = `${modelRoles.find((item) => item.key === role)?.label ?? role}连接成功：${result.summary}，耗时 ${result.duration_ms}ms。`
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "模型连接测试失败。"
  } finally {
    testingRole.value = null
  }
}

async function savePrompt() {
  if (!configResponse.value || !promptDraft.value || !selectedPromptName.value || !canWrite.value || isSaving.value) return
  isSaving.value = true
  clearStatus()
  try {
    const saved = await updatePromptConfig(selectedPromptName.value, promptDraft.value, adminToken.value, configResponse.value?.prompt_revisions?.[selectedPromptName.value])
    configResponse.value.prompts.prompts[selectedPromptName.value] = saved
    promptDraft.value = clone(saved)
    message.value = "提示词已校验并发布，新版本已记录。"
    await loadPromptHistory()
    await refreshPromptRevisions()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "提示词发布失败。"
  } finally {
    isSaving.value = false
  }
}

async function loadPromptHistory() {
  const name = selectedPromptName.value
  if (!name) return
  const result = await listPromptVersions(name)
  if (selectedPromptName.value === name) versions.value = result
}

async function refreshPromptRevisions() {
  const current = await getSmartConfig()
  const name = selectedPromptName.value
  if (!configResponse.value || !current.prompts.prompts[name]) return
  configResponse.value.prompts.prompts[name] = current.prompts.prompts[name]
  configResponse.value.prompt_revisions = {
    ...configResponse.value.prompt_revisions,
    [name]: current.prompt_revisions?.[name] ?? "",
  }
  promptDraft.value = clone(current.prompts.prompts[name])
}

async function rollbackPrompt(version: ConfigVersion) {
  if (!configResponse.value || !canWrite.value || isSaving.value) return
  isSaving.value = true
  clearStatus()
  try {
    const restored = await rollbackPromptConfig(selectedPromptName.value, version.id, adminToken.value, configResponse.value?.prompt_revisions?.[selectedPromptName.value])
    configResponse.value.prompts.prompts[selectedPromptName.value] = restored
    promptDraft.value = clone(restored)
    message.value = `已回滚到版本 v${version.version_number}，并生成新的回滚记录。`
    await loadPromptHistory()
    await refreshPromptRevisions()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "提示词回滚失败。"
  } finally {
    isSaving.value = false
  }
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(new Date(value))
}

// App.vue 会缓存管理页面；每次重新进入时都需要重新读取后端运行时状态，
// 否则后端重启或切换环境后仍会显示上一次的“只读”快照。
onActivated(() => loadAll())
</script>

<template>
  <AppShell>
    <PageHeader eyebrow="Runtime Configuration" title="智能配置" description="集中管理模型、业务提示词与 Skill 分析方法。" :stats="stats">
      <template #actions><BaseButton variant="outline" :disabled="isRefreshing" @click="loadAll(true)"><RefreshCw :class="isRefreshing && 'animate-spin'" />刷新</BaseButton></template>
    </PageHeader>

    <div class="mb-5 flex flex-wrap items-center justify-between gap-3 border-b">
      <div class="flex gap-1" role="tablist">
        <button v-for="tab in [{ key: 'agent', label: '问数模型', icon: BrainCircuit }, { key: 'model', label: '辅助模型', icon: BrainCircuit }, { key: 'prompts', label: '提示词配置', icon: Braces }, { key: 'skills', label: 'Skill 管理', icon: BookOpenText }, { key: 'tools', label: '工具说明', icon: Braces }, { key: 'diagnostics', label: '模型诊断', icon: Activity }]" :key="tab.key" type="button" class="flex h-10 items-center gap-2 border-b-2 px-3 text-sm font-medium" :class="activeTab === tab.key ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground'" @click="activeTab = tab.key as Tab"><component :is="tab.icon" class="size-4" />{{ tab.label }}</button>
      </div>
      <label v-if="(configResponse ?? setupStatus)?.write_enabled && (configResponse ?? setupStatus)?.write_token_required" class="mb-2 flex items-center gap-2 text-xs text-muted-foreground"><KeyRound class="size-4" />管理令牌<input v-model="adminToken" type="password" class="h-8 w-52 rounded-md border bg-background px-2 text-sm" placeholder="保存或回滚时必填" /></label>
      <BaseBadge v-else-if="(configResponse ?? setupStatus)?.write_enabled" variant="success" class="mb-2">管理员可写入</BaseBadge>
      <BaseBadge v-else variant="outline" class="mb-2">后端未启用配置写入</BaseBadge>
    </div>

    <BaseAlert v-if="errorMessage" class="mb-4" title="操作失败" variant="destructive"><template #icon><AlertTriangle /></template>{{ errorMessage }}</BaseAlert>
    <BaseAlert v-if="message" class="mb-4" title="操作成功"><template #icon><CheckCircle2 /></template>{{ message }}</BaseAlert>
    <BaseAlert v-if="(configResponse ?? setupStatus)?.write_enabled === false" class="mb-4" title="配置当前为只读">请在后端启用 MODEL_ADMIN_WRITE_ENABLED；本机开发可同时设置 MODEL_ADMIN_TOKEN_REQUIRED=false，生产环境必须使用管理令牌。</BaseAlert>
    <LoadingSkeleton v-if="isLoading && activeTab !== 'diagnostics'" :rows="6" row-class="h-14" />
    <BaseAlert v-if="!isLoading && needsSetup" class="mb-4" title="模型管理配置尚未初始化">
      <p>初始化只补齐缺少的模型管理项和标准提示词，不覆盖已有配置。之后可填写实际模型地址与名称。</p>
      <BaseButton class="mt-3" :disabled="!canWrite || initializing" @click="initializeMissing">{{ initializing ? "正在初始化…" : "初始化模型管理入口" }}</BaseButton>
    </BaseAlert>
    <AgentRuntimePanel v-if="!isLoading && activeTab === 'agent'" :key="setupStatus?.missing_resources.join(',')" :can-write="canWrite" :admin-token="adminToken" />
    <ModelDiagnosticsPanel v-else-if="activeTab === 'diagnostics'" />

    <section v-if="!isLoading && activeTab === 'model' && modelDraft" class="grid gap-5">
      <div class="grid gap-4 border-b pb-5 md:grid-cols-2">
        <label class="form-field">Provider 标识<input v-model="modelDraft.provider" class="form-control" placeholder="openai_compatible" /></label>
        <div class="flex items-end text-xs leading-5 text-muted-foreground">三个模型角色相互独立，可分别接入统一网关、底层模型服务或停用。密钥只写入外部环境文件，不保存到此配置。</div>
      </div>

      <article v-for="role in modelRoles" :key="role.key" class="grid gap-4 rounded-lg border p-5">
        <header class="flex flex-wrap items-start justify-between gap-3">
          <div><h2 class="font-semibold">{{ role.label }}</h2><p class="mt-1 text-xs text-muted-foreground">{{ role.description }}</p></div>
          <div class="flex items-center gap-3"><BaseButton variant="outline" size="sm" :disabled="!canWrite || !modelDraft.models[role.key].enabled || testingRole != null" @click="testModel(role.key)"><LoaderCircle v-if="testingRole === role.key" class="animate-spin" /><Activity v-else />连接测试</BaseButton><BaseBadge :variant="configResponse?.api_key_configured[role.key] ? 'success' : 'outline'">{{ modelDraft.models[role.key].authentication.type === 'none' ? '无需密钥' : (configResponse?.api_key_configured[role.key] ? '密钥已配置' : '密钥未配置') }}</BaseBadge><BaseSwitch v-model="modelDraft.models[role.key].enabled" label="启用" /></div>
        </header>
        <div class="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <label class="form-field xl:col-span-2">Base URL<input v-model="modelDraft.models[role.key].base_url" class="form-control" placeholder="http://model-gateway.internal" /></label>
          <label class="form-field">接口路径<input v-model="modelDraft.models[role.key].path" class="form-control" placeholder="/v1/..." /></label>
          <label class="form-field">模型名称<input v-model="modelDraft.models[role.key].model" class="form-control" /></label>
          <BaseSwitch v-model="modelDraft.models[role.key].send_model" label="发送 model 字段" />
          <label class="form-field">鉴权方式<BaseSelect v-model="modelDraft.models[role.key].authentication.type" :options="[{ value: 'none', label: '无鉴权' }, { value: 'bearer', label: 'Bearer Token' }, { value: 'header', label: '自定义请求头' }]" /></label>
          <label class="form-field">鉴权请求头<input v-model="modelDraft.models[role.key].authentication.header" class="form-control" :disabled="modelDraft.models[role.key].authentication.type === 'none'" placeholder="accessKey" /></label>
          <label class="form-field">值前缀<input v-model="modelDraft.models[role.key].authentication.prefix" class="form-control" :disabled="modelDraft.models[role.key].authentication.type === 'none'" placeholder="Bearer " /></label>
          <label class="form-field">密钥环境变量<input v-model="modelDraft.models[role.key].api_key_env" class="form-control" :disabled="modelDraft.models[role.key].authentication.type === 'none'" placeholder="MODEL_CHAT_API_KEY" /></label>
          <div class="form-field"><label :for="`${role.key}-timeout`">请求超时（秒）</label><BaseNumberField :id="`${role.key}-timeout`" v-model="modelDraft.models[role.key].timeout_seconds" :min="1" :max="600" :aria-label="`${role.label}请求超时（秒）`" /></div>
          <label class="form-field md:col-span-2">API Key<span class="text-xs font-normal text-muted-foreground">连接测试会直接使用当前输入；点击“保存全部模型配置”后才会持久化。</span><input v-model="apiKeys[role.key]" type="password" class="form-control" :disabled="modelDraft.models[role.key].authentication.type === 'none'" :placeholder="configResponse?.api_key_configured[role.key] ? '留空则使用已保存密钥' : '输入 API Key'" /></label>
        </div>
        <div v-if="role.key === 'chat'" class="grid gap-4 border-t pt-4 md:grid-cols-4">
          <div class="form-field"><label for="chat-temperature">Temperature</label><BaseNumberField id="chat-temperature" v-model="modelDraft.models.chat.temperature" :min="0" :max="2" :step="0.1" nullable aria-label="Temperature" /></div>
          <div class="form-field"><label for="chat-max-tokens">Max tokens</label><BaseNumberField id="chat-max-tokens" v-model="modelDraft.models.chat.max_tokens" :min="1" nullable aria-label="Max tokens" /></div>
          <label class="form-field">响应格式<BaseSelect v-model="modelDraft.models.chat.response_format" :options="[{ value: 'json_object', label: 'JSON Object' }, { value: 'text', label: 'Text' }]" /></label>
          <BaseSwitch v-model="modelDraft.models.chat.send_response_format" label="发送 response_format 参数" />
          <BaseSwitch v-model="modelDraft.models.chat.chat_template_kwargs.enable_thinking" label="Chat Template 深度思考" />
          <BaseSwitch v-model="modelDraft.models.chat.send_enable_thinking" label="兼容旧接口：发送顶层 enable_thinking" />
          <label class="form-field md:col-span-2">用户消息后缀<input v-model="modelDraft.models.chat.user_message_suffix" class="form-control" placeholder="例如：&#10;/no_think" /></label>
        </div>
        <div v-else-if="role.key === 'embedding'" class="grid gap-4 border-t pt-4 md:grid-cols-2">
          <div class="form-field"><label for="embedding-dimensions">向量维度（可留空）</label><BaseNumberField id="embedding-dimensions" v-model="modelDraft.models.embedding.dimensions" :min="1" nullable aria-label="向量维度（可留空）" /></div>
          <label class="form-field">编码格式<BaseSelect v-model="modelDraft.models.embedding.encoding_format" :options="[{ value: 'float', label: 'float' }, { value: 'base64', label: 'base64' }]" /></label>
          <label class="form-field">User 字段（可留空）<input v-model="modelDraft.models.embedding.user" class="form-control" placeholder="user" /></label>
        </div>
        <div v-else class="grid gap-4 border-t pt-4 md:grid-cols-2">
          <label class="form-field">候选字段名<BaseSelect v-model="modelDraft.models.reranker.documents_field" :options="[{ value: 'documents', label: 'documents' }, { value: 'texts', label: 'texts（行内 bge 接口）' }]" /></label>
          <div class="form-field"><label for="reranker-top-n">Rerank Top N</label><BaseNumberField id="reranker-top-n" v-model="modelDraft.models.reranker.top_n" :min="1" :max="1000" aria-label="Rerank Top N" /></div>
          <BaseSwitch v-model="modelDraft.models.reranker.send_top_n" label="发送 top_n 字段" />
          <BaseSwitch v-model="modelDraft.models.reranker.send_return_documents" label="发送 return_documents 字段" />
        </div>
        <label class="form-field border-t pt-4">附加请求参数（JSON）
          <span class="text-xs font-normal text-muted-foreground">用于 top_p、seed、frequency_penalty、stop、repetition_penalty 和厂商扩展字段；系统管理的核心字段不可覆盖。</span>
          <textarea v-model="extraBodyDrafts[role.key]" class="form-control min-h-28 resize-y py-2 font-mono text-xs leading-5" spellcheck="false" placeholder="{}" />
        </label>
      </article>
      <div class="flex items-center justify-between gap-3"><div class="flex gap-2 text-xs text-muted-foreground"><ShieldCheck class="size-4 shrink-0" />模型只参与语义解析和候选匹配，数据查询由服务端按权限和查询规则执行。</div><BaseButton :disabled="!canWrite || isSaving" @click="saveModel"><LoaderCircle v-if="isSaving" class="animate-spin" /><Save v-else />保存全部模型配置</BaseButton></div>
    </section>

    <div v-if="activeTab === 'prompts'" class="mb-4 flex gap-2">
      <BaseButton :variant="inquiryPrompts ? 'default' : 'outline'" :aria-pressed="inquiryPrompts" @click="inquiryPrompts = true">问数通用提示词</BaseButton>
      <BaseButton :variant="inquiryPrompts ? 'outline' : 'default'" :aria-pressed="!inquiryPrompts" @click="inquiryPrompts = false">辅助节点提示词</BaseButton>
    </div>
    <KeepAlive>
      <InquiryPromptPanel v-if="!isLoading && activeTab === 'prompts' && inquiryPrompts" :can-write="canWrite" :admin-token="adminToken" :refresh-key="skillRefreshKey" />
    </KeepAlive>
    <InquiryToolsPanel v-if="!isLoading && activeTab === 'tools'" :key="skillRefreshKey" />

    <section v-if="activeTab === 'prompts' && !inquiryPrompts" class="grid min-h-[560px] gap-5 lg:grid-cols-[260px_minmax(0,1fr)_300px]">
      <nav class="border-r pr-4">
        <button v-for="[name, prompt] in promptEntries" :key="name" type="button" :disabled="isSaving" class="mb-1 w-full border-l-2 px-3 py-2 text-left" :class="selectedPromptName === name ? 'border-primary bg-muted' : 'border-transparent hover:bg-muted/60'" @click="selectPrompt(name)"><span class="block text-sm font-medium">{{ prompt.display_name || name }}</span><span class="mt-1 block text-xs text-muted-foreground">{{ name }}</span></button>
      </nav>
      <div v-if="promptDraft" class="grid content-start gap-4">
        <div><div class="flex flex-wrap items-center gap-2"><h2 class="font-semibold">{{ promptDraft.display_name }}</h2><BaseBadge variant="outline">{{ promptDraft.version }}</BaseBadge></div><p class="mt-1 text-sm text-muted-foreground">{{ promptDraft.description }}</p></div>
        <BaseSwitch v-if="promptDraft.system != null || promptDraft.user_template != null" v-model="promptDraft.enable_thinking" label="开启该节点的深度思考" />
        <label v-for="field in visiblePromptFields" :key="field.key" class="form-field">{{ field.label }}
          <span v-if="!promptDraft.editable_fields.includes(field.key)" class="text-xs font-normal text-muted-foreground">核心约束，只读保护</span>
          <textarea v-model="promptDraft[field.key]" class="form-control min-h-40 resize-y py-2 font-mono text-xs leading-5" :disabled="!promptDraft.editable_fields.includes(field.key)" />
        </label>
        <div class="flex flex-wrap items-center justify-between gap-3 border-t pt-4"><div class="flex flex-wrap gap-1"><BaseBadge v-for="variable in currentPromptVariables" :key="variable" variant="secondary">{{ variable }}</BaseBadge></div><BaseButton :disabled="!canWrite || isSaving || !promptDraft.editable_fields.length" @click="savePrompt"><Save />校验并发布</BaseButton></div>
      </div>
      <aside class="border-l pl-4"><h2 class="flex items-center gap-2 text-sm font-semibold"><History class="size-4" />版本记录</h2><p v-if="!versions.length" class="mt-4 text-xs text-muted-foreground">首次发布时将自动保存系统基线。</p><div class="mt-3 grid gap-2"><div v-for="version in versions" :key="version.id" class="rounded-md border p-3 text-xs"><div class="flex items-center justify-between gap-2"><span class="font-medium">v{{ version.version_number }} · {{ version.action === 'rollback' ? '回滚' : '发布' }}</span><BaseButton variant="ghost" size="sm" :disabled="!canWrite || isSaving" @click="rollbackPrompt(version)"><RotateCcw />回滚</BaseButton></div><p class="mt-1 text-muted-foreground">{{ version.created_by }} · {{ formatDate(version.created_at) }}</p></div></div></aside>
    </section>

    <KeepAlive>
      <SkillConfigPanel v-if="!isLoading && activeTab === 'skills'" :can-write="canWrite" :admin-token="adminToken" :refresh-key="skillRefreshKey" />
    </KeepAlive>
  </AppShell>
</template>
