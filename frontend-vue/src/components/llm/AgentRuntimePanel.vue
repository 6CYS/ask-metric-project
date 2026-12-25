<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from "vue"
import { AlertTriangle, CheckCircle2, LoaderCircle, PlugZap, Save } from "@lucide/vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseNumberField from "@/components/ui/BaseNumberField.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseSwitch from "@/components/ui/BaseSwitch.vue"
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue"
import { getAgentRuntime, testAgentRuntime, updateAgentRuntime } from "@/lib/api"
import { decodeSampling, encodeSampling, type ThinkingMode } from "@/lib/agentModelDraft"
import type { AgentRuntimeDocument, AgentRuntimeSnapshot } from "@/types/api"

const props = defineProps<{ canWrite: boolean; adminToken: string }>()
const emit = defineEmits<{ loaded: [model: { source: string; model: string }] }>()
const sources = { nacos: "Nacos", database: "应用数据库", file: "本地文件" }
const snapshot = ref<AgentRuntimeSnapshot | null>(null)
const sampling = ref(decodeSampling({}))
const apiKey = ref("")
const error = ref("")
const message = ref("")
const savedDraft = ref("")
const savedUrl = ref("")
const timingOpen = ref(false)
function timingFields(doc: AgentRuntimeDocument) {
  return [
    ["首响应超时", doc.modelFirstResponseTimeoutMs, 600000],
    ["流式空闲超时", doc.modelStreamIdleTimeoutMs, 600000],
    ["最大重试次数", doc.modelRetry.maxRetries, 5],
    ["初始重试间隔", doc.modelRetry.baseDelayMs, 60000],
  ] as const
}
let savedTiming: readonly number[] = []
const confirmRefresh = ref(false)
const advancedOpen = ref(false)
const operation = ref<"load" | "test" | "save" | null>(null)
const busy = computed(() => operation.value !== null)
const disabled = computed(() => !props.canWrite || busy.value)
const draft = computed(() => JSON.stringify([snapshot.value?.document, sampling.value]))
const dirty = computed(() =>
  Boolean(snapshot.value && (apiKey.value.trim() || draft.value !== savedDraft.value)),
)
const normalizedUrl = computed(
  () => snapshot.value?.document.model.baseUrl.trim().replace(/\/+$/, "") ?? "",
)
const changedUrl = computed(() => normalizedUrl.value !== savedUrl.value)
const source = computed(() =>
  snapshot.value?.storage ? sources[snapshot.value.storage] : "当前服务",
)
const keyNeeded = computed(() => changedUrl.value || snapshot.value?.api_key_configured === false)
const keyStatus = computed(() => {
  if (apiKey.value.trim()) return "待更新"
  if (changedUrl.value) return "需重新填写"
  if (snapshot.value?.api_key_configured === true) return "已配置"
  if (snapshot.value?.api_key_configured === false) return "未配置"
  return "状态未知"
})

const modeOptions = computed(() => {
  const options: { value: ThinkingMode; label: string }[] = [
    { value: "default", label: "跟随模型默认" },
    { value: "enabled", label: "开启" },
    { value: "disabled", label: "关闭" },
  ]
  if (sampling.value.mode === "custom") options.push({ value: "custom", label: "使用扩展 JSON" })
  return options
})
const protocols = [
  { value: "thinking", label: "thinking.type", description: "enabled / disabled" },
  { value: "enable_thinking", label: "enable_thinking", description: "true / false" },
  {
    value: "chat_template_kwargs",
    label: "chat_template_kwargs.enable_thinking",
    description: "模板内的布尔开关",
  },
] as const
const effortOptions = computed(() => {
  const options = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]
  const effort = sampling.value.effort
  if (effort && !options.includes(effort)) options.push(effort)
  return [
    { value: "", label: "跟随模型默认" },
    ...options.map((value) => ({ value, label: value })),
  ]
})

function resetStatus() {
  error.value = ""
  message.value = ""
}
watch([draft, apiKey], resetStatus, { flush: "sync" })
watch(
  normalizedUrl,
  () => {
    // 防止把在旧地址下输入的草稿密钥发往新地址。
    if (apiKey.value) apiKey.value = ""
  },
  { flush: "sync" },
)

function accept(result: AgentRuntimeSnapshot) {
  const next = decodeSampling(result.document.model.extraBody)
  snapshot.value = result
  apiKey.value = ""
  sampling.value = next
  savedDraft.value = draft.value
  savedUrl.value = normalizedUrl.value
  savedTiming = timingFields(result.document).map(([, value]) => value)
  emit("loaded", { source: source.value, model: result.document.model.name })
}

async function requestRefresh() {
  if (busy.value) return
  if (dirty.value) confirmRefresh.value = true
  else await load()
}
defineExpose({ busy, requestRefresh })

function prepare(current: AgentRuntimeSnapshot) {
  const { model, compaction } = current.document
  if (!normalizedUrl.value || !model.name.trim()) throw new Error("请填写模型服务地址和模型名称。")
  if (!/^[A-Za-z0-9-]+$/.test(model.authHeader)) throw new Error("请填写有效的认证头名称。")
  if (keyNeeded.value && !apiKey.value.trim())
    throw new Error(
      changedUrl.value ? "地址已更改，请为新地址输入 API Key。" : "请先填写 API Key。",
    )
  if (apiKey.value.trim() && !current.storage) throw new Error("当前后端不支持页面更新密钥。")
  if (apiKey.value.trim() && !/^[!-~]{1,4096}$/.test(apiKey.value.trim()))
    throw new Error("API Key 应为 1 至 4096 个可打印的 ASCII 字符，不能包含空白。")
  if (!Number.isInteger(model.maxTokens) || !Number.isInteger(model.contextWindow))
    throw new Error("上下文窗口和最大输出预算应为整数。")
  if (model.maxTokens >= model.contextWindow) throw new Error("最大输出预算必须小于上下文窗口。")
  if (
    compaction.enabled &&
    model.contextWindow <= compaction.reserveTokens + compaction.keepRecentTokens
  )
    throw new Error(
      `上下文窗口必须大于当前压缩与保留预算之和（${compaction.reserveTokens + compaction.keepRecentTokens}）。`,
    )
  if (sampling.value.topK !== null && !Number.isInteger(sampling.value.topK))
    throw new Error("Top K 应为整数。")
  // 历史值可原样保留，只在用户改动后校验当前范围，避免仅聚焦旧值就被数值控件截断。
  for (const [index, [label, value, limit]] of timingFields(current.document).entries()) {
    if (value !== savedTiming[index] && (!Number.isInteger(value) || value < 1 || value > limit)) {
      timingOpen.value = true
      throw new Error(`${label}应为 1 至 ${limit} 的整数。`)
    }
  }
  try {
    const extraBody = encodeSampling(sampling.value, model.extraBody)
    return {
      ...current.document,
      model: { ...model, baseUrl: model.baseUrl.trim(), name: model.name.trim(), extraBody },
    }
  } catch (reason) {
    advancedOpen.value = true
    throw reason
  }
}

let controller: AbortController | undefined
async function run(action: "load" | "test" | "save") {
  const current = snapshot.value
  if (busy.value || (action !== "load" && (!current || !props.canWrite))) return
  if (action === "test" && !current?.storage) return
  operation.value = action
  confirmRefresh.value = false
  resetStatus()
  const request = new AbortController()
  controller = request
  const secret = apiKey.value.trim() || undefined
  const token = props.adminToken
  const timeout = setTimeout(() => request.abort(), 45000)
  try {
    if (action === "load") {
      const result = await getAgentRuntime(request.signal)
      if (controller === request) accept(result)
      return
    }
    if (!current) return
    const document = prepare(current)
    if (action === "save") {
      const saved = await updateAgentRuntime(
        document,
        current.revision,
        token,
        secret,
        request.signal,
      )
      if (controller !== request) return
      accept(saved)
      message.value = `已保存至${source.value}，下一轮问数开始使用。`
    } else {
      const result = await testAgentRuntime(
        document,
        current.revision,
        token,
        secret,
        request.signal,
      )
      if (controller !== request) return
      if (!result.ok) throw new Error(result.summary || "连接失败，请核对模型服务和密钥。")
      message.value = `连接成功，耗时 ${result.duration_ms} 毫秒。${dirty.value ? "草稿尚未保存。" : ""}`
    }
  } catch (reason) {
    if (controller !== request) return
    const detail = reason instanceof Error ? reason.message : ""
    const sensitive = [token, secret].some((value) => value && detail.includes(value))
    if (request.signal.aborted)
      error.value =
        action === "save" ? "保存超时，请刷新核对是否已生效。" : "请求超时，请稍后重试。"
    else error.value = !sensitive && detail ? detail : "操作未完成，请检查服务配置和认证信息。"
  } finally {
    clearTimeout(timeout)
    if (controller === request) {
      controller = undefined
      operation.value = null
    }
  }
}

const load = () => run("load")
const save = () => run("save")
const test = () => run("test")

function deactivate() {
  apiKey.value = ""
  confirmRefresh.value = false
  if (operation.value !== "save") {
    controller?.abort()
    controller = undefined
    operation.value = null
  }
}
onDeactivated(deactivate)
onBeforeUnmount(() => {
  deactivate()
  controller?.abort()
  controller = undefined
})
onActivated(async () => {
  if (!dirty.value) await load()
})
</script>

<template>
  <section
    aria-label="问数 Agent 模型"
    class="agent-model rounded-lg border bg-card"
    :aria-busy="busy"
  >
    <p v-if="!snapshot && busy" class="p-5 text-sm text-muted-foreground">正在读取问数模型配置…</p>
    <BaseAlert v-if="!snapshot && error" title="问数模型读取失败" variant="destructive">
      {{ error }}
      <BaseButton variant="outline" size="sm" :disabled="busy" @click="load">重新读取</BaseButton>
    </BaseAlert>
    <form v-if="snapshot" novalidate autocomplete="off" @submit.prevent="save">
      <fieldset :disabled="disabled" class="space-y-4 p-5">
        <div class="flex flex-wrap items-center gap-2">
          <h2 class="font-semibold">模型连接</h2>
          <BaseBadge variant="outline">OpenAI 兼容</BaseBadge>
          <span v-if="!canWrite" class="field-help">当前只读，请检查写入权限及管理令牌。</span>
        </div>
        <div class="grid gap-4 md:grid-cols-2">
          <label class="form-field"
            >模型服务地址
            <input
              v-model="snapshot.document.model.baseUrl"
              class="form-control"
              type="url"
              spellcheck="false"
              placeholder="填写基础地址，无需添加 /chat/completions"
              required
            />
          </label>
          <label class="form-field"
            >模型名称
            <input
              v-model="snapshot.document.model.name"
              class="form-control"
              spellcheck="false"
              placeholder="填写模型 ID 或推理接入点 ID"
              required
            />
          </label>
          <div class="form-field">
            <div class="flex items-center gap-2">
              <label for="agent-api-key">API Key</label>
              <BaseBadge :variant="keyNeeded && !apiKey.trim() ? 'warning' : 'secondary'">{{
                keyStatus
              }}</BaseBadge>
            </div>
            <input
              id="agent-api-key"
              v-model="apiKey"
              class="form-control"
              type="password"
              autocomplete="new-password"
              spellcheck="false"
              :disabled="!snapshot.storage"
              :required="keyNeeded"
              aria-describedby="agent-key-help"
              :placeholder="keyNeeded ? '请输入该服务的 API Key' : '留空沿用已保存的密钥'"
            />
            <span
              id="agent-key-help"
              class="field-help"
              :class="{ 'text-destructive': changedUrl && !apiKey.trim() }"
            >
              <template v-if="!snapshot.storage">当前后端不支持页面更新密钥和测试草稿。</template>
              <template v-else-if="changedUrl"
                >地址已更改，请输入新密钥。不会向新地址发送已保存的密钥。</template
              >
              <template v-else
                >保存时由服务端加密。已保存的密钥不回显，离开页签将清除新输入的密钥。</template
              >
            </span>
          </div>
          <div class="grid gap-4 sm:grid-cols-2">
            <label class="form-field"
              >认证头名称
              <input
                v-model="snapshot.document.model.authHeader"
                class="form-control"
                placeholder="Authorization"
                required
              />
            </label>
            <label class="form-field"
              >认证前缀
              <input
                v-model="snapshot.document.model.authPrefix"
                class="form-control"
                placeholder="无前缀时留空"
              />
            </label>
          </div>
        </div>
      </fieldset>

      <fieldset :disabled="disabled" class="space-y-4 border-t p-5">
        <h2 class="font-semibold">推理与采样</h2>
        <div class="grid gap-4 md:grid-cols-3">
          <div class="form-field">
            <label for="agent-thinking">深度思考</label>
            <BaseSelect
              id="agent-thinking"
              v-model="sampling.mode"
              :options="modeOptions"
              :disabled="disabled"
            />
          </div>
          <div class="form-field">
            <label for="agent-protocol">思考参数格式</label>
            <BaseSelect
              id="agent-protocol"
              v-model="sampling.protocol"
              :options="protocols"
              content-width="22rem"
              :disabled="disabled || sampling.mode === 'default' || sampling.mode === 'custom'"
            />
          </div>
          <div class="form-field">
            <label for="agent-effort"
              >思考强度 <span class="field-help">reasoning_effort</span></label
            >
            <BaseSelect
              id="agent-effort"
              v-model="sampling.effort"
              :options="effortOptions"
              :disabled="disabled || (sampling.mode === 'disabled' && !sampling.effort)"
            />
          </div>
        </div>
        <p v-if="sampling.mode === 'custom'" class="field-help">
          现有配置使用其他思考格式，请在下方“高级扩展”中查看和编辑。
        </p>
        <p v-else-if="sampling.mode === 'disabled' && sampling.effort" class="field-help">
          关闭深度思考后，建议将思考强度设为“跟随模型默认”，避免参数冲突。
        </p>
        <div class="grid gap-4 md:grid-cols-3">
          <div class="form-field">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <label for="agent-temperature"
                >温度 <span class="field-help">Temperature</span></label
              >
              <BaseSwitch
                v-model="sampling.providerTemperature"
                label="跟随厂商"
                :disabled="disabled"
              />
            </div>
            <BaseNumberField
              id="agent-temperature"
              :model-value="sampling.providerTemperature ? null : sampling.temperature"
              nullable
              :min="0"
              :max="2"
              :step="0.1"
              :disabled="disabled || sampling.providerTemperature"
              :placeholder="sampling.providerTemperature ? '不发送温度参数' : 'Agent 默认 0'"
              @update:model-value="sampling.temperature = $event"
            />
          </div>
          <div class="form-field">
            <label for="agent-top-p">Top P</label>
            <BaseNumberField
              id="agent-top-p"
              v-model="sampling.topP"
              :disabled="disabled"
              nullable
              :min="0"
              :max="1"
              :step="0.05"
              placeholder="跟随模型默认"
            />
          </div>
          <div class="form-field">
            <label for="agent-top-k">Top K</label>
            <BaseNumberField
              id="agent-top-k"
              v-model="sampling.topK"
              :disabled="disabled"
              nullable
              :min="Math.min(1, sampling.topK ?? 1)"
              placeholder="跟随模型默认"
            />
          </div>
        </div>
        <p v-if="sampling.customFields.length" class="field-help">
          现有
          {{ sampling.customFields.join("、") }}
          使用特殊值，请在“高级扩展”中查看。改用表单设置前请移除对应的 JSON 字段。
        </p>
        <p class="field-help">
          按服务商支持的格式设置思考参数。温度与 Top P 建议只调整一项，Top K 留空时不发送。
        </p>
      </fieldset>

      <fieldset :disabled="disabled" class="space-y-3 border-t p-5">
        <h2 class="font-semibold">Token 预算</h2>
        <div class="grid gap-4 md:grid-cols-2">
          <div class="form-field">
            <label for="agent-context">上下文窗口</label>
            <BaseNumberField
              id="agent-context"
              v-model="snapshot.document.model.contextWindow"
              :disabled="disabled"
              :min="1"
            />
          </div>
          <div class="form-field">
            <label for="agent-output">最大输出预算</label>
            <BaseNumberField
              id="agent-output"
              v-model="snapshot.document.model.maxTokens"
              :disabled="disabled"
              :min="1"
            />
          </div>
        </div>
      </fieldset>

      <BaseDisclosure
        v-model:open="timingOpen"
        class="border-t px-5"
        trigger-class="w-full py-4 font-medium"
        content-class="pb-5"
      >
        <template #trigger>
          超时与重试
          <span class="field-help ml-3"
            >首响应 {{ snapshot.document.modelFirstResponseTimeoutMs / 1000 }} 秒 · 流式空闲
            {{ snapshot.document.modelStreamIdleTimeoutMs / 1000 }} 秒 ·
            {{
              snapshot.document.modelRetry.enabled
                ? `最多重试 ${snapshot.document.modelRetry.maxRetries} 次`
                : "不重试"
            }}</span
          >
        </template>
        <fieldset :disabled="disabled" class="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
          <div class="form-field">
            <label for="agent-first">首响应超时（毫秒）</label>
            <BaseNumberField
              id="agent-first"
              v-model="snapshot.document.modelFirstResponseTimeoutMs"
              :disabled="disabled"
              :min="1"
            />
          </div>
          <div class="form-field">
            <label for="agent-idle">流式空闲超时（毫秒）</label>
            <BaseNumberField
              id="agent-idle"
              v-model="snapshot.document.modelStreamIdleTimeoutMs"
              :disabled="disabled"
              :min="1"
            />
          </div>
          <div class="form-field">
            <div class="flex flex-wrap items-center justify-between gap-1">
              <label for="agent-retries">最大重试次数</label>
              <BaseSwitch
                v-model="snapshot.document.modelRetry.enabled"
                :disabled="disabled"
                label="自动重试"
              />
            </div>
            <BaseNumberField
              id="agent-retries"
              v-model="snapshot.document.modelRetry.maxRetries"
              :min="1"
              :disabled="disabled || !snapshot.document.modelRetry.enabled"
            />
          </div>
          <div class="form-field">
            <label for="agent-delay">初始重试间隔（毫秒）</label>
            <BaseNumberField
              id="agent-delay"
              v-model="snapshot.document.modelRetry.baseDelayMs"
              :min="1"
              :disabled="disabled || !snapshot.document.modelRetry.enabled"
            />
          </div>
        </fieldset>
        <p class="field-help mt-2">
          超时最长 600 秒，重试最多 5 次，初始间隔最长 60 秒。超出范围的历史值可原样保留。
        </p>
      </BaseDisclosure>

      <BaseDisclosure
        v-model:open="advancedOpen"
        class="border-t px-5"
        trigger-class="w-full py-4 font-medium"
        content-class="pb-5"
      >
        <template #trigger>
          高级扩展
          <span class="field-help ml-3">用户消息后缀 · 厂商扩展 JSON</span>
        </template>
        <fieldset :disabled="disabled" class="grid gap-4">
          <label class="form-field"
            >用户消息后缀
            <textarea
              v-model="snapshot.document.model.userMessageSuffix"
              rows="2"
              class="form-control resize-y py-2"
              placeholder="留空时不追加内容"
            />
          </label>
          <label class="form-field"
            >其他请求参数（JSON）
            <span class="field-help"
              >保留服务商的其他参数，无需重复填写上方参数。请勿填写密钥、请求头或消息内容。</span
            >
            <textarea
              v-model="sampling.advanced"
              rows="5"
              class="form-control resize-y py-2 font-mono text-sm"
              spellcheck="false"
              placeholder="{}"
            />
          </label>
          <p class="field-help">
            其他运行设置（只读） · 回答流式输出{{
              snapshot.document.answerStreaming ? "已开启" : "已关闭"
            }}
            · 主题查询{{ snapshot.document.topicQueryEnabled ? "已开启" : "已关闭" }} · 上下文压缩{{
              snapshot.document.compaction.enabled
                ? `已开启（预留 ${snapshot.document.compaction.reserveTokens}，保留最近 ${snapshot.document.compaction.keepRecentTokens}）`
                : "已关闭"
            }}
          </p>
        </fieldset>
      </BaseDisclosure>

      <footer
        class="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 rounded-b-lg border-t bg-card px-5 py-3"
      >
        <div class="min-w-0 flex-1 basis-64 text-sm [overflow-wrap:anywhere]" aria-live="polite">
          <p v-if="error" role="alert" class="flex items-center gap-2 text-destructive">
            <AlertTriangle class="size-4 shrink-0" />{{ error }}
          </p>
          <p v-else-if="message" class="flex items-center gap-2">
            <CheckCircle2 class="size-4 shrink-0" />{{ message }}
          </p>
          <span v-else-if="busy" class="text-muted-foreground">{{
            operation === "load"
              ? "正在刷新模型配置…"
              : operation === "save"
                ? "正在保存配置…"
                : "正在测试草稿，不会保存修改…"
          }}</span>
          <span v-else class="text-muted-foreground">{{
            dirty ? "有未保存的修改。测试连接不会保存草稿。" : "测试连接会向模型发送一次简短请求。"
          }}</span>
        </div>
        <div class="flex flex-wrap gap-2">
          <BaseButton variant="outline" :disabled="disabled || !snapshot.storage" @click="test">
            <LoaderCircle v-if="operation === 'test'" class="animate-spin" /><PlugZap
              v-else
            />测试连接
          </BaseButton>
          <BaseButton type="submit" :disabled="disabled || !dirty">
            <LoaderCircle v-if="operation === 'save'" class="animate-spin" /><Save
              v-else
            />保存问数模型配置
          </BaseButton>
        </div>
      </footer>
    </form>
    <ConfirmDialog
      v-model:open="confirmRefresh"
      title="放弃未保存的修改？"
      confirm-label="放弃修改并刷新"
      :busy="busy"
      @confirm="load"
    >
      刷新将重新读取问数模型配置，未保存的参数和新输入的密钥会被清除。
    </ConfirmDialog>
  </section>
</template>

<style scoped>
.agent-model :is(fieldset, .form-field, .grid) {
  min-width: 0;
  align-items: start;
  align-content: start;
}
.agent-model .form-field {
  grid-template-columns: minmax(0, 1fr);
}
</style>
