<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, watch } from "vue"
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router"
import { ClipboardCheck, Plus } from "@lucide/vue"
import AppShell from "@/components/AppShell.vue"
import PageHeader from "@/components/PageHeader.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue"
import EvaluationDatasetPanel from "@/components/evaluation/EvaluationDatasetPanel.vue"
import EvaluationRunDialog from "@/components/evaluation/EvaluationRunDialog.vue"
import EvaluationRunList from "@/components/evaluation/EvaluationRunList.vue"
import EvaluationRunPanel from "@/components/evaluation/EvaluationRunPanel.vue"
import EvaluationTurnDetail from "@/components/evaluation/EvaluationTurnDetail.vue"
import EvaluationComparison from "@/components/evaluation/EvaluationComparison.vue"
import { useEvaluation } from "@/composables/useEvaluation"
import { evaluationSummary, isActiveRun } from "@/lib/evaluation"
import type {
  DatasetInput,
  EvaluationDataset,
  EvaluationReview,
  EvaluationRun,
  RunInput,
} from "@/types/evaluation"
import "@/components/evaluation/evaluation.css"

const route = useRoute()
const router = useRouter()
const state = useEvaluation()
const {
  datasets,
  runs,
  selectedRun,
  detail,
  selectedRunId,
  selectedTurnId,
  loading,
  runLoading,
  detailLoading,
  busy,
  hasLoaded,
  loadError,
  runError,
  detailError,
  actionError,
  activeRun,
} = state
const tabs = [
  { id: "datasets", label: "测评集" },
  { id: "execute", label: "执行测评" },
  { id: "runs", label: "测评结果" },
]
const currentTab = computed(() =>
  tabs.some((tab) => tab.id === route.query.tab) ? String(route.query.tab) : "runs",
)
const compare = computed(() => route.query.tab === "compare")
const runDialogOpen = ref(false)
const targetIds = ref<string[]>()
const executionPage = computed(() => currentTab.value === "execute" && hasLoaded.value)
const executionProgress = computed(() => {
  const turns = activeRun.value?.turns ?? []
  return {
    total: turns.length,
    finished: turns.filter((turn) => !["pending", "running"].includes(turn.status)).length,
    scored: activeRun.value ? evaluationSummary(activeRun.value).scored : 0,
    current: turns.find((turn) => turn.status === "running"),
  }
})
type PendingLeave = { message: string; resolve: (allow: boolean) => void }
const pendingLeave = ref<PendingLeave | null>(null)
const pendingCancelRun = ref<EvaluationRun | null>(null)
const stoppingRun = ref(false)
type PendingDelete =
  | { kind: "dataset"; value: EvaluationDataset; dirty: boolean }
  | { kind: "run"; value: EvaluationRun; dirty: boolean }
const pendingDelete = ref<PendingDelete | null>(null)
const deleting = ref(false)
const activationKey = ref(0)
const initialDatasetId = ref("")
const frozenSource = ref("")
const failedOnly=ref(false)
const sourceRun=computed(()=>runs.value.find(r=>r.id===frozenSource.value && r.status!=="deleting"))
const reviewEditor = ref<{ isDirty(): boolean; resetDraft(): void } | null>(null)
const datasetEditor = ref<{
  saved(dataset: EvaluationDataset): void
  deleted(id: string): Promise<void>
  isDirty(): boolean
} | null>(null)
let active = false
let locationSequence = 0
let locationRequest: { key: string; promise: Promise<void> } | null = null

function reportError(reason: unknown) {
  actionError.value = reason instanceof Error ? reason.message : "操作未完成，请重试。"
}
async function navigate(query: Record<string, string | undefined>) {
  try {
    const failure = await router.replace({
      name: "evaluations",
      query: { ...route.query, ...query },
    })
    return !failure
  } catch (reason) {
    reportError(reason)
    return false
  }
}
function changeTab(tab: string) {
  if ((tab === currentTab.value && !compare.value) || pendingLeave.value) return
  navigate({ tab }).catch(reportError)
}
function resolveLeave(leave: boolean) {
  const pending = pendingLeave.value
  pendingLeave.value = null
  pending?.resolve(leave)
}
function closeLeaveConfirmation() {
  resolveLeave(false)
}
function confirmLeave() {
  resolveLeave(true)
}
function confirmDraft(destination: string) {
  const dataset = datasetEditor.value?.isDirty()
  if (!dataset && !reviewEditor.value?.isDirty()) return true
  if (busy.value) return false
  closeLeaveConfirmation()
  return new Promise<boolean>((resolve) => {
    pendingLeave.value = {
      message: `${dataset ? "问题集" : "人工复核"}尚未保存，确认${destination}？`,
      resolve,
    }
  })
}
async function applyLocation() {
  if (!active || route.name !== "evaluations") return
  const requested = typeof route.query.run === "string" ? route.query.run : selectedRunId.value
  const turn = typeof route.query.turn === "string" ? route.query.turn : ""
  const key = JSON.stringify([requested, turn])
  if (locationRequest?.key === key) return locationRequest.promise
  const sequence = ++locationSequence
  const promise = (async () => {
    if (requested && (selectedRunId.value !== requested || !selectedRun.value))
      await state.selectRun(requested)
    if (sequence !== locationSequence) return
    if (turn && selectedRun.value?.id === requested && selectedTurnId.value !== turn)
      await state.selectTurn(requested, turn)
    else if (!turn && selectedTurnId.value) state.clearDetail()
  })()
  locationRequest = { key, promise }
  try {
    await promise
  } finally {
    if (locationRequest?.promise === promise) locationRequest = null
  }
}
watch(
  () => [route.name, route.query.run, route.query.turn],
  () => {
    applyLocation().catch(reportError)
  },
)
onActivated(() => {
  active = true
  ++activationKey.value
  state.activate().then(applyLocation).catch(reportError)
})
onDeactivated(() => {
  active = false
  runDialogOpen.value = false
  closeLeaveConfirmation()
  pendingCancelRun.value = null
  pendingDelete.value = null
  ++locationSequence
  state.deactivate()
})
onBeforeUnmount(closeLeaveConfirmation)
onBeforeRouteLeave(() => confirmDraft("离开测评中心"))
// 切换分区、批次、轮次或关闭详情都会复用当前路由，统一在地址变化前确认。
onBeforeRouteUpdate((to, from) => {
  if (
    to.query.tab !== from.query.tab ||
    (currentTab.value === "runs" &&
      (to.query.run !== from.query.run || to.query.turn !== from.query.turn))
  )
    return confirmDraft("离开编辑区")
  return true
})

async function openRun(
  dataset?: EvaluationDataset,
  source?: EvaluationRun,
  failures = false,
  ids?: string[],
) {
  if (busy.value || pendingLeave.value || !(await confirmDraft("放弃修改并发起测评"))) return
  // 创建批次先切换本地详情再更新路由，必须在打开对话框前处理原草稿。
  if (datasetEditor.value?.isDirty()) ++activationKey.value
  if (reviewEditor.value?.isDirty()) reviewEditor.value.resetDraft()
  targetIds.value=ids
  frozenSource.value=source?.id??""
  failedOnly.value=failures
  initialDatasetId.value = source?.dataset.id ?? dataset?.id ?? selectedRun.value?.dataset.id ?? ""
  actionError.value = ""
  runDialogOpen.value = true
}
async function saveDataset(input: DatasetInput, existing?: EvaluationDataset) {
  const editor = datasetEditor.value
  const saved = await state.saveDataset(input, existing)
  if (saved && editor === datasetEditor.value) editor?.saved(saved)
}
function requestDeleteDataset(dataset: EvaluationDataset) {
  if (busy.value || deleting.value || pendingDelete.value) return
  actionError.value = ""
  pendingDelete.value = {
    kind: "dataset",
    value: dataset,
    dirty: datasetEditor.value?.isDirty() ?? false,
  }
}
function requestDeleteRun(run: EvaluationRun) {
  if (busy.value || deleting.value || pendingDelete.value || isActiveRun(run)) return
  actionError.value = ""
  pendingDelete.value = {
    kind: "run",
    value: run,
    dirty: selectedRunId.value === run.id && Boolean(reviewEditor.value?.isDirty()),
  }
}
function closeDelete() {
  if (!busy.value && !deleting.value) pendingDelete.value = null
}
async function confirmDelete() {
  const pending = pendingDelete.value
  if (!pending || busy.value || deleting.value) return
  deleting.value = true
  try {
    const removed =
      pending.kind === "dataset"
        ? await state.deleteDataset(pending.value)
        : await state.deleteRun(pending.value)
    if (!removed || pendingDelete.value !== pending) return
    pendingDelete.value = null
    if (pending.kind === "dataset") await datasetEditor.value?.deleted(pending.value.id)
    else {
      if (route.query.run === pending.value.id) await navigate({ run: undefined, turn: undefined })
      await nextTick()
      if (typeof document !== "undefined")
        document
          .querySelector<HTMLElement>('[aria-label="测评批次列表"]')
          ?.focus({ preventScroll: true })
    }
  } catch (reason) {
    reportError(reason)
  } finally {
    deleting.value = false
  }
}
async function startRun(input: RunInput) {
  const created = await state.createRun(input)
  if (!created) return
  runDialogOpen.value = false
  await navigate({ tab: "runs", run: created.id, turn: undefined })
}
async function selectRun(id: string) {
  if (await navigate({ tab: "runs", run: id, turn: undefined })) await applyLocation()
}
async function selectTurn(id: string) {
  if (!selectedRun.value) return
  if (!(await navigate({ run: selectedRun.value.id, turn: id }))) return
  await applyLocation()
  await nextTick()
  document.querySelector<HTMLElement>('[aria-label="轮次详情"]')?.focus({ preventScroll: true })
  document
    .querySelector('[aria-label="轮次详情"]')
    ?.scrollIntoView({ block: "start", behavior: "smooth" })
}
async function comparisonDetail(runId: string, turnId: string) {
  if (await navigate({ tab: "runs", run: runId, turn: turnId })) await applyLocation()
}
function cancelRun(run: EvaluationRun) {
  if (busy.value || stoppingRun.value || pendingCancelRun.value) return
  actionError.value = ""
  pendingCancelRun.value = run
}
function closeCancelRun() {
  if (!busy.value && !stoppingRun.value) pendingCancelRun.value = null
}
async function confirmCancelRun() {
  const run = pendingCancelRun.value
  if (!run || busy.value || stoppingRun.value) return
  stoppingRun.value = true
  try {
    const stopped = await state.cancelRun(run)
    if (stopped) pendingCancelRun.value = null
  } catch (reason) {
    reportError(reason)
  } finally {
    stoppingRun.value = false
  }
}
async function review(input: Pick<EvaluationReview, "verdict" | "note" | "scorecard" | "simple">) {
  if (selectedRun.value && detail.value)
    await state.saveReview(selectedRun.value.id, detail.value.turn.id, input)
}
function closeDetail() {
  navigate({ turn: undefined }).catch(reportError)
}
function retryDetail() {
  if (selectedRun.value && selectedTurnId.value)
    state.selectTurn(selectedRun.value.id, selectedTurnId.value).catch(reportError)
}
</script>

<template>
  <AppShell>
    <div class="evaluation-center space-y-5">
      <PageHeader
        title="测评中心"
        :refreshing="loading"
        :refresh-disabled="busy"
        @refresh="state.refresh()"
      >
        <nav class="workspace-tabs" aria-label="测评中心分区">
          <button
            v-for="tab in tabs"
            :key="tab.id"
            type="button"
            :aria-current="currentTab === tab.id ? 'page' : undefined"
            @click="changeTab(tab.id)"
          >
            {{ tab.label }}
          </button>
        </nav>

        <template v-if="currentTab !== 'execute'" #primary>
          <BaseButton
            :disabled="!hasLoaded || !datasets.length || busy || Boolean(activeRun)"
            @click="openRun()"
            ><Plus />发起测评</BaseButton
          >
        </template>
      </PageHeader>
      <BaseAlert
        v-if="loadError"
        :title="hasLoaded ? '刷新未完成，保留上次读取结果' : '测评中心加载失败'"
        variant="destructive"
        >{{ loadError
        }}<BaseButton variant="outline" size="sm" class="ml-3" @click="state.refresh()"
          >重试</BaseButton
        ></BaseAlert
      >
      <BaseAlert
        v-if="
          actionError && !executionPage && !runDialogOpen && !pendingCancelRun && !pendingDelete
        "
        title="操作未完成"
        variant="destructive"
        >{{ actionError }}</BaseAlert
      >
      <div v-if="activeRun && !executionPage" class="evaluation-active-notice" role="status">
        <ClipboardCheck class="size-4 shrink-0" /><span
          >“{{ activeRun.name }}”{{
            activeRun.status === "cancelling" ? "正在停止" : "正在执行"
          }}</span
        ><BaseButton variant="link" size="sm" @click="selectRun(activeRun.id)">查看批次</BaseButton>
      </div>

      <template v-if="!hasLoaded">
        <div v-if="loading" class="evaluation-panel evaluation-empty" role="status">
          <h2>正在加载测评中心…</h2>
        </div>
      </template>
      <EvaluationDatasetPanel
        v-else-if="currentTab === 'datasets'"
        ref="datasetEditor"
        :key="activationKey"
        :datasets="datasets"
        :busy="busy"
        @save="saveDataset"
        @run="openRun"
        @delete="requestDeleteDataset"
      />
      <template v-else-if="executionPage">
        <section
          v-if="activeRun"
          class="evaluation-panel mx-auto max-w-4xl p-5 space-y-4"
          aria-live="polite"
        >
          <h2 class="break-words">
            {{ activeRun.name }} ·
            {{ activeRun.status === "cancelling" ? "正在停止" : "测评进行中" }}
          </h2>
          <progress
            class="w-full accent-primary"
            aria-label="测评执行进度"
            :value="executionProgress.finished"
            :max="executionProgress.total"
          />
          <p class="text-sm">
            已结束 {{ executionProgress.finished }}/{{ executionProgress.total }} 轮 · 已评分
            {{ executionProgress.scored }} 轮
          </p>
          <p v-if="executionProgress.current" class="evaluation-note break-words">
            {{ executionProgress.current.question }}
          </p>
          <div class="flex gap-2">
            <BaseButton @click="selectRun(activeRun.id)">查看批次</BaseButton>
            <BaseButton variant="outline" :disabled="busy" @click="cancelRun(activeRun)"
              >停止测评</BaseButton
            >
          </div>
        </section>
        <div v-else-if="!datasets.length" class="evaluation-panel evaluation-empty">
          <h2>还没有测评集</h2>
          <BaseButton @click="changeTab('datasets')">创建或导入测评集</BaseButton>
        </div>
      </template>
      <template v-else>
        <div class="flex gap-2" aria-label="测评结果视图" role="group">
          <BaseButton
            :variant="compare ? 'outline' : 'default'"
            size="sm"
            :aria-pressed="!compare"
            @click="changeTab('runs')"
            >批次成绩</BaseButton
          >
          <BaseButton
            :variant="compare ? 'default' : 'outline'"
            size="sm"
            :aria-pressed="compare"
            @click="changeTab('compare')"
            >批次对比</BaseButton
          >
        </div>
        <EvaluationComparison v-if="compare" :runs="runs" @detail="comparisonDetail" />
        <template v-else>
        <EvaluationRunList
          :runs="runs"
          :selected-id="selectedRunId"
          :busy="busy"
          @select="selectRun"
          @cancel="cancelRun"
          @delete="requestDeleteRun"
        />
        <p v-if="runLoading" role="status" class="evaluation-note p-4">正在加载批次…</p>
        <BaseAlert v-else-if="runError" title="批次读取失败" variant="destructive"
          >{{ runError
          }}<BaseButton
            variant="outline"
            size="sm"
            class="ml-3"
            @click="state.selectRun(selectedRunId)"
            >重新读取</BaseButton
          ></BaseAlert
        >
        <EvaluationRunPanel
          v-else-if="selectedRun"
          :run="selectedRun"
          :selected-turn-id="selectedTurnId"
          :busy="busy"
          @select="selectTurn"
          @cancel="cancelRun(selectedRun)"
          @rerun="openRun(undefined,selectedRun??undefined,$event)"
          @resume="openRun(undefined,selectedRun??undefined,false,$event)"
          @delete="requestDeleteRun(selectedRun)"
        />
        <EvaluationTurnDetail
          v-if="selectedTurnId"
          ref="reviewEditor"
          :key="selectedRunId"
          :detail="detail"
          :loading="detailLoading"
          :error="detailError"
          :busy="busy"
          @close="closeDetail"
          @retry="retryDetail"
          :rejudge-disabled="Boolean(activeRun)"
          @rejudge="state.rejudgeTurn()"
          @review="review"
        />
        <div v-if="selectedRun && detail && detail.turn.status === 'completed' && !activeRun" class="flex justify-end">
          <BaseButton variant="outline" :disabled="busy" @click="openRun(undefined, selectedRun ?? undefined, false, detail ? [detail.turn.id] : undefined)">带前文重测本题</BaseButton>
        </div>
        </template>
      </template>
      <ConfirmDialog
        :open="Boolean(pendingLeave)"
        title="放弃未保存修改"
        confirm-label="放弃修改并离开"
        variant="default"
        @update:open="closeLeaveConfirmation"
        @confirm="confirmLeave"
      >
        {{ pendingLeave?.message }}
      </ConfirmDialog>
      <ConfirmDialog
        :open="Boolean(pendingDelete)"
        :title="pendingDelete?.kind === 'dataset' ? '删除问题集' : '删除测评批次'"
        :busy="busy || deleting"
        @update:open="closeDelete"
        @confirm="confirmDelete"
      >
        <p v-if="pendingDelete?.kind === 'dataset'">
          确认删除“{{ pendingDelete.value.name }}”？已有测评批次及其题目快照、结果会保留。
          删除后不能恢复原问题集，已有批次仍可按冻结题目重测。
        </p>
        <p v-else>
          确认删除“{{
            pendingDelete?.value.name
          }}”？将删除本批次的结果、人工复核和专属测评会话，无法恢复。
          问题集、其他批次和普通聊天会保留。
        </p>
        <p v-if="pendingDelete?.dirty" class="mt-2">当前未保存的修改也会丢弃。</p>
        <BaseAlert v-if="actionError" title="删除未完成" variant="destructive" class="mt-3">{{
          actionError
        }}</BaseAlert>
      </ConfirmDialog>
      <ConfirmDialog
        :open="Boolean(pendingCancelRun)"
        title="停止测评批次"
        confirm-label="确认停止"
        busy-label="正在停止…"
        :busy="busy || stoppingRun"
        @update:open="closeCancelRun"
        @confirm="confirmCancelRun"
      >
        <p>停止“{{ pendingCancelRun?.name }}”？已保存结果会保留；停止后不会自动重跑剩余问题。</p>
        <BaseAlert v-if="actionError" title="停止未完成" variant="destructive" class="mt-3">{{
          actionError
        }}</BaseAlert>
      </ConfirmDialog>
      <EvaluationRunDialog
        v-if="runDialogOpen || (executionPage && !activeRun && datasets.length)"
        :key="executionPage ? 'inline' : 'dialog'"
        :inline="executionPage"
        :open="runDialogOpen || executionPage"
        @update:open="runDialogOpen = $event"
        :datasets="datasets"
        :initial-dataset-id="executionPage ? '' : initialDatasetId"
        :runs="runs"
        :source="executionPage ? undefined : sourceRun"
        :target-ids="executionPage ? undefined : targetIds"
        :frozen="!executionPage && !!frozenSource"
        :failed-only="!executionPage && failedOnly"
        :busy="busy"
        :error="actionError"
        :blocked="Boolean(activeRun)"
        @start="startRun"
      />
    </div>
  </AppShell>
</template>
