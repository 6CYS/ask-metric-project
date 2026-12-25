<script setup lang="ts">
import { runConsumption, scoreText, rateText } from "@/lib/evaluationScoring"
import { computed, nextTick, ref, watch } from "vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import {
  compareEvaluationRuns,
  evaluationSummary,
  groupSummary,
  recordedKnowledgeVersions,
  evaluationDate,
  turnDuration,
} from "@/lib/evaluation"
import EvaluationStatusBadge from "./EvaluationStatusBadge.vue"
import EvaluationEvidenceComparison from "./EvaluationEvidenceComparison.vue"
import { useEvaluationComparisonDetails } from "@/composables/useEvaluationComparisonDetails"
import type { EvaluationComparisonRow } from "@/lib/evaluation"
import type { EvaluationRun } from "@/types/evaluation"
const props = defineProps<{ runs: EvaluationRun[] }>()
const emit = defineEmits<{ detail: [runId: string, turnId: string] }>()
const availableRuns = computed(() => props.runs.filter((run) => run.status !== "deleting"))
const runOptions = (items: EvaluationRun[]) =>
  items.map((run) => ({
    value: run.id,
    description: run.dataset.name + " · " + evaluationDate(run.created_at),
    label: `${run.name} · ${run.version_label || "未登记版本"}`,
  }))
const beforeId = ref("")
const afterId = ref("")
const expandedId = ref("")
const filter = ref("all")
const categories: Record<EvaluationComparisonRow["outcome"], string> = {
  lost: "新增失分",
  recovered: "恢复满分",
  persistent: "持续失分",
  maintained: "持续满分",
  unscored: "未评分",
  execution: "执行异常",
  unfinished: "未完成",
  incomparable: "不可比",
}
const comparisonDetails = useEvaluationComparisonDetails()
const { before: beforeDetail, after: afterDetail } = comparisonDetails
watch(availableRuns, comparisonDetails.syncRuns)
watch([beforeId, afterId], () => {
  filter.value = "all"
})
watch([beforeId, afterId, filter], () => {
  expandedId.value = ""
  comparisonDetails.clear()
})
watch(
  () => availableRuns.value.map((run) => run.id),
  (ids) => {
    if (!ids.includes(beforeId.value))
      beforeId.value =
        availableRuns.value
          .slice(1)
          .find((r) => r.dataset.id === availableRuns.value[0]?.dataset.id)?.id ??
        ids[0] ??
        ""
    if (!ids.includes(afterId.value)) afterId.value = ids[0] ?? ""
  },
  { immediate: true },
)
const before = computed(() => availableRuns.value.find((run) => run.id === beforeId.value))
const sameDataset = computed(() =>
  availableRuns.value.filter(
    (run) => run.dataset.id === before.value?.dataset.id && run.id !== beforeId.value,
  ),
)
watch(
  sameDataset,
  (items) => {
    if (!items.some((r) => r.id === afterId.value)) afterId.value = items[0]?.id ?? ""
  },
  { immediate: true },
)
const after = computed(() => availableRuns.value.find((run) => run.id === afterId.value))
const comparison = computed(() =>
  before.value && after.value && before.value.id !== after.value.id
    ? compareEvaluationRuns(before.value, after.value)
    : null,
)
const filteredRows = computed(() =>
  comparison.value?.rows.filter((row) => filter.value === "all" || filter.value === row.outcome),
)
const batches = computed(() =>
  [before.value, after.value].flatMap((run) =>
    run
      ? [
          {
            run,
            usage: runConsumption(run),
            groups: groupSummary(run),
            summary: evaluationSummary(run),
          },
        ]
      : [],
  ),
)
async function closeComparison() {
  const previousId = expandedId.value
  expandedId.value = ""
  comparisonDetails.clear()
  await nextTick()
  document.getElementById(`compare-evidence-trigger-${previousId}`)?.focus({ preventScroll: true })
}
async function openComparison(row: EvaluationComparisonRow) {
  if (!before.value || !after.value) return
  if (expandedId.value === row.id) return closeComparison()
  expandedId.value = row.id
  const loaded = comparisonDetails.load(
    row.before ? { runId: before.value.id, turn: row.before } : null,
    row.after ? { runId: after.value.id, turn: row.after } : null,
  )
  await nextTick()
  if (expandedId.value === row.id) {
    const panel = document.getElementById(`compare-evidence-${row.id}`)
    panel?.focus({ preventScroll: true })
    panel?.scrollIntoView({ block: "start", behavior: "smooth" })
  }
  await loaded
}
</script>
<template>
  <section class="evaluation-panel" aria-label="版本逐题对比">
    <div class="grid gap-5 border-b p-5 lg:grid-cols-2">
      <label class="form-field"
        >基准批次<BaseSelect
          v-model="beforeId"
          :options="runOptions(availableRuns)"
          placeholder="选择基准批次"
          aria-label="基准批次" /></label
      ><label class="form-field"
        >对比批次<BaseSelect
          v-model="afterId"
          :options="runOptions(sameDataset)"
          placeholder="选择同题集对比批次"
          aria-label="对比批次"
      /></label>
    </div>
    <div v-if="!comparison" class="evaluation-empty">
      <h3>选择两个不同批次</h3>
      <p>仅支持同一问题集的批次。</p>
    </div>
    <template v-else-if="before && after">
      <div class="space-y-3 p-5">
        <BaseAlert v-if="comparison.contextDifferences.length" title="比较条件存在差异"
          >{{
            comparison.contextDifferences.join("；")
          }}。请结合差异分析，不能将分数变化直接归因于代码版本。</BaseAlert
        >
        <div class="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h3>同题得分率</h3>
          <strong class="text-xl tabular-nums text-primary" v-if="comparison.paired.total">
            {{ rateText(comparison.paired.before) }} → {{ rateText(comparison.paired.after) }}
          </strong>
          <span class="text-sm text-muted-foreground" v-else>暂无双方均已评分的可比题目</span>
          <span class="text-xs text-muted-foreground"
            >计入 {{ comparison.paired.total }} / {{ comparison.rows.length }} 轮</span
          >
        </div>
        <p class="evaluation-note">
          只比较题目、前文、期望和评分标准一致且双方都有分数的轮次。满分变为半分或零分计入新增失分，两次均未满分计入持续失分。AI
          评分可由人工复核。
        </p>
        <BaseDisclosure class="text-xs" trigger-class="font-medium text-primary">
          <template #trigger>查看完整批次统计与运行条件</template>
          <p class="evaluation-note">
            以下为各批次全部题目，范围可能不同。数据条件由人工登记，文字相同也不代表底层数据快照相同。耗时、Token
            和成本仅统计问数，不含 AI 评分。
          </p>
          <div class="mt-3 grid gap-4 lg:grid-cols-2">
            <article
              v-for="{ run, usage, groups, summary } in batches"
              :key="run.id"
              class="min-w-0 rounded-lg border bg-muted/20 p-4"
            >
              <h3 class="[overflow-wrap:anywhere]">
                {{ run.id === before.id ? "基准" : "对比" }} · {{ run.name }}
              </h3>
              <dl class="evaluation-metadata mt-3">
                <div>
                  <dt>问题集</dt>
                  <dd>{{ run.dataset.name }} · v{{ run.dataset.version }}</dd>
                </div>
                <div>
                  <dt>得分率 / 满分率</dt>
                  <dd>
                    {{ rateText(summary.scoreRate) }} / {{ rateText(summary.fullRate) }} · 已评
                    {{ summary.scored }} / {{ summary.total }} 轮
                  </dd>
                </div>
                <div>
                  <dt>成绩分布</dt>
                  <dd>
                    满分 {{ summary.passed }} · 半分 {{ summary.partial }} · 零分
                    {{ summary.failed }} · 未评分 {{ summary.pendingReview }} · 执行异常
                    {{ summary.executionFailed }}
                  </dd>
                </div>
                <div>
                  <dt>整组满分</dt>
                  <dd>
                    {{ groups.passed }} / {{ groups.total }} 组
                    <template v-if="groups.multi">
                      · 多轮 {{ groups.multiPassed }} / {{ groups.multi }} 组</template
                    >
                  </dd>
                </div>
                <div>
                  <dt>累计耗时 / Token</dt>
                  <dd>{{ usage.duration }} / {{ usage.tokens }}</dd>
                </div>
                <div>
                  <dt>估算成本</dt>
                  <dd>{{ usage.cost }} · {{ run.pricing?.source || "未登记价格" }}</dd>
                </div>
                <div>
                  <dt>代码版本</dt>
                  <dd>{{ run.version_label || "未登记" }}</dd>
                </div>
                <div>
                  <dt>账号 / 机构 / 角色</dt>
                  <dd>
                    {{ run.actor.name }} / {{ run.actor.org_code }} / {{ run.actor.role_code }}
                  </dd>
                </div>
                <div>
                  <dt>提示词</dt>
                  <dd>{{ run.configuration_versions?.inquiryPromptVersion || "未记录" }}</dd>
                </div>
                <div>
                  <dt>Skill</dt>
                  <dd>{{ run.configuration_versions?.businessSkillVersion || "未记录" }}</dd>
                </div>
                <div>
                  <dt>已记录的知识修订</dt>
                  <dd>{{ recordedKnowledgeVersions(run).join("、") || "未记录" }}</dd>
                </div>
                <div>
                  <dt>模型</dt>
                  <dd>{{ run.model }}</dd>
                </div>
                <div>
                  <dt>配置摘要</dt>
                  <dd>{{ run.config_hash }}</dd>
                </div>
                <div>
                  <dt>题集摘要</dt>
                  <dd>{{ run.dataset_hash }}</dd>
                </div>
                <div>
                  <dt>数据条件</dt>
                  <dd>{{ run.data_label || "未登记" }}</dd>
                </div>
              </dl>
            </article>
          </div>
        </BaseDisclosure>
        <div class="flex flex-wrap gap-1 pt-1" role="group" aria-label="按对比结果筛选">
          <BaseButton
            size="sm"
            :variant="filter === 'all' ? 'secondary' : 'ghost'"
            :aria-pressed="filter === 'all'"
            @click="filter = 'all'"
            >全部 {{ comparison.rows.length }}</BaseButton
          >
          <BaseButton
            v-for="(name, key) in categories"
            :key="key"
            size="sm"
            :variant="filter === key ? 'secondary' : 'ghost'"
            :aria-pressed="filter === key"
            @click="filter = key"
            >{{ name }}
            {{ comparison.rows.filter((row) => row.outcome === key).length }}</BaseButton
          >
        </div>
      </div>
      <div class="overflow-x-auto">
        <table class="evaluation-table evaluation-comparison-table min-w-[800px]">
          <colgroup>
            <col style="width: 34%" />
            <col span="4" style="width: 13%" />
            <col style="width: 14%" />
          </colgroup>
          <thead>
            <tr>
              <th>题目 / 可比性</th>
              <th>基准执行</th>
              <th>基准得分</th>
              <th>对比执行</th>
              <th>对比得分</th>
              <th>依据对比</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!filteredRows?.length">
              <td colspan="6">当前筛选没有匹配的轮次。</td>
            </tr>
            <template v-for="row in filteredRows" :key="row.id">
              <tr :class="{ selected: expandedId === row.id }">
                <td class="max-w-xs">
                  <p class="evaluation-note break-all">
                    {{ row.id }}
                    <strong
                      :class="{
                        'text-destructive': row.outcome === 'lost',
                        'text-emerald-700 dark:text-emerald-400': row.outcome === 'recovered',
                      }"
                    >
                      · {{ categories[row.outcome] }}</strong
                    >
                  </p>
                  <p class="whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {{ row.frozenQuestion || row.after?.question || row.before?.question }}
                  </p>
                  <p class="evaluation-note" :class="{ 'text-amber-700': !row.comparable }">
                    {{
                      row.comparable
                        ? "题目及前文一致"
                        : row.changes.join("、") + "；不能直接判断改进"
                    }}
                  </p>
                </td>
                <td>
                  <template v-if="row.before"
                    ><EvaluationStatusBadge :status="row.before.status" />
                    <p class="evaluation-note">{{ turnDuration(row.before) }}</p></template
                  ><span v-else>—</span>
                </td>
                <td>
                  {{ scoreText(row.before)
                  }}<BaseButton
                    v-if="row.before"
                    variant="link"
                    size="sm"
                    class="block"
                    @click="emit('detail', before.id, row.id)"
                    >查看依据</BaseButton
                  >
                </td>
                <td>
                  <template v-if="row.after"
                    ><EvaluationStatusBadge :status="row.after.status" />
                    <p class="evaluation-note">{{ turnDuration(row.after) }}</p></template
                  ><span v-else>—</span>
                </td>
                <td>
                  {{ scoreText(row.after)
                  }}<BaseButton
                    v-if="row.after"
                    variant="link"
                    size="sm"
                    class="block"
                    @click="emit('detail', after.id, row.id)"
                    >查看依据</BaseButton
                  >
                </td>
                <td>
                  <BaseButton
                    v-if="row.before || row.after"
                    :id="`compare-evidence-trigger-${row.id}`"
                    variant="outline"
                    size="sm"
                    :aria-label="`对比依据：${row.frozenQuestion || row.after?.question || row.before?.question}`"
                    :aria-expanded="expandedId === row.id"
                    :aria-controls="
                      expandedId === row.id ? `compare-evidence-${row.id}` : undefined
                    "
                    @click="openComparison(row)"
                    >对比依据</BaseButton
                  >
                </td>
              </tr>
              <tr v-if="expandedId === row.id">
                <td colspan="6" class="evaluation-comparison-expanded">
                  <EvaluationEvidenceComparison
                    :id="`compare-evidence-${row.id}`"
                    :before="before"
                    :after="after"
                    :row="row"
                    :before-detail="beforeDetail"
                    :after-detail="afterDetail"
                    @close="closeComparison"
                    @retry="comparisonDetails.retry"
                  />
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>

<style scoped>
.evaluation-comparison-table {
  table-layout: fixed;
}
.evaluation-comparison-table > tbody > tr > .evaluation-comparison-expanded {
  padding: 12px;
  background: var(--muted);
}
</style>
