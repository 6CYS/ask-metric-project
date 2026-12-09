<script setup lang="ts">
import { computed, ref, useId } from "vue"
import { CircleQuestionMark, GitFork } from "@lucide/vue"

import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { vAnswerPdf, type AnswerPdfPart } from "@/lib/answerPdfContent"
import { groupThousands } from "@/lib/resultColumns"
import type { InquiryLineage, InquiryLineageNode } from "@/types/api"

const props = defineProps<{ lineage: InquiryLineage }>()
const previewLimit = 4
const detailId = useId()
const expanded = ref(false)
const selectedCode = ref("")
const comparisonLabel = computed(() => {
  const basis = props.lineage.comparison
  if (basis === "较同期") return "同比"
  if (basis === "较上月") return "环比"
  return basis
})
const contributionLabel = computed(() =>
  props.lineage.parent.change_raw.startsWith("-") ? "占本期净减少额" : "占本期净增量",
)
const visibleChildren = computed(() =>
  expanded.value ? props.lineage.children : props.lineage.children.slice(0, previewLimit),
)
const selected = computed(() =>
  selectedCode.value === props.lineage.parent.metric_code
    ? props.lineage.parent
    : visibleChildren.value.find((node) => node.metric_code === selectedCode.value),
)

// 只排版后端已签发的显示值，保留有效位数、符号、单位和原值标记。
function formatAmount(display: string) {
  const match = /^([+−-]?)(\d+|\d{1,3}(?:,\d{3})+)(\.\d+)?\s*(亿元|万元|元)?(（[^）]*）)?$/u.exec(
    display,
  )
  if (!match) return display
  const [, sign = "", integer = "", fraction = "", unit, note = ""] = match
  return (
    sign + groupThousands(integer.replace(/,/g, "")) + fraction + (unit ? " " + unit : "") + note
  )
}

function readPdfLineage(): AnswerPdfPart {
  const parent = props.lineage.parent
  return {
    kind: "lineage",
    parent: { label: parent.metric_name, change: formatAmount(parent.change_display) },
    children: visibleChildren.value.map(node => ({
      label: node.metric_name,
      change: formatAmount(node.change_display),
      contribution: node.contribution_pct === undefined ? undefined : `${contributionLabel.value} ${node.contribution_pct}%`,
    })),
  }
}

function select(node: InquiryLineageNode) {
  selectedCode.value = selectedCode.value === node.metric_code ? "" : node.metric_code
}
</script>

<template>
  <BaseDisclosure
    :default-open="true"
    class="mt-3 overflow-hidden rounded-xl border border-border/80 bg-card text-sm"
    trigger-class="w-full flex-row-reverse justify-between px-4 py-2.5"
  >
    <template #trigger>
      <span class="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
        <GitFork class="size-4 text-muted-foreground" aria-hidden="true" />
        <strong data-answer-pdf="heading" class="font-semibold">指标下钻</strong>
        <span data-answer-pdf class="text-xs text-muted-foreground">{{ comparisonLabel }}变动 · {{ lineage.children.length }} 个分项</span>
      </span>
    </template>
    <div class="space-y-3 border-t bg-slate-50/80 px-4 py-3 dark:bg-slate-900/40">
      <div data-answer-pdf class="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>{{ lineage.org_name }}</span
        ><span>{{ lineage.date }} · {{ lineage.comparison }}</span>
      </div>
      <div v-answer-pdf="readPdfLineage" class="lineage-tree" role="group" aria-label="本次查询的指标下钻关系">
        <button
          class="lineage-node lineage-parent text-[#244b7e] dark:text-blue-200"
          type="button"
          :aria-expanded="selectedCode === lineage.parent.metric_code"
          :aria-controls="detailId"
          @click="select(lineage.parent)"
        >
          <span>{{ lineage.parent.metric_name }}</span
          ><strong>{{ formatAmount(lineage.parent.change_display) }}</strong>
        </button>
        <ul class="lineage-branches">
          <li v-for="node in visibleChildren" :key="node.metric_code" class="lineage-branch">
            <button
              class="lineage-node"
              type="button"
              :aria-expanded="selectedCode === node.metric_code"
              :aria-controls="detailId"
              @click="select(node)"
            >
              <span>{{ node.metric_name }}</span
              ><strong>{{ formatAmount(node.change_display) }}</strong>
              <span
                v-if="node.contribution_pct !== undefined"
                class="text-xs text-muted-foreground tabular-nums"
              >
                {{ contributionLabel }} {{ node.contribution_pct }}%
              </span>
            </button>
          </li>
        </ul>
      </div>
      <BaseButton
        v-if="lineage.children.length > previewLimit"
        type="button"
        variant="link"
        size="sm"
        @click="expanded = !expanded"
      >
        {{ expanded ? "收起其余指标" : `展开其余 ${lineage.children.length - previewLimit} 项` }}
      </BaseButton>
      <div data-answer-pdf :id="detailId" aria-live="polite" :hidden="!selected">
        <template v-if="selected">
          <div class="border-t pt-2 font-medium">{{ selected.metric_name }} · 取数依据</div>
          <dl class="lineage-facts">
            <div v-if="selected.balance_display">
              <dt>本期金额</dt>
              <dd>{{ formatAmount(selected.balance_display) }}</dd>
            </div>
            <div>
              <dt>{{ lineage.comparison }}变化</dt>
              <dd class="inline-flex items-center gap-1">
                {{ formatAmount(selected.change_display) }}
                <BaseTooltip
                  :key="selected.metric_code"
                  :content="`变化原值 ${selected.change_raw}`"
                  open-on-click
                >
                  <button
                    type="button"
                    aria-label="查看变化原值"
                    class="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                  >
                    <CircleQuestionMark class="size-3.5" aria-hidden="true" />
                  </button>
                </BaseTooltip>
              </dd>
            </div>
          </dl>
        </template>
      </div>
    </div>
  </BaseDisclosure>
</template>

<style scoped>
.lineage-tree {
  --branch-gap: 1.8rem;
  display: grid;
  max-inline-size: 38rem;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.15fr);
  align-items: center;
}
.lineage-node {
  display: grid;
  width: 100%;
  gap: 0.15rem;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: 0.5rem;
  background: var(--card);
  text-align: left;
  overflow-wrap: anywhere;
  cursor: pointer;
}
.lineage-node strong {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.lineage-parent {
  background: color-mix(in srgb, #5780b3 13%, var(--card));
  border-color: color-mix(in srgb, #5780b3 25%, var(--card));
}
.lineage-node:hover,
.lineage-node[aria-expanded="true"] {
  border-color: var(--muted-foreground);
}
.lineage-node:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.lineage-branches,
.lineage-branch {
  position: relative;
}
.lineage-branch {
  padding: 0.25rem 0 0.25rem var(--branch-gap);
}
.lineage-branches::before,
.lineage-branch::before {
  content: "";
  position: absolute;
  inset-block-start: 50%;
  width: calc(var(--branch-gap) / 2);
  border-top: 1px solid var(--ring);
}
.lineage-branches::before {
  inset-inline-start: 0;
}
.lineage-branch::before,
.lineage-branch::after {
  inset-inline-start: calc(var(--branch-gap) / 2);
}
.lineage-branch:not(:only-child)::after {
  content: "";
  position: absolute;
  inset-block: 0;
  border-inline-start: 1px solid var(--ring);
}
.lineage-branch:first-child::after {
  inset-block-start: 50%;
}
.lineage-branch:last-child::after {
  inset-block-end: 50%;
}
.lineage-facts,
.lineage-facts > div {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem 0.5rem;
}
.lineage-facts {
  gap: 0.25rem 1.25rem;
  padding-top: 0.25rem;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.lineage-facts dt {
  color: var(--muted-foreground);
}
</style>
