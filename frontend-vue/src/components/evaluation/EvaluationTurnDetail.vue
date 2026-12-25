<script setup lang="ts">
import { computed, ref, watch } from "vue"
import { X } from "@lucide/vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseRadioGroup from "@/components/ui/BaseRadioGroup.vue"
import EvaluationStatusBadge from "./EvaluationStatusBadge.vue"
import EvaluationTurnEvidence from "./EvaluationTurnEvidence.vue"
import EvaluationScorecard from "./EvaluationScorecard.vue"
import { blankCard, sameCard, canPassReview } from "@/lib/evaluationScoring"
import { evaluationDate, reviewLabel, turnDuration } from "@/lib/evaluation"
import type {
  EvaluationReview,
  EvaluationScorecard as Scorecard,
  EvaluationTurnDetail,
} from "@/types/evaluation"
const props = defineProps<{
  detail: EvaluationTurnDetail | null
  loading: boolean
  error: string
  busy: boolean
  rejudgeDisabled?: boolean
}>()
const emit = defineEmits<{
  close: []
  retry: []
  rejudge: []
  review: [input: Pick<EvaluationReview, "verdict" | "note" | "scorecard" | "simple">]
}>()
const verdict = ref<EvaluationReview["verdict"]>("needs_review")
const verdictOptions: ReadonlyArray<{ value: EvaluationReview["verdict"]; label: string }> = [
  { value: "passed", label: "业务通过" },
  { value: "partial", label: "部分正确" },
  { value: "failed", label: "业务未通过" },
  { value: "needs_review", label: "待复核" },
]
const note = ref("")
const card = ref(blankCard())
const judgment = computed(() => props.detail?.turn.ai_score)
const hasCriteria = computed(
  () => !!(props.detail?.turn.expected.trim() || props.detail?.turn.criteria?.trim()),
)
const reviewOutline = ["取数与口径", "回答完整性", "缺数或澄清", "越界推断", "核对依据", "待核实项"]
  .map((label) => label + "　")
  .join("\n")
const reviewable = computed(() => props.detail?.turn.status === "completed")
const showCard = ref(false)
// 收起评分卡只改变展示，已填分项和历史否决项仍参与校验及保存。
const detailed = computed(
  () => !!props.detail?.turn.review?.scorecard || !sameCard(card.value, blankCard()),
)
const vetoed = computed(() => card.value.vetoes.length > 0)
watch(vetoed, (active) => {
  if (active) verdict.value = "failed"
})
const reviewIssue = computed(() => {
  if (!detailed.value && (!note.value.trim() || note.value.trim() === reviewOutline.trim()))
    return "请填写复核理由。"
  if (vetoed.value && verdict.value !== "failed") return "存在否决项，只能判为业务未通过。"
  if (detailed.value && verdict.value === "passed" && !canPassReview(card.value))
    return "请展开分项复核，完成评分和检查项并核对真实回执。"
  return ""
})
const usage = computed(() => {
  const result = props.detail?.turn.result
  return result && result.status !== "running" ? result.usage : undefined
})
function draftDiffers(review?: EvaluationReview | null) {
  return (
    verdict.value !== (review?.verdict ?? "needs_review") ||
    note.value.trim() !== (review?.note ?? "") ||
    !sameCard(card.value, review?.scorecard ?? blankCard())
  )
}
const dirty = computed(() => draftDiffers(props.detail?.turn.review))
const reviewConflict = ref(false)
const saved = computed(() => Boolean(props.detail?.turn.review) && !dirty.value)
function copyCard(source: Scorecard) {
  return {
    scores: { ...source.scores },
    quality: { ...source.quality },
    vetoes: [...source.vetoes],
  }
}
function resetDraft() {
  const review = props.detail?.turn.review
  reviewConflict.value = false
  verdict.value = review?.verdict ?? "needs_review"
  note.value = review?.note ?? ""
  card.value = review?.scorecard ? copyCard(review.scorecard) : blankCard()
  showCard.value = false
}
// 用刷新前的复核记录判断草稿是否改动，不能把其他窗口的新记录当成本地编辑。
watch(
  [() => props.detail?.turn.id, () => props.detail?.turn.review],
  ([id, review], [previousId, previousReview]) => {
    if (id !== previousId) resetDraft()
    else if (review?.updated_at !== previousReview?.updated_at) {
      if (!draftDiffers(previousReview)) resetDraft()
      else reviewConflict.value = draftDiffers(review)
    }
  },
  { immediate: true, flush: "sync" },
)
defineExpose({ isDirty: () => dirty.value, resetDraft })
const canRejudge = computed(
  () =>
    reviewable.value && hasCriteria.value && !props.busy && !props.rejudgeDisabled && !dirty.value,
)
function rejudge() {
  if (canRejudge.value) emit("rejudge")
}
function save() {
  if (props.busy || !reviewable.value || saved.value || reviewIssue.value || reviewConflict.value)
    return
  emit("review", {
    verdict: verdict.value,
    note: note.value.trim(),
    ...(detailed.value ? { scorecard: copyCard(card.value) } : { simple: true }),
  })
}
</script>
<template>
  <section class="evaluation-panel" aria-label="轮次详情" tabindex="-1">
    <header class="evaluation-panel-header">
      <div>
        <h2>轮次详情</h2>
        <p>结合本批次的预期要求、回答和查询依据核对评分。</p>
      </div>
      <BaseButton variant="ghost" size="icon" aria-label="关闭轮次详情" @click="emit('close')"
        ><X
      /></BaseButton>
    </header>
    <p v-if="loading" role="status" class="p-6 text-sm text-muted-foreground">
      正在读取当前授权范围内的会话结果…
    </p>
    <div v-else-if="error" class="p-5">
      <BaseAlert title="详情读取失败" variant="destructive"
        >{{ error
        }}<BaseButton variant="outline" size="sm" class="mt-3" @click="emit('retry')"
          >重新读取</BaseButton
        ></BaseAlert
      >
    </div>
    <template v-else-if="detail">
      <div class="flex flex-wrap gap-3 border-b px-5 py-3 text-xs">
        <EvaluationStatusBadge :status="detail.turn.status" />
        <span v-if="detail.turn.category" class="min-w-0 [overflow-wrap:anywhere]"
          >题型 · {{ detail.turn.category }}</span
        >
        <span
          >人工复核 ·
          {{ judgment && !detail.turn.review ? "未复核" : reviewLabel(detail.turn) }}</span
        >
        <span>实际耗时 {{ turnDuration(detail.turn) }}</span>
      </div>
      <section
        v-if="reviewable"
        aria-label="AI 评分"
        class="space-y-2 border-b bg-muted/20 px-5 py-4"
      >
        <div class="flex flex-wrap items-center gap-3">
          <h3>AI 评分</h3>
          <BaseBadge
            v-if="judgment && judgment.score !== null"
            :variant="
              judgment.score === 1 ? 'success' : judgment.score === 0 ? 'destructive' : 'warning'
            "
            >{{ judgment.score }} 分 ·
            {{
              judgment.score === 1 ? "通过" : judgment.score === 0 ? "未通过" : "部分正确"
            }}</BaseBadge
          >
          <BaseBadge v-else variant="outline">{{ judgment ? "待复核" : "暂无评分" }}</BaseBadge>
          <span
            v-if="judgment"
            class="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]"
          >
            {{ judgment.model }} · {{ evaluationDate(judgment.updated_at) }}
          </span>
          <BaseButton
            class="ml-auto"
            variant="outline"
            size="sm"
            :disabled="!canRejudge"
            @click="rejudge"
          >
            {{ judgment ? "重新评分" : "AI 评分" }}
          </BaseButton>
        </div>
        <p
          v-if="judgment?.reason"
          class="whitespace-pre-wrap text-sm leading-6 [overflow-wrap:anywhere]"
        >
          {{ judgment.reason }}
        </p>
        <p class="evaluation-note">
          <template v-if="!hasCriteria">本轮未设置预期要求和评分标准，仅支持人工复核。</template>
          <template v-else-if="dirty">请先保存复核，再申请评分。</template>
          <template v-else-if="rejudgeDisabled">当前批次结束后可申请评分。</template>
          <template v-else>评分使用已有回答和本批次的标准，不会重新问数。</template>
          <template v-if="detail.turn.review">统计以人工复核为准。</template>
        </p>
      </section>
      <div class="evaluation-detail-grid">
        <div class="min-w-0 space-y-5 border-r p-5 [overflow-wrap:anywhere]">
          <section>
            <h3>原始问题</h3>
            <p class="mt-2 whitespace-pre-wrap break-words text-sm leading-7">
              {{ detail.turn.question }}
            </p>
          </section>
          <section>
            <h3>人工期望与参考答案</h3>
            <p class="mt-2 whitespace-pre-wrap break-words text-sm leading-7">
              {{ detail.turn.expected || "未填写人工期望，请依据业务目标和真实来源复核。" }}
            </p>
          </section>
          <section v-if="detail.turn.criteria">
            <h3>自定义评分标准</h3>
            <p class="mt-2 whitespace-pre-wrap text-sm leading-7">{{ detail.turn.criteria }}</p>
          </section>
          <section v-if="detail.report_labels">
            <h3>报告回执</h3>
            <dl class="evaluation-metadata mt-3">
              <div>
                <dt>查询执行</dt>
                <dd>{{ detail.report_labels.query }}</dd>
              </div>
              <div>
                <dt>回答交付</dt>
                <dd>{{ detail.report_labels.delivery }}</dd>
              </div>
              <div>
                <dt>解读核对</dt>
                <dd>{{ detail.report_labels.interpretation }}</dd>
              </div>
            </dl>
            <p class="evaluation-note mt-2">模型核对范围仅限数值关系，经营原因仍需人工复核。</p>
          </section>
          <section v-if="detail.turn.result?.error_message">
            <h3>执行说明</h3>
            <p class="mt-2 text-sm leading-6 text-destructive">
              {{ detail.turn.result.error_message }}
            </p>
          </section>
          <p v-if="detail.turn.status === 'skipped'" class="evaluation-note">
            前序轮次未成功，当前追问未执行，不能视作独立问答通过。
          </p>
          <BaseDisclosure class="text-xs" trigger-class="text-muted-foreground">
            <template #trigger>执行身份与实际时序</template>
            <dl class="evaluation-metadata mt-3">
              <div>
                <dt>会话</dt>
                <dd>{{ detail.turn.session_id || "未创建" }}</dd>
              </div>
              <div>
                <dt>请求</dt>
                <dd>{{ detail.turn.request_id || "未发出" }}</dd>
              </div>
              <div>
                <dt>用户条目</dt>
                <dd>{{ detail.turn.result?.user_entry_id || "—" }}</dd>
              </div>
              <div>
                <dt>开始 / 结束</dt>
                <dd>
                  {{ evaluationDate(detail.turn.started_at) }} /
                  {{ evaluationDate(detail.turn.finished_at) }}
                </dd>
              </div>
              <div>
                <dt>运行 / 回答状态</dt>
                <dd>
                  {{ detail.turn.result?.run_status || "—" }} /
                  {{ detail.turn.result?.answer_status || "—" }}
                </dd>
              </div>
              <div>
                <dt>模型 / 工具调用</dt>
                <dd>{{ usage?.model_calls ?? "未记录" }} / {{ usage?.tool_calls ?? "未记录" }}</dd>
              </div>
              <div>
                <dt>问数输入 / 输出 / 总 Token</dt>
                <dd>
                  {{ usage?.input_tokens ?? "未记录" }} / {{ usage?.output_tokens ?? "未记录" }} /
                  {{ usage?.total_tokens ?? "未记录" }}
                  <template v-if="usage?.usage_unknown_calls">
                    · {{ usage.usage_unknown_calls }} 次缺少用量</template
                  >
                </dd>
              </div>
              <div>
                <dt>知识修订</dt>
                <dd>{{ usage?.knowledge_revision ?? "未记录" }}</dd>
              </div>
              <div v-for="(value, key) in detail.turn.result?.timings_ms || {}" :key="key">
                <dt>{{ key }}（毫秒）</dt>
                <dd>{{ Array.isArray(value) ? value.join("、") : (value ?? "未记录") }}</dd>
              </div>
            </dl>
          </BaseDisclosure>
        </div>
        <div class="min-w-0 space-y-5 p-5">
          <EvaluationTurnEvidence :detail="detail" />
        </div>
      </div>
      <form class="space-y-4 border-t bg-muted/15 p-5" @submit.prevent="save">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3>人工复核</h3>
            <p class="evaluation-note">保存后优先采用人工结论。选择待复核会暂时移除本题得分。</p>
          </div>
          <span v-if="detail.turn.review" class="text-xs text-muted-foreground"
            >{{ detail.turn.review.reviewer }} ·
            {{ evaluationDate(detail.turn.review.updated_at) }}</span
          >
        </div>
        <p v-if="detail.turn.status !== 'completed'" class="evaluation-note">
          本轮尚未形成执行完成的结果，不能登记业务通过。
        </p>
        <BaseAlert v-if="reviewConflict" title="复核结果已更新">
          <p>已保留你的草稿，暂不能保存。请先复制需要保留的内容，再载入最新复核。</p>
          <BaseButton variant="outline" size="sm" class="mt-2" :disabled="busy" @click="resetDraft">
            放弃草稿并载入最新复核
          </BaseButton>
        </BaseAlert>
        <BaseDisclosure
          v-if="reviewable"
          v-model:open="showCard"
          class="text-sm"
          content-class="mt-4"
        >
          <template #trigger>分项复核{{ detailed ? "（已启用）" : "（可选）" }}</template>
          <EvaluationScorecard v-model="card" :disabled="busy" />
        </BaseDisclosure>
        <p v-if="vetoed && !showCard" class="text-sm text-destructive">
          存在否决项，只能判为业务未通过。
        </p>
        <BaseRadioGroup
          v-model="verdict"
          :options="verdictOptions.map((v) => ({ ...v, disabled: vetoed && v.value !== 'failed' }))"
          :disabled="busy || detail.turn.status !== 'completed'"
          name="evaluation-verdict"
          aria-label="人工复核结论"
        />
        <BaseButton
          v-if="!note && reviewable"
          variant="ghost"
          size="sm"
          :disabled="busy"
          @click="note = reviewOutline"
          >插入复核要点</BaseButton
        >
        <label class="form-field">
          复核说明{{ detailed ? "" : "（必填）" }}
          <textarea
            v-model="note"
            :required="!detailed"
            class="form-control resize-y py-2 leading-6"
            rows="3"
            maxlength="4000"
            :disabled="busy || detail.turn.status !== 'completed'"
            placeholder="记录取数是否正确、回答是否完整、缺数或澄清是否合理、有无越界推断，以及证据和待核实项"
          />
        </label>
        <div class="flex flex-wrap items-center gap-3">
          <p v-if="dirty && reviewIssue" class="evaluation-note">{{ reviewIssue }}</p>
          <BaseButton
            type="submit"
            :disabled="busy || !reviewable || saved || !!reviewIssue || reviewConflict"
            >保存复核</BaseButton
          ><span v-if="saved" role="status" class="text-xs text-muted-foreground"
            >已记录当前复核</span
          >
          <span v-else-if="dirty && !busy" role="status" class="text-xs text-amber-700"
            >未保存</span
          >
        </div>
      </form>
    </template>
  </section>
</template>
