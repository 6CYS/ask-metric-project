<script setup lang="ts">
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import type { ToolCallSummary } from "@/lib/toolCallSummary"

defineProps<{ summary?: ToolCallSummary }>()
</script>

<template>
  <ul v-if="summary?.conditions?.length" class="mt-1 flex list-none flex-wrap gap-1.5" aria-label="查询条件">
    <li v-for="condition in summary.conditions" :key="condition.label" class="min-w-0 max-w-full">
      <BaseDisclosure
        v-if="condition.organizations"
        data-step-disclosure
        trigger-class="min-h-6 rounded-md bg-muted/60 px-1.5 tabular-nums hover:bg-muted hover:text-foreground"
      >
        <template #trigger="{ open }">
          {{ condition.label }} {{ condition.value }} · {{ open ? "收起名单" : "查看名单" }}
        </template>
        <ul
          class="mt-1 grid max-h-36 list-none gap-x-4 overflow-y-auto overscroll-contain rounded-md bg-muted/50 px-2 py-1 leading-5 text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 lg:grid-cols-2"
          tabindex="0" aria-label="机构名单"
        >
          <li v-for="(name, i) in condition.organizations" :key="i" class="[overflow-wrap:anywhere]">{{ name }}</li>
        </ul>
      </BaseDisclosure>
      <BaseTooltip v-else :content="`${condition.label}：${condition.value}`">
        <span tabindex="0" class="inline-flex min-w-0 max-w-full items-start gap-1 rounded-md bg-muted/60 px-1.5 py-0.5">
          <span class="shrink-0 text-muted-foreground/70">{{ condition.label }}</span>
          <span class="min-w-0 whitespace-pre-line break-words text-foreground/80">{{ condition.value }}</span>
        </span>
      </BaseTooltip>
    </li>
  </ul>
  <BaseDisclosure
    v-if="summary?.scopeNotes?.length"
    data-step-disclosure
    class="mt-1"
    trigger-class="min-h-6 rounded-md bg-muted/60 px-1.5 tabular-nums hover:bg-muted hover:text-foreground"
  >
    <template #trigger>数据范围与说明（{{ summary.scopeNotes.length }}项）</template>
    <ul
      class="mt-1 w-fit max-w-full list-none rounded-md bg-muted/50 px-2 leading-5 text-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      :class="{ 'max-h-[7.5rem] overflow-y-auto overscroll-contain': summary.scopeNotes.length > 5 }"
      :tabindex="summary.scopeNotes.length > 5 ? 0 : undefined"
      aria-label="数据范围与说明"
    >
      <li v-for="note in summary.scopeNotes" :key="note" class="whitespace-pre-line py-0.5 [overflow-wrap:anywhere]">
        {{ note }}
      </li>
    </ul>
  </BaseDisclosure>
</template>
