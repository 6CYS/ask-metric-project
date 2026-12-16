<script setup lang="ts">
import { computed } from "vue"
import { CircleCheck, CircleAlert, TriangleAlert, ArrowUpRight } from "@lucide/vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import { diagnosticIssues } from "@/lib/diagnosticIssues"
import { diagnosticCode, diagnosticStage } from "@/lib/diagnosticReasons"
import { logDate } from "@/lib/queryLogPresentation"
import type { DiagnosticDetail } from "@/types/inquiryDiagnostics"

const props = defineProps<{ detail: DiagnosticDetail }>()
const emit = defineEmits<{ locate: [id: string] }>()
const issues = computed(() => diagnosticIssues(props.detail))
const eventCount = computed(() =>
  issues.value.reduce((count, item) => count + item.events.length, 0),
)
</script>

<template>
  <section v-if="issues.length" aria-label="异常摘要" class="diag-problems">
    <h4>
      过程异常 <span>{{ issues.length }} 组 · {{ eventCount }} 条记录</span>
    </h4>
    <BaseDisclosure
      v-for="issue in issues"
      :key="issue.event.event_id"
      class="diag-problem"
      trigger-class="w-full py-3"
      content-class="diag-evidence"
    >
      <template #trigger>
        <span class="diag-problem-row">
          <span class="diag-time">{{ logDate(issue.event.occurred_at, true) }}</span>
          <span>
            <strong>{{ issue.reason }}</strong>
            <small
              >{{ issue.stage
              }}<template v-if="issue.attempts > 1">
                · {{ issue.attempts }} 次请求失败</template
              ></small
            >
          </span>
          <span class="diag-outcome" :class="issue.recovery.tone">
            <CircleCheck v-if="issue.recovery.tone === 'ok'" />
            <CircleAlert v-else-if="issue.recovery.tone === 'failed'" />
            <TriangleAlert v-else />
            {{ issue.recovery.label }}
          </span>
        </span>
      </template>
      <p v-if="issue.impact">{{ issue.impact }}</p>
      <p v-if="issue.advice">{{ issue.advice }}</p>
      <div class="diag-evidence-heading">技术详情</div>
      <BaseButton
        v-for="event in issue.events"
        :key="event.event_id"
        variant="ghost"
        size="sm"
        class="diag-link"
        @click="emit('locate', event.event_id)"
      >
        <span
          >{{ logDate(event.occurred_at, true) }}.{{
            String(event.occurred_at % 1000).padStart(3, "0")
          }}</span
        >
        <span>{{ diagnosticStage(event) }}</span>
        <code>{{ diagnosticCode(event) || event.event_type }}</code>
        <ArrowUpRight aria-label="查看对应证据" />
      </BaseButton>
      <BaseButton
        v-if="issue.recovery.evidence"
        variant="link"
        size="sm"
        @click="emit('locate', issue.recovery.evidence.event_id)"
      >
        查看后续成功记录 <ArrowUpRight />
      </BaseButton>
    </BaseDisclosure>
  </section>
  <section v-else-if="detail.assessment?.issues.length" aria-label="异常摘要">
    <p v-for="issue in detail.assessment.issues" :key="issue.event_id">
      {{ issue.explanation }} {{ issue.evidence }}
    </p>
  </section>
</template>

<style scoped>
.diag-problems h4 span,
.diag-time,
.diag-problem-row small,
.diag-evidence-heading {
  font-size: 12px;
  font-weight: 400;
  color: var(--am-sub);
}
.diag-problems h4 span {
  margin-left: 6px;
}
.diag-problem {
  border-top: 1px solid var(--am-line);
}
.diag-problem :deep(button[aria-expanded] > span) {
  flex: 1;
}
.diag-problem-row {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: 14px;
  font-size: 13px;
}
.diag-time {
  font-variant-numeric: tabular-nums;
}
.diag-problem-row strong {
  font-weight: 600;
}
.diag-problem-row small {
  display: block;
  margin-top: 3px;
}
.diag-outcome {
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--am-soft);
  color: var(--am-sub);
}
.diag-outcome svg {
  width: 14px;
  height: 14px;
}
.diag-outcome.warning {
  color: var(--am-amber);
  background: var(--am-amber-bg);
}
.diag-outcome.ok {
  color: var(--am-green);
  background: var(--am-green-bg);
}
.diag-outcome.failed {
  color: var(--am-red);
  background: var(--am-red-bg);
}
.diag-problem :deep(.diag-evidence) {
  padding: 0 0 12px 20px;
}
.diag-evidence-heading {
  margin: 10px 0 4px;
}
.diag-problem .diag-link {
  display: flex;
  width: 100%;
  height: auto;
  font-size: 12px;
  white-space: normal;
  padding: 6px 0;
  justify-content: flex-start;
  text-align: left;
  flex-wrap: wrap;
  font-variant-numeric: tabular-nums;
}
.diag-link code {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--am-sub);
}
.diag-link svg {
  margin-left: auto;
}
</style>
