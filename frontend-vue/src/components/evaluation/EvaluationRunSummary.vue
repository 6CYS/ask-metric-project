<script setup lang="ts">
import { computed } from "vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import type { evaluationSummary, groupSummary } from "@/lib/evaluation"
import { rateText } from "@/lib/evaluationScoring"

const props = defineProps<{
  summary: ReturnType<typeof evaluationSummary>
  groups: ReturnType<typeof groupSummary>
}>()
const distribution = computed(() => [
  { label: "满分", count: props.summary.passed, color: "bg-emerald-500" },
  { label: "半分", count: props.summary.partial, color: "bg-amber-500" },
  { label: "零分", count: props.summary.failed, color: "bg-destructive" },
])
</script>

<template>
  <section aria-label="批次成绩" class="border-t px-5 pt-4 tabular-nums">
    <div class="evaluation-stat-grid score-grid">
      <div>
        <span>得分率</span>
        <strong class="text-primary">{{ rateText(summary.scoreRate) }}</strong>
        <span>已评分 {{ summary.scored }} / {{ summary.total }} 轮</span>
      </div>
      <div>
        <span>满分率</span>
        <strong>{{ rateText(summary.fullRate) }}</strong>
        <span>满分 {{ summary.passed }} 轮</span>
      </div>
      <div>
        <span>整组满分</span>
        <strong>{{ groups.passed }} / {{ groups.total }}</strong>
        <span>{{
          groups.multi ? `多轮组 ${groups.multiPassed} / ${groups.multi}` : "无多轮组"
        }}</span>
      </div>
      <div>
        <span>执行完成</span>
        <strong>{{ summary.completed }} / {{ summary.total }}</strong>
        <span>执行异常 {{ summary.executionFailed }} 轮</span>
      </div>
      <div>
        <span>平均耗时</span>
        <strong>{{
          summary.averageSeconds === null ? "—" : summary.averageSeconds.toFixed(1) + " 秒"
        }}</strong>
        <span>完成且有耗时 {{ summary.timed }} 轮</span>
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
      <div
        v-if="summary.scored"
        class="flex h-2 min-w-32 flex-1 overflow-hidden rounded-full"
        aria-hidden="true"
      >
        <span
          v-for="segment in distribution"
          :key="segment.label"
          :class="segment.color"
          :style="{ flexGrow: segment.count }"
        />
      </div>
      <span
        v-for="segment in distribution"
        :key="segment.label"
        class="inline-flex items-center gap-1.5"
      >
        <span aria-hidden="true" class="size-2 rounded-full" :class="segment.color" />
        {{ segment.label }} {{ segment.count }}
      </span>
      <span>已完成未评分 {{ summary.pendingReview }}</span>
    </div>
    <p class="evaluation-note">
      得分率和满分率只统计已评分轮次。每轮满分 1 分，半分计 0.5
      分。人工复核优先，人工标为待复核时不计分。
    </p>
    <BaseDisclosure
      class="mt-3 text-xs"
      trigger-class="font-medium text-primary"
      content-class="mt-2 overflow-x-auto"
    >
      <template #trigger>按题型查看成绩（{{ summary.byCategory.length }} 类）</template>
      <table class="evaluation-table min-w-[700px]">
        <thead>
          <tr>
            <th>题型</th>
            <th>已评 / 总轮数</th>
            <th>得分率</th>
            <th>满分率</th>
            <th>满 / 半 / 零分</th>
            <th>未评分</th>
            <th>执行异常</th>
            <th>平均耗时</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in summary.byCategory" :key="item.category">
            <td class="max-w-48 [overflow-wrap:anywhere]">{{ item.category }}</td>
            <td>{{ item.scored }} / {{ item.total }}</td>
            <td>{{ rateText(item.scoreRate) }}</td>
            <td>{{ rateText(item.fullRate) }}</td>
            <td>{{ item.passed }} / {{ item.partial }} / {{ item.failed }}</td>
            <td>{{ item.pendingReview }}</td>
            <td>{{ item.executionFailed }}</td>
            <td>
              {{ item.averageSeconds === null ? "—" : item.averageSeconds.toFixed(1) + " 秒" }}
            </td>
          </tr>
        </tbody>
      </table>
    </BaseDisclosure>
  </section>
</template>

<style scoped>
.score-grid {
  grid-template-columns: repeat(auto-fit, minmax(116px, 1fr));
  padding: 0 0 16px;
}
</style>
