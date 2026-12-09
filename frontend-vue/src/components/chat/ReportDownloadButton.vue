<script setup lang="ts">
import { Download, LoaderCircle } from "@lucide/vue"
import { ref } from "vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { downloadBlob } from "@/lib/api"
import { readAnswerPdfParts } from "@/lib/answerPdfContent"

const props = defineProps<{ title?: string; scope?: string }>()
const busy = ref(false)
const error = ref("")

async function download(event: MouseEvent) {
  const button = event.currentTarget
  if (busy.value || !(button instanceof HTMLElement)) return
  busy.value = true
  error.value = ""
  try {
    const root = button.closest<HTMLElement>("[data-chat-answer]") ?? button.closest<HTMLElement>("[data-answer-content]")
    if (!root) throw new Error("找不到本条回答。")
    const parts = readAnswerPdfParts(root)
    const { createAnswerPdf } = await import("@/lib/businessReportPdf")
    const file = await createAnswerPdf(parts, props.title?.trim() || "问数回答", props.scope)
    downloadBlob(file, file.name)
  } catch {
    error.value = "导出 PDF 失败，请重试。"
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <BaseTooltip content="将当前回答导出为 PDF">
    <BaseButton variant="ghost" size="sm" :disabled="busy" :aria-busy="busy" @click="download">
      <LoaderCircle v-if="busy" class="animate-spin" /><Download v-else />
      {{ busy ? "正在导出…" : "导出查询结果" }}
    </BaseButton>
  </BaseTooltip>
  <span v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</span>
</template>
