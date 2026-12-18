<script setup lang="ts">
import { ArrowDown, ArrowUp, ChevronRight } from "@lucide/vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import { issueOptions, stageOptions } from "@/lib/auditSessions"
import { logDate, logDuration, logStatusText } from "@/lib/queryLogPresentation"
import type { DiagnosticListItem } from "@/types/inquiryDiagnostics"

defineProps<{ items: DiagnosticListItem[]; order: string }>()
defineEmits<{ select: [item: DiagnosticListItem, event: MouseEvent]; sort: [] }>()
const issueLabels = new Map(issueOptions.map((i) => [i.value, i.label]))
const stageLabels = new Map(stageOptions.map((i) => [i.value, i.label]))
const issues = (row: DiagnosticListItem) => row.flags.map((k) => issueLabels.get(k) ?? "未分类")
const stages = (row: DiagnosticListItem) => row.stages.map((k) => stageLabels.get(k) ?? "其他环节")
const delivery = (row: DiagnosticListItem) =>
  row.delivery &&
  { partial: "部分结果", no_data: "正常缺数", no_answer: "未形成回答", complete: "已生成结果" }[
    row.delivery
  ]
</script>
<template>
  <table class="diagnostic-round-table" aria-label="运行诊断">
    <thead>
      <tr>
        <th>用户问题</th>
        <th class="org">所属机构</th>
        <th class="issue">异常类型</th>
        <th class="stage">发生环节</th>
        <th class="duration">耗时</th>
        <th class="audit-final">执行结果</th>
        <th class="audit-time" :aria-sort="order === 'asc' ? 'ascending' : 'descending'">
          <button type="button" @click="$emit('sort')">
            发生时间<ArrowUp v-if="order === 'asc'" /><ArrowDown v-else />
          </button>
        </th>
        <th class="audit-go" aria-label="查看诊断"></th>
      </tr>
    </thead>
    <tbody>
      <tr
        v-for="row in items"
        :key="JSON.stringify([row.session_id, row.request_id])"
        @click="$emit('select', row, $event)"
      >
        <td>
          <div class="audit-topic">
            <span v-if="row.round_number" class="round-number">第 {{ row.round_number }} 轮</span>
            <BaseTooltip :content="[row.question, row.request_id].filter(Boolean).join('\n')">
              <button type="button">
                <span>{{ row.question || "问题不可用 · " + row.request_id }}</span>
              </button>
            </BaseTooltip>
          </div>
        </td>
        <td>
          <BaseTooltip
            :content="
              [row.owner.org_name, row.owner.org_code, row.owner.display_name, row.owner.username]
                .filter(Boolean)
                .join(' · ') || '归属未记录'
            "
          >
            <span class="audit-ellipsis">{{
              row.owner.org_name || row.owner.org_code || "—"
            }}</span>
          </BaseTooltip>
        </td>
        <td>
          <BaseTooltip v-if="row.flags.length" :content="issues(row).join('、')">
            <span
              class="issue-label"
              :class="{ attention: row.attention, failed: row.flags.includes('failed') }"
              tabindex="0"
            >
              {{ issues(row)[0]
              }}<span v-if="row.flags.length > 1"> +{{ row.flags.length - 1 }}</span>
            </span>
          </BaseTooltip>
          <span v-else>—</span>
        </td>
        <td>
          <BaseTooltip v-if="row.stages.length" :content="stages(row).join('、')">
            <span class="audit-ellipsis"
              >{{ stages(row)[0]
              }}<template v-if="row.stages.length > 1">
                +{{ row.stages.length - 1 }}</template
              ></span
            >
          </BaseTooltip>
          <span v-else>—</span>
        </td>
        <td :class="{ attention: row.flags.includes('slow') }">
          {{ row.duration_ms == null ? "—" : logDuration(row.duration_ms) }}
        </td>
        <td>
          <BaseTooltip :content="delivery(row) || '交付情况未记录'">
            <span class="am-badge" :class="'is-' + row.status">{{
              logStatusText[row.status]
            }}</span>
          </BaseTooltip>
        </td>
        <td class="audit-time">{{ logDate(row.started_at) }}</td>
        <td class="audit-go"><ChevronRight /></td>
      </tr>
    </tbody>
  </table>
</template>
<style scoped>
.audit-list .diagnostic-round-table {
  min-width: 975px;
}
.org {
  width: 16%;
}
.issue {
  width: 132px;
}
.stage {
  width: 109px;
}
.duration {
  width: 93px;
}
.round-number {
  flex: none;
  font-size: 12px;
  color: var(--am-sub);
  background: var(--am-soft);
  border-radius: 5px;
  padding: 1px 6px;
}
.issue-label {
  white-space: nowrap;
  color: var(--am-sub);
}
.attention {
  color: var(--am-amber);
}
.failed {
  color: var(--destructive);
}
</style>
