<script setup lang="ts">
import { runConsumption, scoreText } from "@/lib/evaluationScoring"
import { computed, ref, watch } from "vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import EvaluationRunSummary from "./EvaluationRunSummary.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import EvaluationStatusBadge from "./EvaluationStatusBadge.vue"
import {
  cancellationUnconfirmed,
  evaluationDate,
  evaluationSummary,
  isActiveRun,
  groupSummary,
  turnDuration,
} from "@/lib/evaluation"
import type { EvaluationRun } from "@/types/evaluation"
const props = defineProps<{ run: EvaluationRun; selectedTurnId: string; busy: boolean }>()
const emit = defineEmits<{
  select: [id: string]
  cancel: []
  rerun: [failedOnly: boolean]
  resume: [ids: string[]]
  delete: []
}>()
const usage = computed(() => runConsumption(props.run))
const summary = computed(() => evaluationSummary(props.run))
const groups = computed(() => groupSummary(props.run))
const category = ref("")
const filter = ref("all")
const categories = computed(() => [
  { value: "", label: "全部题型" },
  ...summary.value.byCategory.map((item) => ({ value: item.category, label: item.category })),
])
const filters = {
  all: "全部",
  full: "满分",
  partial: "半分",
  zero: "零分",
  unscored: "未评分",
  failed: "执行异常",
  remaining: "其他未完成",
}
const rows = computed(() =>
  summary.value.rows
    .filter((row) => !category.value || row.category === category.value)
    .map((row) => {
      let state: keyof typeof filters = "remaining"
      if (row.valid && row.turn?.status === "failed") state = "failed"
      else if (row.valid && row.turn?.status === "completed") {
        if (row.score === 1) state = "full"
        else if (row.score === 0.5) state = "partial"
        else if (row.score === 0) state = "zero"
        else state = "unscored"
      }
      return { ...row, state }
    }),
)
const counts = computed(() =>
  Object.entries(filters).map(([value, label]) => ({
    value,
    label,
    count: value === "all" ? rows.value.length : rows.value.filter((r) => r.state === value).length,
  })),
)
const visibleRows = computed(() =>
  rows.value.filter((row) => filter.value === "all" || filter.value === row.state),
)
watch(
  () => props.run.id,
  () => {
    filter.value = "all"
    category.value = ""
  },
)
</script>
<template>
  <section class="evaluation-panel">
    <header class="evaluation-panel-header">
      <div class="min-w-0 [overflow-wrap:anywhere]">
        <div class="flex flex-wrap items-center gap-3">
          <h2>{{ run.name }}</h2>
          <EvaluationStatusBadge :status="run.status" batch />
        </div>
        <p>
          {{ run.dataset.name }} · 冻结 v{{ run.dataset.version }} ·
          {{ run.version_label || "未登记版本说明" }}
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <BaseButton
          v-if="summary.resumeIds.length"
          variant="outline"
          :disabled="busy"
          @click="emit('resume', summary.resumeIds)"
          >继续未完成题</BaseButton
        >
        <BaseButton
          v-if="run.status !== 'deleting' && !isActiveRun(run)"
          variant="outline"
          :disabled="busy"
          @click="emit('rerun', true)"
          >重测失分和失败题</BaseButton
        >
        <BaseButton
          v-if="run.status !== 'deleting'"
          variant="outline"
          :disabled="busy"
          @click="emit('rerun', false)"
          >新建批次重跑</BaseButton
        ><BaseButton
          v-if="isActiveRun(run)"
          variant="destructive"
          :disabled="busy || (run.status === 'cancelling' && !cancellationUnconfirmed(run))"
          @click="emit('cancel')"
          >{{
            cancellationUnconfirmed(run)
              ? "重新确认停止"
              : run.status === "cancelling"
                ? "停止中…"
                : "停止测评"
          }}</BaseButton
        >
        <BaseButton
          v-else
          variant="ghost"
          class="text-destructive"
          :disabled="busy"
          @click="emit('delete')"
          >{{ run.status === "deleting" ? "继续删除" : "删除批次" }}</BaseButton
        >
      </div>
    </header>
    <p v-if="cancellationUnconfirmed(run)" class="evaluation-note px-5 py-3" role="status">
      尚未确认当前操作已停止，暂不能发起新的测评。请重新确认停止。
    </p>
    <p v-if="run.status === 'deleting'" class="evaluation-note px-5 py-4" role="status">
      此批次删除尚未完成，部分记录可能已清理。可刷新确认或继续删除；已清理的内容无法恢复。
    </p>
    <template v-else>
      <p v-if="summary.missing.length" class="evaluation-note break-all px-5 py-3" role="status">
        以下冻结题目缺执行记录，保留在总轮数中。{{ summary.missing.join("、") }}
      </p>
      <p
        v-if="summary.inconsistent.length"
        class="evaluation-note break-all px-5 py-3"
        role="status"
      >
        以下执行记录与冻结题目不符，未计入业务统计。{{ summary.inconsistent.join("、") }}
      </p>
      <EvaluationRunSummary :summary="summary" :groups="groups" />
      <p class="evaluation-note px-5 py-3">
        问数累计耗时 {{ usage.duration }} · 总 Token {{ usage.tokens }} · 估算成本
        {{ usage.cost }}（不含 AI 评分）
        <span v-if="run.pricing"
          >（{{ run.pricing.source }} · 每百万 Token 综合输入 {{ run.pricing.input }} 元、输出
          {{ run.pricing.output }} 元）</span
        >
      </p>
      <BaseDisclosure
        class="border-y bg-muted/20 px-5 py-3 text-xs"
        trigger-class="text-muted-foreground"
      >
        <template #trigger>查看实际模型、配置与数据条件</template>
        <dl class="evaluation-metadata mt-3">
          <div>
            <dt>实际模型</dt>
            <dd>{{ run.model || "服务未记录" }}</dd>
          </div>
          <div>
            <dt>运行配置摘要</dt>
            <dd>{{ run.config_hash }}</dd>
          </div>
          <div>
            <dt>问题集内容摘要</dt>
            <dd>{{ run.dataset_hash }}</dd>
          </div>
          <div>
            <dt>数据条件（人工登记）</dt>
            <dd>{{ run.data_label || "未登记；不代表数据环境相同" }}</dd>
          </div>
          <div>
            <dt>发起人</dt>
            <dd>{{ run.actor.name }} · {{ run.actor.org_code }}</dd>
          </div>
          <div>
            <dt>时间</dt>
            <dd>{{ evaluationDate(run.created_at) }} → {{ evaluationDate(run.finished_at) }}</dd>
          </div>
        </dl>
      </BaseDisclosure>
      <div class="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
        <div class="flex flex-wrap gap-1" role="group" aria-label="按成绩筛选">
          <BaseButton
            v-for="item in counts"
            :key="item.value"
            :variant="filter === item.value ? 'secondary' : 'ghost'"
            size="sm"
            :aria-pressed="filter === item.value"
            @click="filter = item.value"
            >{{ item.label }} {{ item.count }}</BaseButton
          >
        </div>
        <BaseSelect
          v-model="category"
          :options="categories"
          aria-label="筛选题型"
          class="w-40! text-xs!"
        />
      </div>
      <div class="overflow-x-auto">
        <table class="evaluation-table min-w-[760px]">
          <thead>
            <tr>
              <th>题型 / 会话</th>
              <th>原始问题</th>
              <th>执行</th>
              <th>得分</th>
              <th>实际耗时</th>
              <th scope="col" class="text-center!">详情</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!visibleRows.length">
              <td colspan="6" class="text-center! text-muted-foreground">
                当前筛选没有匹配的轮次。
              </td>
            </tr>
            <tr
              v-for="row in visibleRows"
              :key="row.id"
              :class="{ selected: selectedTurnId === row.id }"
            >
              <td class="max-w-48 text-xs [overflow-wrap:anywhere]">
                {{ row.category }} · 第 {{ row.index + 1 }} 轮
                <p class="evaluation-note">{{ row.group.name }}</p>
              </td>
              <td class="max-w-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {{ row.question }}
              </td>
              <td>
                <EvaluationStatusBadge v-if="row.valid && row.turn" :status="row.turn.status" />
                <span v-else class="text-xs text-destructive">{{
                  row.turn === undefined ? "缺记录" : "记录不符"
                }}</span>
              </td>
              <td>
                <BaseBadge
                  v-if="row.valid && row.turn?.status === 'completed'"
                  :variant="
                    row.score === 1
                      ? 'success'
                      : row.score === 0.5
                        ? 'warning'
                        : row.score === 0
                          ? 'destructive'
                          : 'outline'
                  "
                  >{{ row.completePrefix ? scoreText(row.turn) : "前序执行不完整" }}</BaseBadge
                >
                <span v-else>—</span>
              </td>
              <td class="whitespace-nowrap text-xs">
                <template v-if="row.valid && row.turn">
                  {{ turnDuration(row.turn) }}
                  <p class="evaluation-note">{{ runConsumption(run, row.turn).tokens }} Token</p>
                  <p class="evaluation-note">{{ runConsumption(run, row.turn).cost }}</p>
                </template>
                <span v-else>—</span>
              </td>
              <td class="text-center align-middle!">
                <BaseButton
                  v-if="row.valid && row.turn"
                  variant="ghost"
                  size="sm"
                  @click="emit('select', row.id)"
                  >{{ row.turn.status === "completed" ? "查看并复核" : "查看详情" }}</BaseButton
                >
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </section>
</template>
