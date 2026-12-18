<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef } from "vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseCheckbox from "@/components/ui/BaseCheckbox.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import { logRegression, addLogRegression } from "@/lib/agentApi"
import { evaluationApi } from "@/lib/evaluationApi"
import { datasetTurnCount } from "@/lib/evaluation"
import { offlineDataset } from "@/lib/evaluationSelection"
import type { EvaluationDataset } from "@/types/evaluation"

const props = defineProps<{ sessionId: string; roundId: string }>()
const emit = defineEmits<{ close: [] }>()
const preview = shallowRef<Awaited<ReturnType<typeof logRegression>>>()
const datasets = shallowRef<EvaluationDataset[]>([])
const datasetId = ref(""),
  name = ref("日志回归"),
  expected = ref(""),
  start = ref(0)
const checked = ref(false),
  saving = ref(false),
  error = ref(""),
  receipt = ref("")
const existing = computed(() => datasets.value.find((d) => d.id === datasetId.value))
const count = computed(() => (preview.value?.questions.length ?? 0) - start.value)
const tooMany = computed(
  () => count.value + (existing.value ? datasetTurnCount(existing.value) : 0) > 100,
)
const controller = new AbortController()
function close() {
  controller.abort()
  emit("close")
}
onBeforeUnmount(() => controller.abort())
onDeactivated(close)
onMounted(async () => {
  try {
    const [draft, list] = await Promise.all([
      logRegression(props.sessionId, props.roundId, controller.signal),
      evaluationApi.listDatasets(controller.signal),
    ])
    if (controller.signal.aborted) return
    datasets.value = list.filter((d) => !offlineDataset(d))
    preview.value = draft
  } catch (e) {
    if (!controller.signal.aborted)
      error.value = e instanceof Error ? e.message : "读取未完成，请关闭后重试。"
  }
})
async function save() {
  if (!checked.value || saving.value || !preview.value || tooMany.value || receipt.value) return
  saving.value = true
  error.value = ""
  try {
    const target = existing.value
    const result = await addLogRegression(props.sessionId, props.roundId, {
      fingerprint: preview.value.fingerprint,
      start: start.value,
      expected: expected.value.trim(),
      ...(target
        ? { dataset_id: target.id, version: target.version }
        : { name: name.value.trim() }),
    })
    if ((target && result.id !== target.id) || result.version !== (target?.version ?? 0) + 1)
      throw new Error("回执版本不符，请在问题集中核对。")
    receipt.value = (target?.name ?? name.value) + " · v" + result.version
  } catch (e) {
    error.value = e instanceof Error ? e.message : "加入回归集未完成，请在问题集中核对。"
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <BaseModal
    open
    :busy="saving"
    title="加入回归集"
    description="只保存当前账号可查看的脱敏提问。原会话、回答和查询结果不会复制，不会自动发起测评。"
    @update:open="!$event && close()"
  >
    <BaseAlert v-if="error" variant="destructive" title="操作未完成">{{ error }}</BaseAlert>
    <p v-if="receipt" role="status">已加入 {{ receipt }}，<RouterLink class="ml-2 underline" :to="{name:'evaluations',query:{tab:'datasets'}}" @click="close">前往测评中心查看问题集</RouterLink></p>
    <form v-else-if="preview" class="space-y-4" id="log-regression-form" @submit.prevent="save">
      <label class="form-field"
        >保存至<BaseSelect
          v-model="datasetId"
          :disabled="saving"
          aria-label="保存至"
          :options="[
            { value: '', label: '新建回归集' },
            ...datasets.map((d) => ({ value: d.id, label: d.name + ' · v' + d.version })),
          ]"
      /></label>
      <label v-if="!existing" class="form-field"
        >回归集名称<input
          v-model="name"
          :disabled="saving"
          class="form-control"
          maxlength="120"
          required
      /></label>
      <p v-else class="text-xs text-muted-foreground">
        向所选问题集追加一组并生成下一版，已有批次的冻结题目保留。
      </p>
      <label v-if="preview.questions.length > 1" class="form-field"
        >必要前文起点
        <BaseSelect
          v-model="start"
          :disabled="saving"
          @update:model-value="checked = false"
          aria-label="必要前文起点"
          :options="
            preview.questions.map((_, i) => ({ value: i, label: '第 ' + (i + 1) + ' 轮至本轮' }))
          "
        />
      </label>
      <ol class="space-y-2 rounded-lg bg-muted/40 p-3 text-sm">
        <li
          v-for="(question, i) in preview.questions.slice(start)"
          :key="i"
          class="break-words whitespace-pre-wrap"
        >
          第 {{ start + i + 1 }} 轮 · {{ question }}
        </li>
      </ol>
      <label class="form-field"
        >目标轮人工期望（选填）<textarea
          class="form-control py-2"
          v-model="expected"
          maxlength="8000"
          rows="2"
          :disabled="saving"
          @input="checked = false"
        />
      </label>
      <p v-if="tooMany" role="alert" class="text-destructive">追加后超过 100 轮，请另建回归集。</p>
      <label class="flex gap-2 items-center text-sm"
        ><BaseCheckbox
          v-model="checked"
          :disabled="saving"
          aria-label="确认已脱敏"
        />已核对提问和期望，确认不含个人信息、凭据或敏感业务明细。</label
      >
    </form>
    <p v-else-if="!error" role="status">正在复核日志权限并读取脱敏问题…</p>
    <template #footer>
      <BaseButton variant="outline" :disabled="saving" @click="close">{{
        receipt ? "完成" : "关闭"
      }}</BaseButton>
      <BaseButton
        v-if="preview && !receipt"
        form="log-regression-form"
        type="submit"
        :disabled="saving || tooMany || !checked || (!existing && !name.trim())"
        >确认加入 {{ count }} 轮</BaseButton
      >
    </template>
  </BaseModal>
</template>
