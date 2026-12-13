<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, type ComponentPublicInstance } from "vue"
import { Download, Upload } from "@lucide/vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import ListPagination from "@/components/ListPagination.vue"
import { downloadBlob } from "@/lib/api"
import { exportRelations, previewRelations, type PreviewRow } from "@/lib/metricRelationTransfer"
import { relationLabels } from "@/lib/metricRelationships"
import type { MetricItem } from "@/types/api"
import type { MetricRelation } from "@/types/metricRelationships"

const props = defineProps<{
  items: MetricRelation[]
  revision: string
  metrics: MetricItem[]
  disabled: boolean
}>()
const emit = defineEmits<{ busy: [value: boolean]; review: [row: PreviewRow] }>()
const importButton = ref<ComponentPublicInstance | null>(null)
const input = ref<HTMLInputElement | null>(null)
const open = ref(false)
const reading = ref(false)
const rows = shallowRef<PreviewRow[]>([])
const error = ref("")
const page = ref(1)
const size = 8
const offset = computed(() => (page.value - 1) * size)
const changes = computed(
  () => rows.value.filter((row) => row.action === "新增" || row.action === "编辑").length,
)
const errors = computed(() => rows.value.filter((row) => row.error).length)
let active = true
onBeforeUnmount(() => {
  active = false
})

function download() {
  const data = exportRelations(props.items, props.revision)
  downloadBlob(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    "指标关系.json",
  )
}

async function preview() {
  const file = input.value?.files?.[0]
  if (!input.value || !file || props.disabled) return
  input.value.value = ""
  rows.value = []
  error.value = ""
  page.value = 1
  open.value = true
  reading.value = true
  emit("busy", true)
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error("文件超过 8 MB，请拆分后再预览。")
    const text = await file.text()
    if (active) rows.value = previewRelations(text, props.items, props.metrics, props.revision)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "文件读取失败。"
  } finally {
    reading.value = false
  }
}
function close() {
  open.value = false
  emit("busy", false)
}
function restoreFocus(event: Event) {
  event.preventDefault()
  // 载入编辑器时父组件仍禁用导入按钮，焦点应留在新弹窗。
  const trigger: unknown = importButton.value?.$el
  if (trigger instanceof HTMLButtonElement && trigger.isConnected && !trigger.disabled) {
    trigger.focus({ preventScroll: true })
  }
}
function review(row: PreviewRow) {
  close()
  emit("review", row)
}
</script>
<template>
  <BaseButton variant="outline" size="sm" :disabled="disabled" @click="download"
    ><Download />导出全部可维护关系</BaseButton
  >
  <BaseButton
    ref="importButton"
    variant="outline"
    size="sm"
    :disabled="disabled"
    @click="input?.click()"
    ><Upload />导入预览</BaseButton
  >
  <input
    ref="input"
    type="file"
    hidden
    accept=".json,application/json"
    aria-label="选择指标关系 JSON"
    @change="preview"
  />
  <BaseModal
    :open="open"
    :busy="reading"
    size="lg"
    title="指标关系导入预览"
    description="使用导出的 JSON。新增请移除 id，状态填 draft。预览不会写入或删除关系。每次可载入一条，核对并保存时再校验版本和血缘规则。"
    @update:open="close"
    @close-auto-focus="restoreFocus"
  >
    <BaseAlert v-if="error" title="无法预览" variant="destructive">{{ error }}</BaseAlert>
    <p v-else-if="reading" role="status">正在读取文件…</p>
    <template v-else>
      <p class="text-sm" role="status">
        共 {{ rows.length }} 条，可载入 {{ changes }} 条，无法载入 {{ errors }} 条，无变化
        {{ rows.length - changes - errors }} 条。
      </p>
      <ul class="divide-y text-sm">
        <li
          v-for="(row, index) in rows.slice(offset, offset + size)"
          :key="offset + index"
          class="flex items-start justify-between gap-3 py-3"
        >
          <div class="min-w-0 break-all">
            <strong>第 {{ offset + index + 1 }} 条 · {{ row.action }}</strong>
            <p v-if="row.error" class="text-destructive">{{ row.error }}</p>
            <template v-else-if="row.fields">
              <p v-if="row.current && row.action === '编辑'" class="text-muted-foreground">
                原关系 {{ relationLabels[row.current.kind] }} · {{ row.current.parent }} →
                {{ row.current.children.join(row.current.kind === "ratio" ? " ÷ " : "、") }} ·
                {{ row.current.source }}
              </p>
              <p>
                文件内容 {{ relationLabels[row.fields.kind] }} · {{ row.fields.parent }} →
                {{ row.fields.children.join(row.fields.kind === "ratio" ? " ÷ " : "、") }} ·
                {{ row.fields.source }}
              </p>
            </template>
          </div>
          <BaseButton
            v-if="row.action === '编辑' || row.action === '新增'"
            variant="outline"
            size="sm"
            @click="review(row)"
            >载入编辑器</BaseButton
          >
        </li>
      </ul>
      <ListPagination
        v-if="rows.length > size"
        :page="page"
        :page-size="size"
        :total-items="rows.length"
        :total-pages="Math.ceil(rows.length / size)"
        @change="page = $event"
      />
    </template>
    <template #footer
      ><BaseButton variant="outline" :disabled="reading" @click="close"
        >关闭预览</BaseButton
      ></template
    >
  </BaseModal>
</template>
