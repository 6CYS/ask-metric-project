<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from "vue"
import EvaluationExecutionPanel from "./EvaluationExecutionPanel.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import { datasetTurnCount } from "@/lib/evaluation"
import {
  chooseGroups,
  groupHistory,
  offlineDataset,
  type SelectionFilter,
} from "@/lib/evaluationSelection"
import type { EvaluationRun, EvaluationDataset, RunInput } from "@/types/evaluation"
const props = defineProps<{
  inline?: boolean
  targetIds?: string[]
  open: boolean
  runs?: EvaluationRun[]
  source?: EvaluationRun
  frozen?: boolean
  failedOnly?: boolean
  datasets: EvaluationDataset[]
  initialDatasetId: string
  busy: boolean
  error: string
  blocked: boolean
}>()
const emit = defineEmits<{ "update:open": [value: boolean]; start: [input: RunInput] }>()
const datasetOptions = computed(() =>
  props.datasets.map((item) => ({
    value: item.id,
    label: `${item.name} · v${item.version}`,
  })),
)
const datasetId = ref("")
const name = ref("")
const versionLabel = ref("")
const dataLabel = ref("")
const validationError = ref("")
const errorId = useId()
const runForm = ref<HTMLFormElement | null>(null)
const dataset = computed(() =>
  props.frozen ? props.source?.dataset : props.datasets.find((item) => item.id === datasetId.value),
)
const initialFilter = (): SelectionFilter => ({
  mode: props.failedOnly ? "failed" : props.frozen ? "all" : "sample",
  ability: "",
  difficulty: "",
  scope: "",
  limit: 10,
})
const filter = ref(initialFilter())
const modes = [
  { value: "sample", label: "轮换抽测" },
  { value: "stable", label: "稳定简单题轮换" },
  { value: "failed", label: "仅重测失败题" },
  { value: "deducted", label: "复测通过但扣分题" },
  { value: "all", label: "全部匹配组" },
] as const
const history = computed(() =>
  props.open && dataset.value
    ? groupHistory(
        dataset.value,
        props.source && props.failedOnly ? [props.source] : (props.runs ?? []),
      )
    : [],
)
const facets = (key: "ability" | "difficulty") => [
  { label: "全部", value: "" },
  ...Array.from(new Set(history.value.map((item) => item[key])), (value) => ({
    value,
    label: value,
  })),
]
const selection = computed(() => {
  if (!props.targetIds) return chooseGroups(history.value, filter.value)
  // 与服务端选题规则一致，重放到组内最后一个目标轮次，预览中明确列出前文。
  const targets = new Set(props.targetIds)
  return history.value.flatMap((item) => {
    if (item.offline) return []
    let end = 0
    item.group.turns.forEach((turn, index) => {
      if (targets.has(turn.id)) end = index + 1
    })
    return end ? [{ ...item, turns: item.group.turns.slice(0, end) }] : []
  })
})
const offline = computed(() => !!dataset.value && offlineDataset(dataset.value))
const turnIds = computed(() =>
  offline.value ? [] : selection.value.flatMap((g) => g.turns.map((t) => t.id)),
)
const priceSource = ref(""),
  inputPrice = ref<number | string>(""),
  outputPrice = ref<number | string>("")
const showPrice = computed(
  () => !!priceSource.value.trim() || inputPrice.value !== "" || outputPrice.value !== "",
)
const validPrice = computed(
  () =>
    !!priceSource.value.trim() &&
    [inputPrice.value, outputPrice.value].every(
      (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9,
    ),
)
watch(datasetId, () => {
  filter.value = initialFilter()
})
watch(
  () => props.open,
  (open) => {
    if (!open) return
    datasetId.value = props.initialDatasetId || props.datasets[0]?.id || ""
    filter.value = initialFilter()
    inputPrice.value = outputPrice.value = priceSource.value = ""
    name.value =
      props.targetIds && props.source ? ("定向复测 · " + props.source.name).slice(0, 120) : ""
    versionLabel.value = ""
    dataLabel.value = ""
    validationError.value = ""
  },
  { immediate: true },
)
async function start() {
  if (props.busy || props.blocked) return
  validationError.value = !dataset.value
    ? "请选择问题集。"
    : !name.value.trim()
      ? "请填写批次名称。"
      : name.value.length > 120
        ? "批次名称不能超过 120 字。"
        : versionLabel.value.length > 200
          ? "待测版本说明不能超过 200 字。"
          : dataLabel.value.length > 1000
            ? "数据条件说明不能超过 1000 字。"
            : ""
  if (validationError.value) {
    await nextTick()
    runForm.value?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus()
    return
  }
  if (!dataset.value || !turnIds.value.length) return
  if (showPrice.value && !validPrice.value) {
    validationError.value = "请完整填写单价与计价依据，或全部留空。"
    return
  }
  emit("start", {
    dataset_id: dataset.value.id,
    ...(props.source ? { source_run_id: props.source.id } : {}),
    turn_ids: turnIds.value,
    ...(showPrice.value
      ? {
          pricing: {
            input: Number(inputPrice.value),
            output: Number(outputPrice.value),
            source: priceSource.value.trim(),
          },
        }
      : {}),
    dataset_version: dataset.value.version,
    name: name.value.trim(),
    version_label: versionLabel.value.trim(),
    data_label: dataLabel.value.trim(),
  })
}
</script>
<template>
  <component
    :is="inline ? EvaluationExecutionPanel : BaseModal"
    :open="open"
    :busy="busy"
    size="lg"
    title="发起测评"
    description="组内串行追问，组间创建新会话。每次发起都会生成新批次和新会话。"
    @update:open="emit('update:open', $event)"
  >
    <form
      id="evaluation-run-form"
      ref="runForm"
      class="space-y-4"
      novalidate
      @submit.prevent="start"
    >
      <BaseAlert
        v-if="validationError || error"
        :id="errorId"
        title="批次未能发起"
        variant="destructive"
        >{{ validationError || error }}</BaseAlert
      >
      <BaseAlert v-if="blocked" title="已有执行中的批次"
        >请等待当前批次结束，或先停止当前批次。</BaseAlert
      >
      <p v-if="frozen" class="text-sm font-medium">
        {{
          source
            ? "按原批次冻结题目重测 · " + source.name + " / " + source.dataset.name
            : "原批次已不可用，请重新选择"
        }}
      </p>
      <label v-else class="form-field"
        >问题集<BaseSelect
          name="datasetId"
          v-model="datasetId"
          :options="datasetOptions"
          :disabled="busy"
          placeholder="选择问题集"
          aria-label="问题集"
          :aria-invalid="Boolean(validationError && !dataset)"
          :aria-describedby="validationError ? errorId : undefined"
          required
      /></label>
      <p v-if="dataset" class="evaluation-note">
        冻结 v{{ dataset.version }} · {{ dataset.groups.length }} 组 ·
        {{ datasetTurnCount(dataset) }} 轮；当前编辑中的未保存修改不会进入本次测评。
      </p>
      <BaseAlert v-if="offline" title="仅限离线">此问题集不可发起真实问数。</BaseAlert>
      <template v-else-if="dataset">
        <p v-if="targetIds" class="evaluation-note">
          已选择 {{ targetIds.length }} 轮，另含
          {{ turnIds.length - targetIds.length }} 轮必要前文。
          仅重放这些问题，将生成独立批次并保留原成绩。
        </p>
        <div v-else class="grid gap-3 sm:grid-cols-3">
          <label class="form-field"
            >测评范围<BaseSelect
              v-model="filter.mode"
              :options="modes"
              :disabled="busy"
              aria-label="测评范围"
          /></label>
          <label class="form-field"
            >能力分类<BaseSelect
              v-model="filter.ability"
              :options="facets('ability')"
              :disabled="busy"
              aria-label="能力分类"
          /></label>
          <label class="form-field"
            >难度<BaseSelect
              v-model="filter.difficulty"
              :options="facets('difficulty')"
              :disabled="busy"
              aria-label="难度"
          /></label>
          <label class="form-field sm:col-span-2"
            >改动范围<input
              class="form-control"
              v-model="filter.scope"
              :disabled="busy"
              placeholder="按能力、主题或题号匹配，多个词用空格分隔"
          /></label>
          <label v-if="filter.mode === 'sample' || filter.mode === 'stable'" class="form-field"
            >最多轮数<input
              class="form-control"
              type="number"
              min="1"
              max="100"
              step="1"
              v-model.number="filter.limit"
              :disabled="busy"
          /></label>
        </div>
        <p class="evaluation-note" v-if="filter.mode === 'failed'">
          {{
            failedOnly ? "本批次" : "同题集最近已确认的"
          }}半分、零分和执行失败自动归集，仅带至最后一道失败题的连续前文。待复核不抵消旧失败。
        </p>
        <p class="evaluation-note" v-else-if="filter.mode === 'deducted'">
          仅选已复核通过且综合评分未满分的题目，保留连续前文。
        </p>
        <p class="evaluation-note" v-else-if="filter.mode !== 'all'">
          优先抽取未执行或最久未执行的完整组。简单题连续两次整组复核通过且无已记录失分计为稳定。
        </p>
        <p v-if="history.some((g) => g.offline)" class="evaluation-note">已排除仅限离线的会话组。</p>
        <details class="rounded-md border p-3 text-sm">
          <summary class="cursor-pointer" aria-live="polite">
            将执行 {{ selection.length }} 组 · {{ turnIds.length }} 轮 · 查看题目和前文
          </summary>
          <div v-for="g in selection" :key="g.group.id" class="mt-3 space-y-1">
            <strong>{{ g.group.name }}</strong>
            <p v-for="t in g.turns" :key="t.id" class="break-words text-xs">
              {{ t.id }} · {{ t.question }}
              {{
                g.failures.includes(t.id)
                  ? "（失分或执行失败）"
                  : g.deducted.includes(t.id)
                    ? "（通过但扣分）"
                    : ""
              }}
            </p>
          </div>
        </details>
        <p v-if="!turnIds.length" role="status" class="evaluation-note">
          没有匹配的完整组，请调整筛选或抽测轮数。
        </p>
      </template>
      <label class="form-field"
        >批次名称<input
          v-model="name"
          class="form-control"
          maxlength="120"
          :aria-invalid="Boolean(validationError && (!name.trim() || name.length > 120))"
          :aria-describedby="validationError ? errorId : undefined"
          required
          :disabled="busy"
      /></label>
      <label class="form-field"
        >待测版本说明<input
          v-model="versionLabel"
          class="form-control"
          maxlength="200"
          :aria-invalid="Boolean(validationError && versionLabel.length > 200)"
          :aria-describedby="validationError ? errorId : undefined"
          :disabled="busy"
          placeholder="人工登记当前待测版本或改动说明（选填）"
      /></label>
      <label class="form-field"
        >数据条件说明<textarea
          v-model="dataLabel"
          class="form-control resize-y py-2 leading-6"
          rows="2"
          maxlength="1000"
          :aria-invalid="Boolean(validationError && dataLabel.length > 1000)"
          :aria-describedby="validationError ? errorId : undefined"
          :disabled="busy"
          placeholder="人工登记测试期间、数据环境等条件（选填）"
        />
      </label>
      <details class="text-sm">
        <summary class="cursor-pointer">成本估算（可选） · 未登记计价依据时显示未知</summary>
        <div class="grid gap-3 sm:grid-cols-2 mt-3">
          <label class="form-field"
            >综合输入单价（含缓存）<input
              class="form-control"
              type="number"
              min="0"
              step="any"
              v-model.number="inputPrice"
              :disabled="busy"
              placeholder="元 / 百万 Token"
          /></label>
          <label class="form-field"
            >输出单价<input
              class="form-control"
              type="number"
              min="0"
              step="any"
              v-model.number="outputPrice"
              :disabled="busy"
              placeholder="元 / 百万 Token"
          /></label>
          <label class="form-field sm:col-span-2"
            >计价依据<input
              class="form-control"
              v-model="priceSource"
              :disabled="busy"
              maxlength="160"
              placeholder="模型、有效日期和合同或费率来源，不填凭据"
          /></label>
        </div>
      </details>
      <p class="evaluation-note">
        数据条件是人工说明，不是数据库快照。使用当前登录账号及服务当前模型配置，批次会记录实际模型和配置摘要。
      </p>
      <p class="evaluation-note">
        本次将访问真实问数链路并消耗模型资源。逐轮自动进行 AI
        评分，依据不足或评分失败的回答标为待复核。
      </p>
    </form>
    <template #footer
      ><BaseButton
        v-if="!inline"
        variant="outline"
        :disabled="busy"
        @click="emit('update:open', false)"
        >取消</BaseButton
      ><BaseButton
        type="submit"
        form="evaluation-run-form"
        :disabled="busy || blocked || !dataset || !name.trim() || !turnIds.length"
        >{{ busy ? "正在发起…" : "开始测评" }}</BaseButton
      ></template
    >
  </component>
</template>
