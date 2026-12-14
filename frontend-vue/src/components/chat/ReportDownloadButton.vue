<script setup lang="ts">
import AnswerAction from "./AnswerAction.vue"
import { Download, LoaderCircle } from "@lucide/vue"
import { ref } from "vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { downloadBlob } from "@/lib/api"
import { readAnswerPdfParts } from "@/lib/answerPdfContent"

const props = defineProps<{ title?: string; scope?: string; sourceId?: string | null; verifyExport?: () => Promise<boolean> }>()
const busy = ref(false)
const error = ref("")

async function download(event: MouseEvent) {
  const button = event.currentTarget
  if (busy.value || !(button instanceof HTMLElement)) return
  busy.value = true
  error.value = ""
  try {
    if (!await props.verifyExport?.() || !button.isConnected) {
      error.value = "无法确认原回答的访问权限，请刷新会话后重试。"
      return
    }
    const root = props.sourceId === undefined
      ? button.closest<HTMLElement>("[data-chat-answer]") ?? button.closest<HTMLElement>("[data-answer-content]")
      : props.sourceId && button.ownerDocument.getElementById(props.sourceId)
    if (!root) throw new Error("找不到本条回答。")
    const parts = readAnswerPdfParts(root)
    const { createAnswerPdf } = await import("@/lib/businessReportPdf")
    const file = await createAnswerPdf(parts, props.title?.trim() || "问数回答", props.scope)
    if (button.isConnected) downloadBlob(file, file.name)
  } catch {
    error.value = "导出 PDF 失败，请重试。"
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <span v-if="sourceId === null" class="text-xs text-muted-foreground">原回答当前无法导出。</span>
  <BaseTooltip v-else :content="sourceId ? '将原回答导出为 PDF' : '将当前回答导出为 PDF'">
    <AnswerAction :disabled="busy" :aria-busy="busy" :aria-controls="sourceId || undefined" @click="download">
      <LoaderCircle v-if="busy" aria-hidden="true" class="animate-spin" /><Download v-else aria-hidden="true" />
      {{ busy ? "正在导出…" : sourceId ? "下载 PDF" : "导出查询结果" }}
    </AnswerAction>
  </BaseTooltip>
  <span v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</span>
</template>
