<script setup lang="ts">
import { Download, Upload } from "@lucide/vue"
import { computed, onDeactivated, ref, shallowRef } from "vue"

import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { ApiError, exportKnowledgeWorkbook, importKnowledgeWorkbook } from "@/lib/api"
import type { KnowledgeWorkbookKind, KnowledgeWorkbookPreview } from "@/types/api"

const props = defineProps<{ kind: KnowledgeWorkbookKind; disabled?: boolean }>()
const emit = defineEmits<{
  imported: [result: KnowledgeWorkbookPreview]
  exportFinished: [error?: string]
}>()
const sectionName = computed(() => (props.kind === "plan" ? "查询方案" : "业务知识"))
const actionNames = { create: "新增", update: "更新", unchanged: "无变化", error: "需修正" }
const open = ref(false)
const busy = ref(false)
const exporting = ref(false)
const file = shallowRef<File>()
const input = ref<HTMLInputElement>()
const opener = ref<HTMLElement>()
const preview = shallowRef<KnowledgeWorkbookPreview | null>(null)
const error = ref("")
const previewRows = computed(
  () => preview.value?.rows.filter((row) => row.action !== "unchanged" || row.message) ?? [],
)
const hasRetainedRows = computed(() => previewRows.value.some((row) => row.action === "unchanged"))
const canApply = computed(() => {
  const counts = preview.value?.counts
  return !!counts && counts.error === 0 && counts.create + counts.update > 0 && !busy.value
})

function showImport(event: MouseEvent) {
  opener.value = event.currentTarget as HTMLElement
  file.value = undefined
  preview.value = null
  error.value = ""
  open.value = true
}

function returnFocus(event: Event) {
  if (opener.value?.isConnected) {
    event.preventDefault()
    opener.value.focus()
  }
}

async function download() {
  if (exporting.value) return
  exporting.value = true
  try {
    await exportKnowledgeWorkbook(props.kind)
    emit("exportFinished")
  } catch (cause) {
    emit("exportFinished", cause instanceof Error ? cause.message : "导出失败，请重试。")
  } finally {
    exporting.value = false
  }
}

async function selectFile(selected: File) {
  if (busy.value) return
  if (selected.size > 4 * 1024 * 1024) {
    preview.value = null
    file.value = undefined
    error.value = `「${selected.name}」超过 4 MiB，请选择较小的 .xlsx 文件。`
    return
  }
  file.value = selected
  await previewFile()
}

async function onFileChange(event: Event) {
  const target = event.target as HTMLInputElement
  const selected = target.files?.[0]
  target.value = ""
  if (selected) await selectFile(selected)
}

async function previewFile() {
  if (!file.value || busy.value) return
  busy.value = true
  preview.value = null
  error.value = ""
  try {
    preview.value = await importKnowledgeWorkbook(props.kind, file.value)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "读取文件失败，请重试。"
  } finally {
    busy.value = false
  }
}

async function applyFile() {
  if (!file.value || !preview.value || !canApply.value) return
  busy.value = true
  error.value = ""
  try {
    const result = await importKnowledgeWorkbook(props.kind, file.value, preview.value.revision)
    if (result.counts.error) {
      preview.value = result
      return
    }
    preview.value = null
    open.value = false
    emit("imported", result)
  } catch (cause) {
    preview.value = null
    error.value =
      cause instanceof ApiError && cause.status === 409
        ? "当前版本已变更，请重新预览文件，核对变化后再导入。"
        : cause instanceof Error
          ? cause.message
          : "导入失败，请重新预览。"
  } finally {
    busy.value = false
  }
}

onDeactivated(() => {
  open.value = false
})
</script>

<template>
  <BaseTooltip :content="`导出全部${sectionName}，包含已停用条目`">
    <BaseButton variant="outline" :disabled="disabled || exporting" @click="download">
      <Download />{{ exporting ? "正在导出…" : "导出 Excel" }}
    </BaseButton>
  </BaseTooltip>
  <BaseButton variant="outline" :disabled="disabled || busy" @click="showImport">
    <Upload />导入 Excel
  </BaseButton>
  <BaseModal
    v-model:open="open"
    :title="`导入${sectionName}`"
    size="lg"
    :busy="busy"
    description="使用当前分类导出的 Excel。新增条目可留空编号，更新条目或导入内网时请保留原编号。"
    @close-auto-focus="returnFocus"
  >
    <div class="space-y-4">
      <div class="flex items-center gap-3">
        <input ref="input" type="file" accept=".xlsx" class="hidden" @change="onFileChange" />
        <BaseButton variant="outline" :disabled="busy" @click="input?.click()">{{
          file ? "更换文件" : "选择 Excel 文件"
        }}</BaseButton>
        <span class="min-w-0 break-all text-sm text-muted-foreground">{{
          file?.name || ".xlsx，最大 4 MiB"
        }}</span>
      </div>
      <BaseAlert v-if="error" variant="destructive" title="导入未完成">{{ error }}</BaseAlert>
      <section v-if="preview" class="space-y-2">
        <h3 class="text-sm font-semibold">导入预览</h3>
        <p role="status" class="text-sm">
          新增 {{ preview.counts.create }} 条，更新 {{ preview.counts.update }} 条，无变化
          {{ preview.counts.unchanged }} 条，需修正 {{ preview.counts.error }} 条。
        </p>
        <p v-if="preview.counts.error" class="text-sm text-destructive">
          请修正下列错误，再选择修改后的文件。
        </p>
        <p v-if="hasRetainedRows" class="text-sm text-muted-foreground">
          如需用 Excel 内容替换已保留的目标条目，请在该行的「冲突处理」列填写「覆盖目标」，再重新选择文件。
        </p>
        <div v-if="previewRows.length" class="max-h-72 overflow-auto rounded-md border">
          <table class="w-full text-left text-sm">
            <caption class="sr-only">
              有变更、提示或错误的 Excel 行
            </caption>
            <thead class="sticky top-0 bg-muted">
              <tr>
                <th class="w-16 p-2">行号</th>
                <th class="p-2">条目</th>
                <th class="w-20 p-2">操作</th>
                <th class="p-2">变更或原因</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in previewRows" :key="row.row" class="border-t align-top">
                <td class="p-2">{{ row.row }}</td>
                <td class="break-words p-2">
                  {{ row.title || "—" }}
                  <p v-if="row.id" class="break-all text-xs text-muted-foreground">{{ row.id }}</p>
                </td>
                <td class="p-2" :class="row.action === 'error' && 'text-destructive'">
                  {{ actionNames[row.action] }}
                </td>
                <td class="break-words p-2">{{ row.message || row.changes?.join("、") || "—" }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
      <p v-else-if="busy" role="status" class="text-sm text-muted-foreground">正在读取文件…</p>
    </div>
    <template #footer>
      <BaseButton variant="outline" :disabled="busy" @click="open = false">关闭</BaseButton>
      <BaseButton v-if="error && file && !preview" :disabled="busy" @click="previewFile"
        >重新预览</BaseButton
      >
      <BaseButton v-else :disabled="!canApply" @click="applyFile">{{
        busy && preview ? "正在导入…" : "确认导入"
      }}</BaseButton>
    </template>
  </BaseModal>
</template>
