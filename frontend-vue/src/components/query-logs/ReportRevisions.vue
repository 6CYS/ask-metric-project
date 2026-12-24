<script setup lang="ts">
import type { LogTrace } from "@/types/queryLogs"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"

defineProps<{ notes?: LogTrace["revision_notes"]; quality?: LogTrace["answer_quality"] }>()
</script>

<template>
  <div v-if="quality" class="my-2 space-y-1 break-words text-xs leading-5">
    <p v-if="quality.origin">生成方式 · {{ quality.origin }}</p>
    <p v-if="quality.review.length" class="text-muted-foreground">
      建议复核 · {{ quality.review.join("、") }}
    </p>
  </div>
  <BaseDisclosure v-if="notes?.length" class="my-3 rounded-lg border p-3 text-xs leading-5">
    <template #trigger>模型业务草稿与后端改写 · {{ notes.length }} 处</template>
    <p class="text-muted-foreground">仅显示已记录的脱敏片段。省略号表示已遮蔽内容。</p>
    <dl
      v-for="(note, index) in notes"
      :key="index"
      class="mt-2 space-y-1 break-words border-t pt-2"
    >
      <dt class="font-medium">模型草稿</dt>
      <dd class="whitespace-pre-wrap">{{ note.before }}</dd>
      <dt class="font-medium">终稿片段</dt>
      <dd class="whitespace-pre-wrap">{{ note.after }}</dd>
      <dt class="font-medium">改写原因</dt>
      <dd>{{ note.reason }}</dd>
    </dl>
  </BaseDisclosure>
  <p v-else class="my-2 text-xs text-muted-foreground">改写记录不可用，未采集或当前无权查看。</p>
</template>
