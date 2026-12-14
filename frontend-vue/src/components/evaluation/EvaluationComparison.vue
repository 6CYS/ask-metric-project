<script setup lang="ts">
import { runConsumption,scoreText,reviewVerdict } from "@/lib/evaluationScoring"
import { computed, nextTick, ref, watch } from "vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import {
  compareEvaluationRuns,
  evaluationSummary,
  groupSummary,
  recordedKnowledgeVersions,
  reviewLabel,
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
const runOptions = (items:EvaluationRun[]) => items.map((run) => ({
    value: run.id,
    label: `${run.name} · ${run.version_label || "未登记版本"}`,
  }))
const beforeId = ref("")
const afterId = ref("")
const expandedId = ref("")
const filter = ref("all")
const categories = {
  business: "业务退步",
  execution: "上次通过、本次执行失败",
  unreviewed: "上次通过、本次待复核",
  unfinished: "上次通过、本次未完成",
}
const comparisonDetails = useEvaluationComparisonDetails()
const { before: beforeDetail, after: afterDetail } = comparisonDetails
watch(availableRuns, comparisonDetails.syncRuns)
watch([beforeId, afterId], () => { filter.value = "all" })
watch([beforeId, afterId, filter], () => {
  expandedId.value = ""
  comparisonDetails.clear()
})
watch(
  () => availableRuns.value.map((run) => run.id),
  (ids) => {
    if (!ids.includes(beforeId.value)) beforeId.value = availableRuns.value.slice(1).find(r=>
      r.dataset.id===availableRuns.value[0]?.dataset.id)?.id ?? ids[0] ?? ""
    if (!ids.includes(afterId.value)) afterId.value = ids[0] ?? ""
  },
  { immediate: true },
)
const before = computed(() => availableRuns.value.find((run) => run.id === beforeId.value))
const sameDataset = computed(()=>availableRuns.value.filter(run=>run.dataset.id===before.value?.dataset.id && run.id!==beforeId.value))
watch(sameDataset,items=>{
  if(!items.some(r=>r.id===afterId.value)) afterId.value=items[0]?.id??""
},{immediate:true})
const after = computed(() => availableRuns.value.find((run) => run.id === afterId.value))
const comparison = computed(() =>
  before.value && after.value && before.value.id !== after.value.id
    ? compareEvaluationRuns(before.value, after.value)
    : null,
)
const filteredRows = computed(() => comparison.value?.rows.filter(row =>
  filter.value === "all" || (filter.value==="reviewed"? comparison.value?.reviewed.includes(row):filter.value === "changed" ? !row.comparable : row.regression === filter.value),
))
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
  <section class="evaluation-panel">
    <header class="evaluation-panel-header">
      <div>
        <h2>版本逐题对比</h2>
        <p>按同一题集的冻结题目和前文对齐。重新导入会生成新题集，不能直接比分。</p>
      </div>
    </header>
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
      <p>请选择同一问题集的另一批次。不同题集不会按相同题号合并。</p>
    </div>
    <template v-else-if="before && after">
      <div class="space-y-4 p-5">
        <BaseAlert v-if="comparison.contextDifferences.length" title="比较条件存在差异"
          >{{
            comparison.contextDifferences.join("；")
          }}。请结合差异分析，不将分数变化直接归因于代码版本。</BaseAlert
        >
        <p class="evaluation-note">
          数据条件由人工登记，即使文字相同，也不代表底层数据快照相同。待复核不计入业务通过。
        </p>
        <div class="grid gap-4 lg:grid-cols-2">
          <article
            v-for="run in [before, after]"
            :key="run.id"
            class="rounded-lg border bg-muted/20 p-4"
          >
            <h3>{{ run.name }}</h3>
            <dl class="evaluation-metadata mt-3">
              <div>
                <dt>问题集</dt>
                <dd>{{ run.dataset.name }} · v{{ run.dataset.version }}</dd>
              </div>
              <div><dt>累计耗时 / Token</dt><dd>{{runConsumption(run).duration}} / {{runConsumption(run).tokens}}</dd></div>
              <div><dt>估算成本</dt><dd>{{runConsumption(run).cost}} · {{run.pricing?.source || "未登记价格"}}</dd></div>
              <div><dt>代码版本</dt><dd>{{ run.version_label || "未登记" }}</dd></div>
              <div><dt>账号 / 机构 / 角色</dt><dd>{{ run.actor.name }} / {{ run.actor.org_code }} / {{ run.actor.role_code }}</dd></div>
              <div><dt>提示词</dt><dd>{{ run.configuration_versions?.inquiryPromptVersion || "未记录" }}</dd></div>
              <div><dt>Skill</dt><dd>{{ run.configuration_versions?.businessSkillVersion || "未记录" }}</dd></div>
              <div><dt>已记录的知识修订</dt><dd class="break-all">{{ recordedKnowledgeVersions(run).join("、") || "未记录" }}</dd></div>
              <div><dt>整组全通过</dt><dd>{{ groupSummary(run).passed }} / {{ groupSummary(run).total }} 组
                <template v-if="groupSummary(run).multi"> · 多轮 {{ groupSummary(run).multiPassed }} / {{ groupSummary(run).multi }} 组</template></dd></div>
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
              <div>
                <dt>业务复核</dt>
                <dd>
                  {{ evaluationSummary(run).passed }} 通过 /
                  {{ evaluationSummary(run).failed }} 未通过 /
                  {{ evaluationSummary(run).pendingReview }} 待复核
                  <template v-if="evaluationSummary(run).missing.length"> / {{ evaluationSummary(run).missing.length }} 缺执行记录</template>
                </dd>
              </div>
            </dl>
          </article>
        </div>
      </div>
      <div class="space-y-2">
        <p class="evaluation-note">两侧可比且已复核 {{comparison.reviewed.length}} 轮，业务通过 {{comparison.reviewed.filter(r=>reviewVerdict(r.before)==='passed').length}} → {{comparison.reviewed.filter(r=>reviewVerdict(r.after)==='passed').length}} 轮。
          <template v-if="comparison.scores.length">同维度 {{comparison.scores.length}} 轮均分 {{(comparison.scores.reduce((s,v)=>s+v.a,0)/comparison.scores.length).toFixed(1)}} → {{(comparison.scores.reduce((s,v)=>s+v.b,0)/comparison.scores.length).toFixed(1)}}。</template>
          <template v-else>无同维度评分可比较。</template>业务退步须经人工复核确认。</p>
        <p v-if="!evaluationSummary(before).passed" class="evaluation-note">基准批次暂无业务通过记录，无法判定业务退步。</p>
        <div class="flex flex-wrap gap-2" role="group" aria-label="按对比结果筛选">
          <BaseButton size="sm" :variant="filter === 'all' ? 'secondary' : 'ghost'" :aria-pressed="filter === 'all'" @click="filter = 'all'">全部 {{ comparison.rows.length }}</BaseButton>
          <BaseButton size="sm" :variant="filter==='reviewed'?'secondary':'ghost'" :aria-pressed="filter==='reviewed'" @click="filter='reviewed'">可比已复核 {{comparison.reviewed.length}}</BaseButton>
          <BaseButton v-for="(name, key) in categories" :key="key" size="sm" :variant="filter === key ? 'secondary' : 'ghost'" :aria-pressed="filter === key" @click="filter = key">{{ name }} {{ comparison.rows.filter(row => row.regression === key).length }}</BaseButton>
          <BaseButton size="sm" :variant="filter === 'changed' ? 'secondary' : 'ghost'" :aria-pressed="filter === 'changed'" @click="filter = 'changed'">不可比 {{ comparison.rows.filter(row => !row.comparable).length }}</BaseButton>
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
              <th>基准业务复核</th>
              <th>对比执行</th>
              <th>对比业务复核</th>
              <th>依据对比</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!filteredRows?.length"><td colspan="6">当前筛选没有匹配的轮次。</td></tr>
            <template v-for="row in filteredRows" :key="row.id">
              <tr :class="{ selected: expandedId === row.id }">
                <td class="max-w-xs">
                  <p class="evaluation-note break-all">{{ row.id }} <strong v-if="row.regression"> · {{ categories[row.regression] }}</strong></p>
                  <p class="whitespace-pre-wrap break-words">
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
                  {{ reviewLabel(row.before) }} {{ scoreText(row.before)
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
                  {{ reviewLabel(row.after) }} {{ scoreText(row.after)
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
