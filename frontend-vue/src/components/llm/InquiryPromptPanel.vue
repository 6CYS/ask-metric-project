<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue"
import { getInquiryPrompt, publishInquiryPrompt } from "@/lib/api"
import type { InquiryPromptHistory, InquiryPromptVersion } from "@/types/api"

const props = defineProps<{ canWrite: boolean; adminToken: string; refreshKey: number }>()
const snapshot = ref<InquiryPromptHistory>()
const draft = ref({ behavior: "", style: "" })
const comparison = ref<string | null>(null)
const busy = ref(false)
const message = ref("")
const error = ref("")
const pending = ref<"publish" | "rollback" | "refresh" | null>(null)
let controller: AbortController | undefined
const fields = [
  { key: "behavior", label: "通用行为", hint: "例如，存在多种可比口径时，简要解释采用的口径。" },
  { key: "style", label: "回答风格", hint: "例如，先给结论，再用短段落说明依据和局限。" },
] as const
const dirty = computed(() =>
  fields.some(({ key }) => draft.value[key] !== snapshot.value?.current.document[key]),
)
const invalid = computed(() =>
  fields.some(({ key }) => /[{}]/u.test(draft.value[key].split("{calendar_date}").join(""))),
)
const previous = computed(() =>
  snapshot.value?.history.find((item) => item.version_id === comparison.value),
)
const versionLabel = (item: InquiryPromptVersion) => {
  if (!item.version_number) return "内置规范"
  const action =
    item.action === "rollback" ? "回滚" : item.action === "import" ? "初始版本" : "发布"
  const date = item.created_ms
    ? new Date(item.created_ms).toLocaleString("zh-CN", { hour12: false })
    : ""
  return `v${item.version_number} · ${action} · ${date}`
}
const versions = computed(() =>
  (snapshot.value?.history ?? []).map((item) => ({
    value: item.version_id,
    label: versionLabel(item),
  })),
)

function apply(saved: InquiryPromptHistory) {
  snapshot.value = saved
  draft.value = { ...saved.current.document }
  comparison.value = null
}

async function load() {
  if (busy.value) return
  busy.value = true
  error.value = ""
  message.value = ""
  controller = new AbortController()
  try {
    apply(await getInquiryPrompt(controller.signal))
  } catch (reason) {
    if (!controller.signal.aborted)
      error.value = reason instanceof Error ? reason.message : "问数提示词加载失败。"
  } finally {
    busy.value = false
  }
}
async function refresh() {
  if (busy.value) return
  if (snapshot.value && dirty.value) pending.value = "refresh"
  else await load()
}
async function confirm() {
  const action = pending.value
  pending.value = null
  if (action === "refresh") return load()
  if (!action || busy.value || !props.canWrite || !snapshot.value) return
  if (action === "publish" && (invalid.value || !dirty.value)) return
  if (action === "rollback" && (!previous.value || dirty.value)) return
  busy.value = true
  error.value = ""
  message.value = ""
  try {
    const change =
      action === "rollback" && previous.value
        ? { rollback_version_id: previous.value.version_id }
        : { document: { ...draft.value } }
    apply(await publishInquiryPrompt(snapshot.value.revision, change, props.adminToken))
    message.value = "已生成新版本，下一轮问数开始使用。执行中及断线续接的问数仍使用原版本。"
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : "操作未完成，请核对当前版本。"
  } finally {
    busy.value = false
  }
}
watch(() => props.refreshKey, refresh)
onMounted(load)
onBeforeUnmount(() => controller?.abort())
</script>

<template>
  <section aria-label="问数通用提示词" class="space-y-4 rounded-lg border p-5">
    <header class="flex items-center justify-between gap-4">
      <div>
        <h2 class="flex flex-wrap items-center gap-2 font-semibold">
          通用行为与回答风格
          <BaseBadge v-if="snapshot" variant="outline">{{
            versionLabel(snapshot.current)
          }}</BaseBadge>
        </h2>
        <p class="mt-2 text-sm leading-6 text-muted-foreground">
          留空沿用内置规范。权限、工具协议、事实核验和计算规则由系统控制。请勿填写密钥或业务数据。
        </p>
      </div>
      <BaseButton variant="outline" :disabled="busy" @click="refresh">刷新</BaseButton>
    </header>
    <BaseAlert v-if="error" variant="destructive" title="操作未完成">{{ error }}</BaseAlert>
    <BaseAlert v-if="message" title="发布成功">{{ message }}</BaseAlert>
    <p v-if="busy && !snapshot" class="text-sm text-muted-foreground">正在读取版本…</p>
    <template v-if="snapshot">
      <div class="flex flex-wrap items-center justify-between gap-3 text-sm">
        <span
          >可用变量
          <code>{calendar_date}</code> 为上海时区的当前日历日期，数据日期以实际查询为准。</span
        >
        <BaseSelect
          v-if="versions.length"
          v-model="comparison"
          :options="versions"
          aria-label="对比历史版本"
          :disabled="busy"
          placeholder="对比历史版本"
          class="w-80"
        />
      </div>
      <div
        v-for="field in fields"
        :key="field.key"
        class="grid gap-4"
        :class="previous || dirty ? 'lg:grid-cols-2' : ''"
      >
        <label class="form-field">
          <span>{{ field.label }} · {{ draft[field.key].length }} / 1200</span>
          <textarea
            v-model="draft[field.key]"
            :readonly="busy || !canWrite"
            :maxlength="1200"
            :placeholder="field.hint"
            class="form-control min-h-32 resize-y py-2 text-sm leading-6"
          />
        </label>
        <div v-if="previous || dirty" class="form-field">
          <span>{{ previous ? versionLabel(previous) : "当前生效版本" }} · {{ field.label }}</span>
          <p
            class="min-h-32 whitespace-pre-wrap break-words rounded-lg border bg-muted/40 p-3 text-sm font-normal leading-6"
          >
            {{ (previous ?? snapshot.current).document[field.key] || "沿用内置规范" }}
          </p>
          <template v-if="previous && draft[field.key] !== snapshot.current.document[field.key]">
            <span>当前生效版本 · {{ field.label }}</span>
            <p class="whitespace-pre-wrap break-words rounded-lg border p-3 text-sm font-normal leading-6">
              {{ snapshot.current.document[field.key] || "沿用内置规范" }}
            </p>
          </template>
        </div>
      </div>
      <p v-if="invalid" role="alert" class="text-sm text-destructive">
        请检查大括号，仅支持 {calendar_date} 变量。
      </p>
      <footer class="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <p class="text-xs text-muted-foreground">
          {{ dirty ? "有未发布的修改" : "发布及回滚只影响新的问数轮次" }}
        </p>
        <div class="flex flex-wrap gap-2">
          <BaseButton v-if="previous" variant="ghost" :disabled="busy" @click="comparison = null"
            >结束对比</BaseButton
          >
          <BaseButton v-if="dirty" variant="outline" :disabled="busy" @click="apply(snapshot)"
            >取消修改</BaseButton
          >
          <BaseButton
            v-if="previous"
            variant="outline"
            :disabled="busy || dirty || !canWrite"
            @click="pending = 'rollback'"
            >回滚到 v{{ previous.version_number }}</BaseButton
          >
          <BaseButton
            :disabled="busy || !dirty || invalid || !canWrite"
            @click="pending = 'publish'"
            >校验并发布</BaseButton
          >
        </div>
      </footer>
    </template>
    <ConfirmDialog
      :open="pending !== null"
      variant="default"
      :title="
        pending === 'refresh'
          ? '放弃草稿并刷新？'
          : pending === 'rollback'
            ? '确认回滚提示词？'
            : '发布问数提示词？'
      "
      confirm-label="确认"
      :busy="busy"
      @update:open="
        (open) => {
          if (!open) pending = null
        }
      "
      @confirm="confirm"
    >
      {{
        pending === "refresh"
          ? "未发布的修改会丢失。"
          : "此操作将生成新版本，对所有账号的新问数轮次生效。"
      }}
    </ConfirmDialog>
  </section>
</template>
