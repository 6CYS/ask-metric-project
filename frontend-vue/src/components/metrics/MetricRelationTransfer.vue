<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, type ComponentPublicInstance } from "vue"
import { Download, Upload } from "@lucide/vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import ListPagination from "@/components/ListPagination.vue"
import { withAdminSignal } from "@/lib/adminRequestSignal"
import { downloadBlob, exportRelationshipWorkbook, previewRelationshipWorkbook } from "@/lib/api"
import {
  exportRelations,
  previewRelations,
  previewWorkbookRows,
  type PreviewRow,
} from "@/lib/metricRelationTransfer"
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
const exporting = ref(false)
const workbook = ref(false)
const exportError = ref("")
const lifetime = new AbortController()
const rows = shallowRef<PreviewRow[]>([])
const error = ref("")
const page = ref(1)
const size = 8
const offset = computed(() => (page.value - 1) * size)
const changes = computed(
  () => rows.value.filter((row) => row.action === "新增" || row.action === "编辑").length,
)
const errors = computed(() => rows.value.filter((row) => row.error).length)
const skipped = computed(() => rows.value.filter((row) => row.action === "跳过").length)
onBeforeUnmount(() => lifetime.abort())

async function exportExcel() {
  if (props.disabled || exporting.value) return
  exporting.value = true
  exportError.value = ""
  emit("busy", true)
  try {
    await withAdminSignal(lifetime.signal, exportRelationshipWorkbook)
  } catch (cause) {
    if (!lifetime.signal.aborted)
      exportError.value = cause instanceof Error ? cause.message : "工作簿导出失败。"
  } finally {
    exporting.value = false
    if (!lifetime.signal.aborted) emit("busy", false)
  }
}

function download() {
  const data = exportRelations(props.items, props.revision)
  downloadBlob(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    "指标关系.json",
  )
}

async function preview() {
  const file = input.value?.files?.[0]
  if (!input.value || !file || props.disabled || reading.value) return
  input.value.value = ""
  workbook.value = file.name.toLowerCase().endsWith(".xlsx")
  rows.value = []
  error.value = ""
  page.value = 1
  open.value = true
  reading.value = true
  emit("busy", true)
  try {
    if (workbook.value) {
      if (file.size > 4 * 1024 * 1024) throw new Error("工作簿超过 4 MiB，请拆分后再预览。")
      const result = await withAdminSignal(lifetime.signal, (signal) =>
        previewRelationshipWorkbook(file, props.revision, signal),
      )
      if (!lifetime.signal.aborted)
        rows.value = previewWorkbookRows(result, props.items, props.metrics, props.revision)
    } else {
      if (file.size > 8 * 1024 * 1024) throw new Error("文件超过 8 MiB，请拆分后再预览。")
      const text = await file.text()
      if (!lifetime.signal.aborted)
        rows.value = previewRelations(text, props.items, props.metrics, props.revision)
    }
  } catch (cause) {
    if (!lifetime.signal.aborted)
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
    ><Download />导出关系 JSON</BaseButton
  >
  <BaseButton variant="outline" size="sm" :disabled="disabled || exporting" @click="exportExcel"
    ><Download />{{ exporting ? "正在导出…" : "导出关系 Excel" }}</BaseButton
  >
  <BaseButton
    ref="importButton"
    variant="outline"
    size="sm"
    :disabled="disabled"
    @click="input?.click()"
    ><Upload />导入预览</BaseButton
  >
  <p v-if="exportError" role="alert" class="basis-full text-sm text-destructive">
    {{ exportError }}
  </p>
  <input
    ref="input"
    type="file"
    hidden
    accept=".json,application/json,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    aria-label="选择指标关系 JSON 或 Excel 文件"
    @change="preview"
  />
  <BaseModal
    :open="open"
    :busy="reading"
    size="lg"
    title="指标关系导入预览"
    description="支持导出的 JSON、Excel 和业务表「指标下钻关系」。仅导出可维护关系。新增请清空关系编号，状态填 draft（问数未启用），Excel 新增行请复制同一导出表中的关系版本。下钻表只生成未启用的分类关系。预览不会写入或删除关系，每次可载入一条，保存时重新校验。"
    @update:open="close"
    @close-auto-focus="restoreFocus"
  >
    <BaseAlert v-if="error" title="无法预览" variant="destructive">{{ error }}</BaseAlert>
    <p v-else-if="reading" role="status">正在读取文件…</p>
    <template v-else>
      <p class="text-sm" role="status">
        共 {{ rows.length }} 条，可载入 {{ changes }} 条，无法载入 {{ errors }} 条，无变化
        {{ rows.length - changes - errors - skipped }} 条<span v-if="skipped"
          >，跳过 {{ skipped }} 条</span
        >。
      </p>
      <ul class="divide-y text-sm">
        <li
          v-for="row in rows.slice(offset, offset + size)"
          :key="row.number"
          class="flex items-start justify-between gap-3 py-3"
        >
          <div class="min-w-0 break-all">
            <strong>第 {{ row.number }} {{ workbook ? "行" : "条" }} · {{ row.action }}</strong>
            <p v-if="row.note" class="text-muted-foreground">{{ row.note }}</p>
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
