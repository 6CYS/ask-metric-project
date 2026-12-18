<script setup lang="ts">
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
} from "vue"
import { ChevronRight, LoaderCircle, Pencil, Plus, RefreshCw, Trash2 } from "@lucide/vue"
import ListPagination from "@/components/ListPagination.vue"
import MetricRelationTransfer from "@/components/metrics/MetricRelationTransfer.vue"
import MetricRelationEditor from "@/components/metrics/MetricRelationEditor.vue"
import MetricRelationshipGraph from "@/components/metrics/MetricRelationshipGraph.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseSwitch from "@/components/ui/BaseSwitch.vue"
import { ApiError, deleteMetricRelationship, listApprovedRelationships, listMetricRelationships } from "@/lib/api"
import { metricNeighborhood, relationLabels, relationStatusLabel } from "@/lib/metricRelationships"
import { baseLabel, catalogKind } from "@/lib/metricCatalog"
import type { MetricItem } from "@/types/api"
import type {
  MetricRelation,
  MetricRelationFields,
  MetricRelationList,
  MetricRelationWriteResult,
} from "@/types/metricRelationships"

const props = defineProps<{ metrics: MetricItem[]; selectedCode: string; readOnly?: boolean }>()
const emit = defineEmits<{
  select: [code: string]
  busy: [busy: boolean]
  loaded: [result: MetricRelationList]
}>()
const items = ref<MetricRelation[]>([])
const revision = ref("")
const loaded = ref(false)
const loading = ref(false)
const error = ref("")
const savedNotice = ref("")
const showRetired = ref(false)
const maintenanceOpen = ref(false)
const editing = ref<MetricRelation | null>(null)
const transferBusy = ref(false)
const initial = ref<MetricRelationFields | null>(null)
const editorOpen = ref(false)
const editorBusy = ref(false)
const deleting = ref<MetricRelation | null>(null)
const deletingBusy = ref(false)
const deleteError = ref("")
const deleteConflict = ref(false)
const page = ref(1)
const pageSize = 8
let loadSequence = 0
let needsRefresh = false
let active = true
const byCode = computed(() => new Map(props.metrics.map((metric) => [metric.metric_code, metric])))
const selected = computed(() => byCode.value.get(props.selectedCode))
const neighborhood = computed(() =>
  metricNeighborhood(props.selectedCode, items.value, showRetired.value),
)
const hasRetired = computed(() =>
  items.value.some(
    (item) =>
      item.status === "retired" &&
      (item.parent === props.selectedCode || item.children.includes(props.selectedCode)),
  ),
)
const pages = computed(() => Math.max(1, Math.ceil(neighborhood.value.relations.length / pageSize)))
const visibleRelations = computed(() =>
  neighborhood.value.relations.slice((page.value - 1) * pageSize, page.value * pageSize),
)
const busy = computed(
  () =>
    transferBusy.value ||
    editorOpen.value ||
    editorBusy.value ||
    Boolean(deleting.value) ||
    deletingBusy.value,
)
function name(code: string) {
  const metric = byCode.value.get(code)
  return metric && catalogKind(metric) === "基础指标"
    ? baseLabel(metric)
    : metric?.metric_name || code
}
function choose(code: string) {
  if (!busy.value && code !== props.selectedCode && byCode.value.has(code)) emit("select", code)
}
async function refresh() {
  if (!active || busy.value) return
  const sequence = ++loadSequence
  loading.value = true
  error.value = ""
  try {
    if (props.readOnly) {
      const result = await listApprovedRelationships()
      if (sequence !== loadSequence) return
      items.value = result.items.map(item => ({ ...item, source: "", editable: false }))
      loaded.value = true
      return
    }
    const result = await listMetricRelationships()
    if (sequence !== loadSequence) return
    loaded.value = true
    items.value = result.items
    revision.value = result.revision
    emit("loaded", result)
  } catch (cause) {
    if (sequence === loadSequence)
      error.value = cause instanceof Error ? cause.message : "指标关系读取失败。"
  } finally {
    if (sequence === loadSequence) loading.value = false
  }
}

function openEditor(item: MetricRelation | null, fields: MetricRelationFields | null = null) {
  if (busy.value || loading.value || !revision.value || (item && !item.editable)) return
  savedNotice.value = ""
  initial.value = fields
  editing.value = item
  editorOpen.value = true
}
function confirmDelete(item: MetricRelation) {
  if (busy.value || loading.value || !item.editable) return
  savedNotice.value = ""
  deleting.value = item
  deleteError.value = ""
  deleteConflict.value = false
}
async function saved(result: MetricRelationWriteResult) {
  ++loadSequence
  loading.value = false
  const { item } = result
  const index = items.value.findIndex((entry) => entry.id === item.id)
  if (index === -1) items.value.push(item)
  else items.value.splice(index, 1, item)
  revision.value = result.revision
  savedNotice.value = `${name(item.parent)}的${relationLabels[item.kind]}关系已保存，${relationStatusLabel(item)}。`
  if (initial.value)
    savedNotice.value += "继续导入其余变更时，请重新导出最新关系并核对。业务下钻表可直接重新预览。"
  if (item.parent === props.selectedCode || item.children.includes(props.selectedCode)) {
    maintenanceOpen.value = true
    if (item.status === "retired") showRetired.value = true
  }
  // 编辑器解除保存锁后重读完整关系集，分页定位以服务端顺序为准。
  await nextTick()
  await refresh()
  const position = neighborhood.value.relations.findIndex((entry) => entry.id === item.id)
  if (position >= 0) page.value = Math.floor(position / pageSize) + 1
}

async function remove() {
  const item = deleting.value
  if (!item || deletingBusy.value || deleteConflict.value) return
  deletingBusy.value = true
  deleteError.value = ""
  let removed = false
  try {
    const result = await deleteMetricRelationship(item.id, revision.value)
    if (!active) return
    ++loadSequence
    loading.value = false
    revision.value = result.revision
    items.value = items.value.filter((entry) => entry.id !== item.id)
    deleting.value = null
    removed = true
  } catch (cause) {
    if (!active) return
    deleteConflict.value = cause instanceof ApiError && cause.status === 409
    deleteError.value = deleteConflict.value
      ? "关系已被其他人修改，请关闭并刷新后确认要删除的内容。"
      : cause instanceof Error
        ? cause.message
        : "删除失败，请稍后重试。"
  } finally {
    deletingBusy.value = false
  }
  if (removed) await refresh()
}

async function refreshAfterDeleteConflict() {
  deleting.value = null
  await refresh()
}

watch(busy, (value) => emit("busy", value), { immediate: true, flush: "sync" })
watch(
  () => props.selectedCode,
  () => {
    page.value = 1
    savedNotice.value = ""
  },
)
watch(pages, (total) => {
  page.value = Math.min(page.value, total)
})
onMounted(refresh)
onDeactivated(() => {
  needsRefresh = true
})
onActivated(async () => {
  if (!needsRefresh) return
  needsRefresh = false
  await refresh()
})
onBeforeUnmount(() => {
  active = false
  ++loadSequence
  emit("busy", false)
})
defineExpose({ refresh })
</script>

<template>
  <section class="min-w-0 space-y-3" aria-label="当前指标关系">
    <p v-if="savedNotice" role="status" class="text-sm">{{ savedNotice }}</p>
    <BaseAlert
      v-if="error"
      :title="loaded ? '关系刷新失败，保留当前内容' : '关系读取失败'"
      variant="destructive"
    >
      {{ error }}
      <BaseButton
        class="mt-3"
        size="sm"
        variant="outline"
        :disabled="loading || busy"
        @click="refresh"
      >
        <RefreshCw :class="loading && 'animate-spin'" />重试
      </BaseButton>
    </BaseAlert>
    <p
      v-if="loading && !loaded"
      class="py-8 text-center text-sm text-muted-foreground"
      role="status"
    >
      正在读取指标关系…
    </p>
    <template v-else-if="selected && loaded">
      <MetricRelationshipGraph
        :selected="selectedCode"
        :metrics="metrics"
        :relations="items"
        @select="choose"
      />
      <div v-if="!readOnly" class="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
        <h3>
          <button
            type="button"
            class="flex cursor-pointer items-center gap-1.5 rounded-sm text-sm font-semibold focus-visible:outline-2"
            :aria-expanded="maintenanceOpen"
            :disabled="busy"
            @click="maintenanceOpen = !maintenanceOpen"
          >
            <ChevronRight
              class="size-4 transition-transform"
              :class="{ 'rotate-90': maintenanceOpen }"
            />维护指标关系
          </button>
        </h3>
        <div class="flex flex-wrap gap-2">
          <MetricRelationTransfer
            :items="items"
            :metrics="metrics"
            :revision="revision"
            :disabled="loading || busy || Boolean(error)"
            @busy="transferBusy = $event"
            @review="openEditor($event.current ?? null, $event.fields)"
          />
          <BaseButton
            size="sm"
            variant="outline"
            :disabled="!selected.enabled || loading || busy"
            @click="openEditor(null)"
            ><Plus />添加指标关系</BaseButton
          >
        </div>
      </div>
      <div v-if="!readOnly && maintenanceOpen" class="space-y-3">
        <div v-if="hasRetired" class="flex justify-end">
          <BaseSwitch v-model="showRetired" label="显示已停用" :disabled="busy" />
        </div>
        <ul v-if="neighborhood.relations.length" class="divide-y">
          <li
            v-for="item in visibleRelations"
            :key="item.id"
            class="flex items-start justify-between gap-3 py-3 text-sm"
          >
            <div class="min-w-0 flex-1 space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <button
                  v-if="item.parent !== selectedCode && byCode.has(item.parent)"
                  type="button"
                  class="break-words text-left hover:underline"
                  :disabled="busy"
                  @click="choose(item.parent)"
                >
                  {{ name(item.parent) }}
                </button>
                <strong v-else class="font-medium">{{ name(item.parent) }}</strong>
                <BaseBadge variant="secondary">{{ relationLabels[item.kind] }}</BaseBadge>
                <span class="text-xs text-muted-foreground">{{ relationStatusLabel(item) }}</span>
              </div>
              <p class="break-words leading-6">
                <span
                  >{{
                    item.kind === "ratio"
                      ? "占比计算"
                      : item.kind === "composition"
                        ? "组成分项"
                        : "分类包含"
                  }}：</span
                >
                <template v-for="(code, index) in item.children" :key="code">
                  <span v-if="index">{{ item.kind === "ratio" ? " ÷ " : "、" }}</span>
                  <button
                    v-if="code !== selectedCode && byCode.has(code)"
                    type="button"
                    class="cursor-pointer rounded-sm text-left text-blue-700 hover:underline focus-visible:outline-2"
                    :disabled="busy"
                    @click="choose(code)"
                  >
                    {{ name(code) }}
                  </button>
                  <span v-else>{{ name(code) }}</span>
                </template>
                <span v-if="item.kind === 'ratio'"> × 100%</span>
              </p>
              <BaseDisclosure
                v-if="item.source"
                class="break-words text-xs leading-5 text-muted-foreground"
              >
                <template #trigger>查看关系说明</template>
                <p class="mt-2 whitespace-pre-line">{{ item.source }}</p>
              </BaseDisclosure>
            </div>
            <div v-if="item.editable" class="flex shrink-0">
              <BaseButton
                size="icon"
                variant="ghost"
                :disabled="loading || busy"
                :aria-label="`编辑${name(item.parent)}的${relationLabels[item.kind]}关系`"
                @click="openEditor(item)"
                ><Pencil
              /></BaseButton>
              <BaseButton
                size="icon"
                variant="ghost"
                :disabled="loading || busy"
                :aria-label="`删除${name(item.parent)}的${relationLabels[item.kind]}关系`"
                @click="confirmDelete(item)"
                ><Trash2
              /></BaseButton>
            </div>
          </li>
        </ul>
        <p v-else class="py-8 text-center text-sm text-muted-foreground">暂无可显示的关联指标。</p>
        <ListPagination
          v-if="pages > 1"
          :page="page"
          :page-size="pageSize"
          :total-items="neighborhood.relations.length"
          :total-pages="pages"
          @change="page = $event"
        />
      </div>
    </template>
    <p v-else-if="!selected && !loading" class="py-8 text-center text-sm text-muted-foreground">
      请先从目录选择一个指标。
    </p>
    <MetricRelationEditor
      v-if="!readOnly"
      v-model:open="editorOpen"
      :relation="editing"
      :relations="items"
      :initial="initial"
      :parent="selectedCode"
      :revision="revision"
      :metrics="metrics"
      @saved="saved"
      @refresh="refresh"
      @busy="editorBusy = $event"
    />
    <BaseModal
      :open="Boolean(deleting)"
      title="删除指标关系"
      size="sm"
      :busy="deletingBusy"
      @update:open="!$event && (deleting = null)"
    >
      <p class="text-sm leading-6 text-muted-foreground">
        删除「{{ deleting ? name(deleting.parent) : "" }}」的这条关系？指标定义和事实数据会保留。
      </p>
      <p v-if="deleteError" class="mt-3 text-destructive">{{ deleteError }}</p>
      <BaseButton
        v-if="deleteConflict"
        class="mt-3"
        variant="outline"
        @click="refreshAfterDeleteConflict"
        ><RefreshCw />关闭并刷新关系</BaseButton
      >
      <template #footer>
        <BaseButton variant="outline" :disabled="deletingBusy" @click="deleting = null"
          >取消</BaseButton
        >
        <BaseButton
          variant="destructive"
          :disabled="deletingBusy || deleteConflict"
          @click="remove"
        >
          <LoaderCircle v-if="deletingBusy" class="animate-spin" /><Trash2 v-else />{{
            deletingBusy ? "删除中…" : "确认删除"
          }}
        </BaseButton>
      </template>
    </BaseModal>
  </section>
</template>
