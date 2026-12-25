<script setup lang="ts">
import { computed, onActivated, ref } from "vue"
import { Activity, AlertTriangle, Server, BrainCircuit, CheckCircle2, History, KeyRound, LoaderCircle, RotateCcw, Save, ShieldCheck } from "@lucide/vue"

import { TabsRoot, TabsList, TabsTrigger, TabsContent } from "reka-ui"
import AppShell from "@/components/AppShell.vue"
import PageHeader from "@/components/PageHeader.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseNumberField from "@/components/ui/BaseNumberField.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseSwitch from "@/components/ui/BaseSwitch.vue"
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue"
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

const tabs = [
  { key: "agent", label: "问数模型" },
  { key: "model", label: "辅助模型" },
  { key: "prompts", label: "提示词配置" },
  { key: "skills", label: "Skill 管理" },
  { key: "tools", label: "工具说明" },
  { key: "diagnostics", label: "模型诊断" },
] as const
type Tab = (typeof tabs)[number]["key"]
type PromptField = "system" | "user_template" | "query_prefix" | "query_template"

const activeTab = ref<Tab>("agent")
const agentPanel = ref<{ busy: boolean; requestRefresh(): Promise<void> } | null>(null)
const currentAgent = ref<{ source: string; model: string } | null>(null)
const skillRefreshKey = ref(0)
const inquiryPrompts = ref(true)
const configResponse = ref<SmartConfigResponse | null>(null)
const modelDraft = ref<ModelRuntimeConfig | null>(null)
const selectedPromptName = ref("")
const promptDraft = ref<PromptTemplateConfig | null>(null)
const versions = ref<ConfigVersion[]>([])
const historyError = ref("")
const historyLoading = ref(false)
let historyRequest = 0
const stalePrompts = ref(new Set<string>())
const revisionMissing = computed(() => stalePrompts.value.has(selectedPromptName.value))
const pending = ref<
  | { kind: "refresh" }
  | { kind: "select"; name: string }
  | { kind: "rollback"; version: ConfigVersion }
  | null
>(null)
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
const access = computed(() => configResponse.value ?? setupStatus.value)
const needsToken = computed(() => access.value?.write_enabled && access.value.write_token_required)
const stats = computed(() => [
  {
    icon: Server,
    title: activeTab.value === "agent" ? "配置来源" : "模型服务商",
    value: (activeTab.value === "agent" ? currentAgent.value?.source : configResponse.value?.config.provider) || "—",
    text: true,
  },
  {
    icon: BrainCircuit,
    title: activeTab.value === "agent" ? "当前问数模型" : "对话模型",
    value: (activeTab.value === "agent" ? currentAgent.value?.model : configResponse.value?.config.models.chat.model) || "—",
    text: true,
  },
  {
    icon: ShieldCheck,
    title: "配置写入",
    text: true,
    value: !access.value
      ? "—"
      : !access.value.write_enabled
        ? "只读"
        : needsToken.value
          ? "需要管理令牌"
          : "已启用",
    hint:
      access.value?.write_enabled === false
        ? "后端未启用配置写入（MODEL_ADMIN_WRITE_ENABLED）。生产环境必须使用管理令牌。"
        : undefined,
  },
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
  access.value?.write_enabled && (!needsToken.value || adminToken.value.trim()),
))

const busy = computed(
  () =>
    isLoading.value ||
    isRefreshing.value ||
    isSaving.value ||
    initializing.value ||
    testingRole.value !== null,
)
const promptDirty = computed(() => {
  const saved = configResponse.value?.prompts.prompts[selectedPromptName.value]
  const draft = promptDraft.value
  if (!saved || !draft) return false
  return (
    draft.enable_thinking !== saved.enable_thinking ||
    promptFields.some(({ key }) => draft[key] !== saved[key])
  )
})
const modelDirty = computed(() => {
  const model = configResponse.value?.config
  if (!model) return false
  return (
    JSON.stringify(modelDraft.value) !== JSON.stringify(model) ||
    modelRoles.some(
      ({ key }) =>
        apiKeys.value[key] ||
        extraBodyDrafts.value[key] !== JSON.stringify(model.models[key].extra_body ?? {}, null, 2),
    )
  )
})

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

async function loadAll(refresh = false, discard = false) {
  if (isRefreshing.value || isSaving.value || initializing.value || testingRole.value) return
  isRefreshing.value = true
  clearStatus()
  try {
    const [configResult, statusResult] = await Promise.allSettled([
      getSmartConfig(),
      getConfigurationSetupStatus(),
    ])
    if (statusResult.status === "fulfilled") setupStatus.value = statusResult.value
    if (configResult.status === "rejected") throw configResult.reason
    const previous = configResponse.value
    const next = { ...configResult.value }
    // 自动重读权限时，编辑中的内容和原修订必须同时保留，否则会覆盖别人的更新。
    const keepPrompt = !discard && promptDirty.value
    if (previous && !discard && modelDirty.value) {
      next.config = previous.config
      next.model_revision = previous.model_revision
    } else {
      setModelDraft(next.config)
      apiKeys.value = { chat: "", embedding: "", reranker: "" }
    }
    if (previous && keepPrompt) {
      next.prompts = previous.prompts
      next.prompt_revisions = previous.prompt_revisions
    } else {
      stalePrompts.value.clear()
    }
    configResponse.value = next
    const selected = selectedPromptName.value
    if (!keepPrompt) {
      const prompts = next.prompts.prompts
      applySelection(prompts[selected] ? selected : (Object.keys(prompts)[0] ?? ""))
    }
    if (refresh) skillRefreshKey.value++
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "配置加载失败。"
  } finally {
    isLoading.value = false
    isRefreshing.value = false
  }
}

async function requestRefresh() {
  if (busy.value) return
  if (activeTab.value === "agent" && agentPanel.value) {
    // 问数模型只刷新自身快照及页面权限，不丢弃其他页签的草稿。
    await Promise.all([agentPanel.value.requestRefresh(), loadAll()])
    return
  }
  if (promptDirty.value || modelDirty.value) pending.value = { kind: "refresh" }
  else await loadAll(true)
}

function applySelection(name: string) {
  const value = configResponse.value?.prompts.prompts[name]
  selectedPromptName.value = name
  promptDraft.value = value ? clone(value) : null
  clearStatus()
  loadPromptHistory(name)
}

function selectPrompt(name: string) {
  if (
    busy.value ||
    name === selectedPromptName.value ||
    !configResponse.value?.prompts.prompts[name]
  )
    return
  if (promptDirty.value) pending.value = { kind: "select", name }
  else applySelection(name)
}

async function confirmAction() {
  const action = pending.value
  pending.value = null
  if (!action || busy.value) return
  if (action.kind === "refresh") await loadAll(true, true)
  else if (action.kind === "select") applySelection(action.name)
  else await rollbackPrompt(action.version)
}

async function initializeMissing() {
  if (!canWrite.value || busy.value) return
  initializing.value = true
  clearStatus()
  try {
    const result = await initializeManagementConfiguration(adminToken.value)
    if (setupStatus.value) setupStatus.value.missing_resources = result.missing_resources
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "配置初始化失败。"
    return
  } finally {
    initializing.value = false
  }
  await loadAll(true)
  message.value = errorMessage.value
    ? "已初始化缺失的模型管理配置，暂时无法读取最新配置，请刷新页面后核对。"
    : "已初始化缺失的模型管理配置，请填写实际模型参数。已有配置保持不变。"
  errorMessage.value = ""
}

async function saveModel() {
  const current = configResponse.value
  if (!current || !modelDraft.value || !canWrite.value || busy.value) return
  isSaving.value = true
  clearStatus()
  try {
    applyExtraBodyDrafts()
    const changedKeys = Object.fromEntries(
      Object.entries(apiKeys.value).filter(([, value]) => value.trim()),
    ) as Partial<Record<ModelRole, string>>
    const saved = await updateSmartModel(
      modelDraft.value,
      adminToken.value,
      changedKeys,
      current.model_revision,
    )
    // 保存模型不能给尚未发布的提示词草稿换上其他人刚写入的修订号。
    configResponse.value = {
      ...saved,
      prompts: current.prompts,
      prompt_revisions: current.prompt_revisions,
    }
    setModelDraft(saved.config)
    apiKeys.value = { chat: "", embedding: "", reranker: "" }
    message.value = "模型配置已保存。"
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "模型配置保存失败。"
  } finally {
    isSaving.value = false
  }
}

async function testModel(role: ModelRole) {
  if (!modelDraft.value || !canWrite.value || busy.value) return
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

function loadPromptHistory(name: string) {
  // 同一节点可重复进入，单靠名称不能识别第一次进入时尚未完成的请求。
  const request = ++historyRequest
  versions.value = []
  historyError.value = ""
  historyLoading.value = Boolean(name)
  if (!name) return
  listPromptVersions(name)
    .then((result) => {
      if (request === historyRequest) versions.value = result
    })
    .catch(() => {
      if (request === historyRequest) historyError.value = "暂时无法读取历史版本，请重试。"
    })
    .finally(() => {
      if (request === historyRequest) historyLoading.value = false
    })
}

function savePrompt() {
  return writePrompt()
}

function rollbackPrompt(version: ConfigVersion) {
  const available = versions.value.some(
    (row) => row.id === version.id && row.resource_key === selectedPromptName.value,
  )
  if (promptDirty.value || !available) return
  return writePrompt(version)
}

async function writePrompt(version?: ConfigVersion) {
  const config = configResponse.value
  const name = selectedPromptName.value
  const draft = promptDraft.value
  if (!config || !draft || !name || !canWrite.value || busy.value || revisionMissing.value) return
  if (!version && !draft.editable_fields.length) return
  const revision = config.prompt_revisions?.[name]
  isSaving.value = true
  clearStatus()
  try {
    const write = version
      ? rollbackPromptConfig(name, version.id, adminToken.value, revision)
      : updatePromptConfig(name, draft, adminToken.value, revision)
    const saved = await write.catch((error: unknown) => {
      const fallback = version ? "提示词回滚失败。" : "提示词发布失败。"
      errorMessage.value = error instanceof Error ? error.message : fallback
    })
    if (!saved) return
    config.prompts.prompts[name] = saved
    promptDraft.value = clone(saved)
    message.value = version
      ? `已回滚到版本 v${version.version_number}，并生成新的回滚记录。`
      : "提示词已校验并发布，新版本已记录。"
    // 写入回执只有正文。历史读取失败不影响修订同步，回读不一致时禁止继续使用旧修订。
    loadPromptHistory(name)
    const current = await getSmartConfig().catch(() => null)
    const nextRevision = current?.prompt_revisions?.[name]
    if (current) {
      config.write_enabled = current.write_enabled
      config.write_token_required = current.write_token_required
    }
    const latest = current?.prompts?.prompts?.[name]
    if ((revision && !nextRevision) || JSON.stringify(latest) !== JSON.stringify(saved)) {
      stalePrompts.value.add(name)
    } else if (nextRevision) {
      config.prompt_revisions = { ...config.prompt_revisions, [name]: nextRevision }
    }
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
    <TabsRoot v-model="activeTab">
      <PageHeader
        title="智能配置"
        :stats="stats"
        :refreshing="isRefreshing"
        :refresh-disabled="busy || agentPanel?.busy"
        @refresh="requestRefresh"
      >
        <TabsList class="workspace-tabs" aria-label="智能配置分区">
          <TabsTrigger v-for="tab in tabs" :key="tab.key" :value="tab.key">{{
            tab.label
          }}</TabsTrigger>
        </TabsList>
        <template #actions>
          <label v-if="needsToken" class="flex items-center gap-2 text-xs text-muted-foreground">
            <KeyRound class="size-4" />管理令牌
            <input
              v-model="adminToken"
              type="password"
              class="h-8 w-44 rounded-md border bg-background px-2 text-sm"
              placeholder="保存或回滚时必填"
            />
          </label>
        </template>
      </PageHeader>
      <TabsContent :value="activeTab" class="outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <BaseAlert v-if="errorMessage" class="mb-4" title="操作失败" variant="destructive"><template #icon><AlertTriangle /></template>{{ errorMessage }}</BaseAlert>
        <BaseAlert v-if="message" class="mb-4" title="操作成功"><template #icon><CheckCircle2 /></template>{{ message }}</BaseAlert>
        <LoadingSkeleton v-if="isLoading && activeTab !== 'diagnostics'" :rows="6" row-class="h-14" />
        <BaseAlert v-if="!isLoading && needsSetup" class="mb-4" title="模型管理配置尚未初始化">
          <p>
            初始化只补齐缺少的模型管理项和标准提示词，不覆盖已有配置。之后可填写实际模型地址与名称。
          </p>
          <BaseButton class="mt-3" :disabled="!canWrite || busy" @click="initializeMissing">{{
            initializing ? "正在初始化…" : "初始化模型管理入口"
          }}</BaseButton>
        </BaseAlert>
        <KeepAlive>
          <AgentRuntimePanel
            v-if="!isLoading && activeTab === 'agent'"
            ref="agentPanel"
            @loaded="currentAgent = $event"
            :key="String(setupStatus?.missing_resources.includes('agent-runtime') ?? false)"
            :can-write="canWrite"
            :admin-token="adminToken"
          />
        </KeepAlive>
        <ModelDiagnosticsPanel v-if="activeTab === 'diagnostics'" />

        <fieldset
          v-if="!isLoading && activeTab === 'model' && modelDraft"
          :disabled="busy || !canWrite"
          class="grid min-w-0 gap-5"
        >
          <div class="grid gap-4 border-b pb-5 md:grid-cols-2">
            <label class="form-field">Provider 标识<input v-model="modelDraft.provider" class="form-control" placeholder="openai_compatible" /></label>
            <div class="flex items-end text-xs leading-5 text-muted-foreground">三个模型角色相互独立，可分别接入统一网关、底层模型服务或停用。密钥只写入外部环境文件，不保存到此配置。</div>
          </div>

          <article v-for="role in modelRoles" :key="role.key" class="grid gap-4 rounded-lg border p-5">
            <header class="flex flex-wrap items-start justify-between gap-3">
              <div><h2 class="font-semibold">{{ role.label }}</h2><p class="mt-1 text-xs text-muted-foreground">{{ role.description }}</p></div>
              <div class="flex items-center gap-3"><BaseButton variant="outline" size="sm" :disabled="!canWrite || !modelDraft.models[role.key].enabled || busy" @click="testModel(role.key)"><LoaderCircle v-if="testingRole === role.key" class="animate-spin" /><Activity v-else />连接测试</BaseButton><BaseBadge :variant="configResponse?.api_key_configured[role.key] ? 'success' : 'outline'">{{ modelDraft.models[role.key].authentication.type === 'none' ? '无需密钥' : (configResponse?.api_key_configured[role.key] ? '密钥已配置' : '密钥未配置') }}</BaseBadge><BaseSwitch v-model="modelDraft.models[role.key].enabled" label="启用" /></div>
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
          <div class="flex items-center justify-between gap-3"><div class="flex gap-2 text-xs text-muted-foreground"><ShieldCheck class="size-4 shrink-0" />模型只参与语义解析和候选匹配，数据查询由服务端按权限和查询规则执行。</div><BaseButton :disabled="!canWrite || busy" @click="saveModel"><LoaderCircle v-if="isSaving" class="animate-spin" /><Save v-else />保存全部模型配置</BaseButton></div>
        </fieldset>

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
            <button
              v-for="[name, prompt] in promptEntries"
              :key="name"
              type="button"
              :disabled="busy"
              class="mb-1 w-full border-l-2 px-3 py-2 text-left"
              :class="
                selectedPromptName === name
                  ? 'border-primary bg-muted'
                  : 'border-transparent hover:bg-muted/60'
              "
              @click="selectPrompt(name)"
            >
              <span class="block text-sm font-medium">{{ prompt.display_name || name }}</span
              ><span class="mt-1 block text-xs text-muted-foreground">{{ name }}</span>
            </button>
          </nav>
          <div v-if="promptDraft" class="grid content-start gap-4">
            <div>
              <div class="flex flex-wrap items-center gap-2">
                <h2 class="font-semibold">{{ promptDraft.display_name }}</h2>
                <BaseBadge variant="outline">{{ promptDraft.version }}</BaseBadge>
              </div>
              <p class="mt-1 text-sm text-muted-foreground">{{ promptDraft.description }}</p>
            </div>
            <BaseAlert v-if="revisionMissing" title="当前版本待核对"
              >写入已完成，但无法确认最新修订。请刷新配置后再编辑或回滚。</BaseAlert
            >
            <BaseSwitch
              v-if="promptDraft.system != null || promptDraft.user_template != null"
              :disabled="!canWrite || busy || revisionMissing"
              v-model="promptDraft.enable_thinking"
              label="开启该节点的深度思考"
            />
            <label v-for="field in visiblePromptFields" :key="field.key" class="form-field"
              >{{ field.label }}
              <span
                v-if="!promptDraft.editable_fields.includes(field.key)"
                class="text-xs font-normal text-muted-foreground"
                >核心约束，只读保护</span
              >
              <textarea
                v-model="promptDraft[field.key]"
                class="form-control min-h-40 resize-y py-2 font-mono text-xs leading-5"
                :disabled="
                  !canWrite ||
                  busy ||
                  revisionMissing ||
                  !promptDraft.editable_fields.includes(field.key)
                "
              />
            </label>
            <div class="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
              <div class="flex flex-wrap gap-1">
                <BaseBadge
                  v-for="variable in currentPromptVariables"
                  :key="variable"
                  variant="secondary"
                  >{{ variable }}</BaseBadge
                >
              </div>
              <BaseButton
                :disabled="!canWrite || busy || revisionMissing || !promptDraft.editable_fields.length"
                @click="savePrompt"
                ><Save />校验并发布</BaseButton
              >
            </div>
          </div>
          <aside class="border-l pl-4">
            <h2 class="flex items-center gap-2 text-sm font-semibold">
              <History class="size-4" />版本记录
            </h2>
            <p v-if="historyLoading" class="mt-4 text-xs text-muted-foreground">正在读取历史版本…</p>
            <div v-else-if="historyError" role="status" class="mt-4 text-xs">
              {{ historyError }}
              <BaseButton
                variant="outline"
                size="sm"
                :disabled="busy"
                @click="loadPromptHistory(selectedPromptName)"
                >重试</BaseButton
              >
            </div>
            <p v-else-if="!versions.length" class="mt-4 text-xs text-muted-foreground">
              首次发布时将自动保存系统基线。
            </p>
            <p v-else-if="promptDirty" class="mt-4 text-xs text-muted-foreground">
              当前草稿尚未发布，请先发布或放弃修改后再回滚。
            </p>
            <div class="mt-3 grid gap-2">
              <div v-for="version in versions" :key="version.id" class="rounded-md border p-3 text-xs">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-medium"
                    >v{{ version.version_number }} ·
                    {{ version.action === "rollback" ? "回滚" : "发布" }}</span
                  ><BaseButton
                    variant="ghost"
                    size="sm"
                    :disabled="!canWrite || busy || revisionMissing || promptDirty"
                    @click="pending = { kind: 'rollback', version }"
                    ><RotateCcw />回滚</BaseButton
                  >
                </div>
                <p class="mt-1 text-muted-foreground">
                  {{ version.created_by }} · {{ formatDate(version.created_at) }}
                </p>
              </div>
            </div>
          </aside>
        </section>

        <KeepAlive>
          <SkillConfigPanel v-if="!isLoading && activeTab === 'skills'" :can-write="canWrite" :admin-token="adminToken" :refresh-key="skillRefreshKey" />
        </KeepAlive>
      </TabsContent>
    </TabsRoot>
    <ConfirmDialog
      :open="Boolean(pending)"
      :title="pending?.kind === 'rollback' ? '回滚提示词' : '放弃未保存的修改？'"
      :confirm-label="pending?.kind === 'rollback' ? '确认回滚' : '放弃修改'"
      :busy="busy"
      @update:open="!$event && (pending = null)"
      @confirm="confirmAction"
    >
      <template v-if="pending?.kind === 'rollback'"
        >将使用 v{{ pending.version.version_number }} 的内容生成新版本。</template
      >
      <template v-else-if="pending?.kind === 'select'">切换节点将放弃当前辅助提示词草稿。</template>
      <template v-else>刷新将放弃未保存的辅助模型参数和辅助提示词草稿。</template>
    </ConfirmDialog>
  </AppShell>
</template>
