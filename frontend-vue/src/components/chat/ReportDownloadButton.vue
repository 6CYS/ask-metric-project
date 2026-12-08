<script setup lang="ts">
import { Download, LoaderCircle } from "@lucide/vue"
import { ref } from "vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import { downloadBlob } from "@/lib/api"
import type { AnalysisReportView } from "@/types/api"

const props = defineProps<{ report: AnalysisReportView }>()
const busy = ref(false)
const error = ref("")

async function download() {
  if (busy.value) return
  busy.value = true
  error.value = ""
  try {
    const report = props.report
    const { createBusinessReportPdf } = await import("@/lib/businessReportPdf")
    const file = await createBusinessReportPdf(report)
    downloadBlob(file, file.name)
  } catch {
    error.value = "PDF 生成失败，请重新下载。"
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <BaseButton variant="ghost" size="sm" :disabled="busy" :aria-busy="busy" @click="download">
    <LoaderCircle v-if="busy" class="animate-spin" /><Download v-else />
    {{ busy ? "正在生成 PDF…" : "下载 PDF" }}
  </BaseButton>
  <span v-if="error" role="alert" class="text-xs text-destructive">{{ error }}</span>
</template>
