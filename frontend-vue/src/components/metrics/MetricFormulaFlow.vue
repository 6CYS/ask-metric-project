<script setup lang="ts">
import { computed } from "vue"
import { ChevronLeft, ChevronRight, Workflow } from "@lucide/vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import { relationStatusLabel } from "@/lib/metricRelationships"
import type { MetricItem } from "@/types/api"
import type { MetricRelation } from "@/types/metricRelationships"

const props = defineProps<{
  formula?: MetricRelation
  position: number
  total: number
  byCode: ReadonlyMap<string, MetricItem>
  name: (code: string) => string
}>()
defineEmits<{ move: [step: -1 | 1] }>()
const ratio = computed(() => props.formula?.kind === "ratio")
function unit(code: string) {
  return props.byCode.get(code)?.unit?.trim() || ""
}
// 目录未提供原值存储策略。只提示单位差异，不换算、不代替服务端审核。
const unitNote = computed(() => {
  const row = props.formula
  if (!row) return ""
  const units = row.children.map(unit)
  if (!unit(row.parent) || units.some((u) => !u)) return "部分单位未维护，请结合来源核对量纲。"
  if (new Set(units).size !== 1 || unit(row.parent) !== (ratio.value ? "%" : units[0]))
    return "目录单位与常规计算口径不一致，请核对来源和单位。"
  return ""
})
</script>

<template>
  <section
    aria-label="计算血缘"
    tabindex="-1"
    class="border-t bg-card px-5 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2"
  >
    <header class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="flex items-center gap-2 text-sm font-semibold">
          <Workflow class="size-4 text-teal-700" aria-hidden="true" />计算血缘
        </h3>
        <BaseBadge v-if="formula" variant="secondary">{{ relationStatusLabel(formula) }}</BaseBadge>
      </div>
      <BaseButton
        v-if="total === 1 && !formula"
        size="sm"
        variant="outline"
        @click="$emit('move', 1)"
        >定位公式</BaseButton
      >
      <div v-else-if="total > 1" class="flex items-center gap-2">
        <span class="text-teal-800 tabular-nums">{{
          formula ? `公式 ${position} / ${total}` : `共 ${total} 条公式`
        }}</span>
        <BaseButton size="icon" variant="outline" aria-label="上一条公式" @click="$emit('move', -1)"
          ><ChevronLeft
        /></BaseButton>
        <BaseButton size="icon" variant="outline" aria-label="下一条公式" @click="$emit('move', 1)"
          ><ChevronRight
        /></BaseButton>
      </div>
    </header>
    <div aria-live="polite" aria-atomic="true">
      <template v-if="formula">
        <div class="formula-flow" :data-formula-result="formula.parent">
          <ol class="min-w-0">
            <li
              v-for="(code, index) in formula.children"
              :key="code"
              class="flow-node flow-input"
              :data-formula-input="code"
            >
              <span class="flow-role">{{
                ratio ? (index === 0 ? "分子" : "分母") : `加项 ${index + 1}`
              }}</span>
              <div class="min-w-0">
                <strong>{{ name(code) }}</strong>
                <span class="ml-2 text-xs text-muted-foreground">{{
                  unit(code) || "单位未维护"
                }}</span>
                <code>{{ code }}</code>
              </div>
            </li>
          </ol>
          <div class="flow-node flow-result">
            <div class="mb-1 text-xs">
              计算结果 · {{ unit(formula.parent) || "单位未维护" }} ·
              {{ ratio ? "分子 ÷ 分母" : "各加项之和" }}
            </div>
            <strong>{{ name(formula.parent) }}</strong>
            <code>{{ formula.parent }}</code>
          </div>
        </div>
        <p class="break-words whitespace-pre-line text-xs leading-5 text-muted-foreground">
          来源依据 · {{ formula.source?.trim() || "未填写" }}
        </p>
        <p v-if="unitNote" class="mt-1 text-xs text-amber-800">{{ unitNote }}</p>
      </template>
      <p v-else class="mt-2 text-xs leading-5 text-muted-foreground">
        {{ total ? "本页暂无公式，可切换查看其他页的公式。" : "暂无可展示的计算公式。" }}
      </p>
    </div>
  </section>
</template>

<style scoped>
.formula-flow {
  --line: #4b9e90;
  --branch: clamp(24px, 4vw, 55px);
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: calc(2 * var(--branch));
  align-items: center;
  max-width: 910px;
  margin: 12px auto;
}
.flow-node {
  position: relative;
  padding: 9px 12px;
  border: 1px solid #d5deeb;
  border-radius: 9px;
  color: #24354a;
  font-size: 14px;
  overflow-wrap: anywhere;
}
.flow-node strong {
  font-weight: 600;
}
.flow-node code {
  display: block;
  margin-top: 2px;
  color: #546379;
  font-size: 11px;
  line-height: 1.4;
}
.flow-input {
  display: flex;
  align-items: center;
  gap: 10px;
}
.flow-input + .flow-input {
  margin-top: 8px;
}
.flow-role {
  flex-shrink: 0;
  padding-right: 10px;
  border-right: 1px solid #d5deeb;
  color: #546379;
  font-size: 12px;
}
.flow-result {
  color: #086856;
  background: #ecf9f5;
  border-color: var(--line);
}
.flow-input::before,
.flow-input::after,
.flow-result::before,
.flow-result::after {
  content: "";
  position: absolute;
  top: 50%;
}
.flow-input::before,
.flow-result::before {
  width: var(--branch);
  border-top: 1.5px solid var(--line);
}
.flow-input::before {
  left: calc(100% + 1px);
}
.flow-result::before {
  right: calc(100% + 1px);
}
.flow-result::after {
  right: calc(100% + 1px);
  width: 7px;
  height: 7px;
  border: solid var(--line);
  border-width: 1.5px 1.5px 0 0;
  transform: translateY(-45%) rotate(45deg);
}
.flow-input::after {
  left: calc(100% + var(--branch));
  top: -5px;
  bottom: -5px;
  border-left: 1.5px solid var(--line);
}
.flow-input:first-child::after {
  top: 50%;
}
.flow-input:last-child::after {
  bottom: 50%;
}
</style>
