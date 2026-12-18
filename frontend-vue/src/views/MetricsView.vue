<script setup lang="ts">
import { canManageModule } from "@/config/navigation"
import { computed, nextTick, onActivated, onMounted, reactive, ref, watch } from "vue"
import { useRoute, useRouter, type LocationQuery } from "vue-router"
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui"
import {
  ArrowLeft,
  ChevronRight,
  Download,
  LoaderCircle,
  Pencil,
  Power,
  PowerOff,
  RefreshCw,
} from "@lucide/vue"

import AppShell from "@/components/AppShell.vue"
import MetricKnowledgePanel from "@/components/metrics/MetricKnowledgePanel.vue"
import MetricRelationsPanel from "@/components/metrics/MetricRelationsPanel.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue"
import { useAuth } from "@/composables/useAuth"
import { useManagementResource } from "@/composables/useManagementResource"
import MetricCatalogDirectory from "@/components/metrics/MetricCatalogDirectory.vue"
import MetricCatalogText from "@/components/metrics/MetricCatalogText.vue"
import MetricDerivationsPanel from "@/components/metrics/MetricDerivationsPanel.vue"
import { baseLabel, catalogKind, catalogOwner } from "@/lib/metricCatalog"
import { createMetric, deleteMetric, downloadBlob, listMetrics, updateMetric } from "@/lib/api"
import type { MetricItem, MetricPayload } from "@/types/api"

const route = useRoute()
const router = useRouter()
const auth = useAuth()
const canManage = computed(() => canManageModule(auth.user.value, "metrics"))
const resource = useManagementResource<MetricItem>(() => listMetrics(canManage.value ? "management" : "view"))
type DirectoryHandle = {
  view: "base" | "all"
  scope: "enabled" | "all"
  search: string
  restoreFocus(): Promise<void>
  showCreatedMetric(code: string): Promise<void>
}
const directory = ref<DirectoryHandle | null>(null)
const directoryFrame = ref<HTMLElement | null>(null)
const heading = ref<HTMLElement | null>(null)
const byCode = computed(() => new Map(resource.items.value.map((m) => [m.metric_code, m])))
const selectedCode = computed(() =>
  typeof route.query.metric === "string" ? route.query.metric : "",
)
const selectedMetric = computed(() => byCode.value.get(selectedCode.value))
const selectedKind = computed(() => selectedMetric.value && catalogKind(selectedMetric.value))
const isBase = computed(() => selectedKind.value === "基础指标")
const owner = computed(() =>
  selectedKind.value === "衍生指标" && selectedMetric.value
    ? catalogOwner(selectedMetric.value, { byCode: byCode.value })
    : undefined,
)
function detailLabel(metric: MetricItem, query: LocationQuery) {
  return query.record !== "1" && catalogKind(metric) === "基础指标"
    ? baseLabel(metric)
    : metric.metric_name || metric.metric_code
}
const currentLabel = computed(() =>
  selectedMetric.value ? detailLabel(selectedMetric.value, route.query) : "",
)
const derivedCode = computed(() =>
  typeof route.query.derivative === "string" ? route.query.derivative : "",
)
const initialFilter = computed(() =>
  typeof route.query.filter === "string" ? route.query.filter : "",
)
const initialDerivationPage = computed(() => {
  const page = Number(route.query.derivativePage)
  return Number.isSafeInteger(page) && page > 0 ? page : 1
})
const derivatives = computed(() =>
  isBase.value
    ? resource.items.value.filter(
        (m) =>
          m.source_metric_code === selectedCode.value &&
          m.metric_code !== selectedCode.value &&
          (m.enabled || directory.value?.scope === "all" || m.metric_code === derivedCode.value),
      )
    : [],
)
const history = ref<LocationQuery[]>([])
const previousLabel = computed(() => {
  const prior = history.value[history.value.length - 1]
  const metric = typeof prior?.metric === "string" ? byCode.value.get(prior.metric) : undefined
  return prior && metric ? detailLabel(metric, prior) : ""
})
let directoryScroll = 0
let detailTrigger: HTMLElement | null = null
const canManageKnowledge = computed(() => canManageModule(auth.user.value, "knowledge"))
type RefreshablePanel = { refresh(): Promise<unknown> }
const relationsPanel = ref<RefreshablePanel | null>(null)
const knowledgePanel = ref<RefreshablePanel | null>(null)
const relationsBusy = ref(false)
const knowledgeBusy = ref(false)
const activeTab = computed(() => {
  const tab = route.query.section
  if (tab === "derived" && isBase.value) return tab
  if (tab === "relations") return tab
  if (tab === "knowledge" && canManageKnowledge.value) return tab
  return "info"
})
const routeError = ref("")
const isDialogOpen = ref(false)
const formError = ref("")
const editingMetric = ref<MetricItem | null>(null)
const disablingMetric = ref<MetricItem | null>(null)
const togglingMetricCode = ref<string | null>(null)
const refreshingWorkspace = ref(false)
const form = reactive({
  metricCode: "",
  metricName: "",
  unit: "",
  metricExplanation: "",
  description: "",
  synonyms: "",
})
const workspaceBusy = computed(
  () =>
    relationsBusy.value ||
    knowledgeBusy.value ||
    isDialogOpen.value ||
    Boolean(disablingMetric.value) ||
    resource.isMutating.value ||
    resource.isRefreshing.value ||
    refreshingWorkspace.value,
)

// 写入成功、目录重读失败时，旧记录中的启停状态不能随编辑再次提交。
const catalogReadOnly = computed(() => !canManage.value || resource.isRefreshError.value)

function detailQuery(code: string, tab = "info", child = "", filter = ""): LocationQuery {
  const query = { ...route.query }
  for (const key of ["metric", "section", "derivative", "filter", "derivativePage"])
    delete query[key]
  if (!code || code !== selectedCode.value) delete query.record
  if (code) query.metric = code
  if (tab !== "info") query.section = tab
  if (child) query.derivative = child
  if (filter) query.filter = filter
  return query
}

async function navigate(query: LocationQuery, push = false) {
  routeError.value = ""
  try {
    const target = { path: "/metrics", query }
    if (push) await router.push(target)
    else await router.replace(target)
  } catch {
    routeError.value = "未能切换指标页面，请重试。"
  }
}

async function openDirectoryMetric(code: string, child = "", filter = "") {
  if (workspaceBusy.value || !byCode.value.has(code)) return
  directoryScroll = directoryFrame.value?.closest("main")?.scrollTop ?? 0
  history.value = []
  const query = detailQuery(code, child || filter ? "derived" : "info", child, filter)
  if (directory.value?.view === "all") query.record = "1"
  await navigate(query, !selectedMetric.value)
}
async function inspectMetric(code: string, tab = "relations", returnQuery = { ...route.query }) {
  if (workspaceBusy.value || !byCode.value.has(code) || code === selectedCode.value) return
  const visited = history.value.findIndex(
    (q) => q.metric === code && (tab !== "info" || (!q.section && q.record !== "1")),
  )
  if (visited >= 0) {
    const [prior] = history.value.splice(visited)
    if (prior) await navigate(prior)
  } else {
    history.value.push(returnQuery)
    await navigate(detailQuery(code, tab))
  }
}
async function inspectDerivation(code: string, filter: string, page: number) {
  const prior = detailQuery(selectedCode.value, "derived", code, filter)
  if (page > 1) prior.derivativePage = String(page)
  await inspectMetric(code, "info", prior)
}
async function returnToMetric() {
  if (workspaceBusy.value) return
  const prior = history.value.pop()
  if (prior) await navigate(prior)
}
async function returnToDirectory() {
  if (workspaceBusy.value) return
  const query = detailQuery("")
  if (router.options.history.state.back === router.resolve({ path: "/metrics", query }).fullPath) {
    router.back()
  } else {
    await navigate(query)
  }
}
async function changeTab(value: string | number) {
  if (!workspaceBusy.value && typeof value === "string" && value !== activeTab.value)
    await navigate(detailQuery(selectedCode.value, value))
}
watch(selectedCode, async (code) => {
  if (!code) {
    history.value = []
    if (route.path === "/metrics") {
      await nextTick()
      await directory.value?.restoreFocus()
      directoryFrame.value?.closest("main")?.scrollTo({ top: directoryScroll })
    }
    return
  }
  await nextTick()
  heading.value?.focus({ preventScroll: true })
  heading.value?.closest("main")?.scrollTo({ top: 0 })
})
async function refreshWorkspace() {
  if (workspaceBusy.value) return
  refreshingWorkspace.value = true
  try {
    await resource.load(true)
    await Promise.all([relationsPanel.value?.refresh(), knowledgePanel.value?.refresh()])
  } finally {
    refreshingWorkspace.value = false
  }
}

function exportCatalog() {
  if (catalogReadOnly.value || workspaceBusy.value) return
  const data = { format: "ask-metric.metric-catalog.v1", items: resource.items.value }
  downloadBlob(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
    "指标定义与衍生指标.json",
  )
}

function closeEditor() {
  if (resource.isMutating.value) return
  isDialogOpen.value = false
  resource.clearMutationError()
}

function openCreateDialog() {
  if (catalogReadOnly.value || workspaceBusy.value) return
  formError.value = ""
  Object.assign(form, {
    metricCode: "",
    metricName: "",
    unit: "",
    metricExplanation: "",
    description: "",
    synonyms: "",
  })
  editingMetric.value = null
  resource.clearMutationError()
  isDialogOpen.value = true
}

function openEditDialog(metric: MetricItem, event?: MouseEvent) {
  if (catalogReadOnly.value || workspaceBusy.value) return
  formError.value = ""
  Object.assign(form, {
    metricCode: metric.metric_code,
    metricName: metric.metric_name,
    unit: metric.unit ?? "",
    metricExplanation: metric.metric_explanation,
    description: metric.description,
    synonyms: metric.synonyms.join("，"),
  })
  if (event && event.currentTarget instanceof HTMLElement) detailTrigger = event.currentTarget
  editingMetric.value = metric
  resource.clearMutationError()
  isDialogOpen.value = true
}

async function restoreDialogFocus(event: Event) {
  // 弹窗打开会禁用原按钮，关闭后须等列表和按钮恢复可用再归还焦点。
  const trigger = detailTrigger
  detailTrigger = null
  if (trigger) {
    event.preventDefault()
    await nextTick()
    if (trigger.isConnected) trigger.focus({ preventScroll: true })
    return
  }
  if (!selectedMetric.value && directory.value) {
    event.preventDefault()
    await directory.value.restoreFocus()
  }
}

function buildPayload(current: MetricItem | null): MetricPayload {
  const synonyms =
    current && form.synonyms === current.synonyms.join("，")
      ? current.synonyms
      : [
          ...new Set(
            form.synonyms
              .split(/[,，]/)
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ]
  return {
    metric_code: form.metricCode.trim(),
    metric_name: form.metricName.trim(),
    unit: form.unit.trim() || null,
    metric_explanation: form.metricExplanation.trim(),
    description: form.description.trim(),
    synonyms,
    enabled: current?.enabled ?? true,
  }
}

async function submitForm() {
  if (catalogReadOnly.value || resource.isMutating.value) return
  formError.value = ""
  if (!form.metricCode.trim() || !form.metricName.trim()) {
    formError.value = "请填写指标编号和指标名称。"
    return
  }
  const current = editingMetric.value
  const payload = buildPayload(current)
  const ok = await resource.mutate(() =>
    current ? updateMetric(current.metric_code, payload) : createMetric(payload),
  )
  if (!ok) return
  isDialogOpen.value = false
  editingMetric.value = null
  if (!current) {
    if (selectedCode.value) await navigate(detailQuery(""))
    await directory.value?.showCreatedMetric(payload.metric_code)
    return
  }
  await relationsPanel.value?.refresh()
}

async function toggleEnabled(metric: MetricItem, event?: MouseEvent) {
  if (catalogReadOnly.value || workspaceBusy.value) return
  if (metric.enabled) {
    if (event && event.currentTarget instanceof HTMLElement) detailTrigger = event.currentTarget
    resource.clearMutationError()
    disablingMetric.value = metric
    return
  }
  togglingMetricCode.value = metric.metric_code
  const payload: MetricPayload = {
    metric_code: metric.metric_code,
    metric_name: metric.metric_name,
    metric_explanation: metric.metric_explanation,
    description: metric.description,
    synonyms: metric.synonyms,
    enabled: true,
  }
  try {
    const ok = await resource.mutate(() => updateMetric(metric.metric_code, payload))
    if (ok) await relationsPanel.value?.refresh()
  } finally {
    togglingMetricCode.value = null
  }
}

function closeDisable() {
  if (resource.isMutating.value) return
  disablingMetric.value = null
  resource.clearMutationError()
}

async function confirmDisable() {
  const metric = disablingMetric.value
  if (catalogReadOnly.value || !metric || resource.isMutating.value) return
  if (!(await resource.mutate(() => deleteMetric(metric.metric_code)))) return
  disablingMetric.value = null
  await relationsPanel.value?.refresh()
}

onMounted(() => resource.load())
onActivated(async () => {
  if (!resource.isLoading.value && !workspaceBusy.value) await resource.load(true)
})
</script>

<template>
  <AppShell>
    <div ref="directoryFrame">
      <MetricCatalogDirectory
        ref="directory"
        :items="resource.items.value"
        :initial-view="route.query.record === '1' ? 'all' : 'base'"
        :can-manage="canManage"
        :read-only="catalogReadOnly"
        :busy="workspaceBusy || resource.isLoading.value"
        :refreshing="resource.isRefreshing.value || refreshingWorkspace"
        :hide-directory="!!selectedMetric || !resource.hasLoaded.value"
        @refresh="refreshWorkspace"
        @open="openDirectoryMetric"
        @create="openCreateDialog"
        @edit="openEditDialog"
      >
        <template v-if="selectedMetric" #navigation>
          <div class="flex flex-wrap gap-3 text-muted-foreground">
            <BaseButton
              v-if="previousLabel"
              variant="ghost"
              size="sm"
              :disabled="workspaceBusy"
              @click="returnToMetric"
            >
              <ArrowLeft />返回 {{ previousLabel }}
            </BaseButton>
            <BaseButton
              variant="ghost"
              size="sm"
              :disabled="workspaceBusy"
              @click="returnToDirectory"
            >
              <ArrowLeft v-if="!previousLabel" />返回{{
                directory?.view === "all" ? "全部" : "基础"
              }}指标列表
            </BaseButton>
          </div>
        </template>
        <template #actions>
          <BaseTooltip v-if="canManage" content="导出全部定义与衍生指标">
            <BaseButton
              variant="outline"
              :disabled="
                workspaceBusy || !resource.items.value.length || Boolean(resource.loadError.value)
              "
              aria-label="导出全部定义与衍生指标"
              @click="exportCatalog"
              ><Download />导出</BaseButton
            >
          </BaseTooltip>
        </template>
        <template #notices>
          <BaseAlert
            class="mb-4"
            v-if="resource.loadError.value"
            :title="
              resource.isBlockingError.value ? '指标目录读取失败' : '刷新失败，保留上次读取的指标'
            "
            variant="destructive"
          >
            {{ resource.loadError.value }}
            <BaseButton
              class="mt-2"
              size="sm"
              variant="outline"
              :disabled="workspaceBusy"
              @click="resource.load(true)"
              ><RefreshCw />重新读取</BaseButton
            >
          </BaseAlert>
          <BaseAlert class="mb-4" v-if="routeError" title="指标定位提示">{{
            routeError
          }}</BaseAlert>
          <BaseAlert
            class="mb-4"
            v-if="resource.mutationError.value && !isDialogOpen && !disablingMetric"
            title="操作未完成"
            variant="destructive"
            >{{ resource.mutationError.value }}</BaseAlert
          >

          <BaseAlert
            class="mb-4"
            v-if="resource.hasLoaded.value && selectedCode && !selectedMetric"
            title="未找到链接中的指标"
          >
            指标可能已被删除，请从目录重新选择。
          </BaseAlert>
          <p
            v-if="resource.isLoading.value && !resource.hasLoaded.value"
            class="p-6 text-sm text-muted-foreground"
            role="status"
          >
            正在读取指标目录…
          </p>
        </template>
      </MetricCatalogDirectory>
    </div>
    <article
      v-if="selectedMetric"
      class="min-w-0 rounded-xl border bg-card p-5"
      aria-label="当前指标工作区"
    >
      <header class="flex flex-wrap items-start justify-between gap-3 pb-5">
        <div class="min-w-0 flex-1">
          <h2 ref="heading" tabindex="-1" class="break-words text-lg font-semibold">
            {{ currentLabel }}
          </h2>
          <div class="mt-2 flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
            <span class="break-all font-mono text-xs select-all">{{ selectedCode }}</span>
            <span>指标单位 {{ selectedMetric.unit?.trim() || "未维护" }}</span>
            <BaseBadge variant="secondary">{{
              selectedMetric.enabled ? "已启用" : "已停用"
            }}</BaseBadge>
          </div>
        </div>
        <BaseButton
          v-if="canManage"
          variant="outline"
          size="sm"
          :disabled="workspaceBusy || catalogReadOnly"
          @click="openEditDialog(selectedMetric, $event)"
          ><Pencil />{{ isBase ? "编辑基础指标" : "编辑指标" }}</BaseButton
        >
      </header>

      <dl v-if="!isBase" class="mb-4 flex flex-wrap gap-x-9 gap-y-3 border-t pt-3 text-sm">
        <div>
          <dt class="text-xs text-muted-foreground">指标类型</dt>
          <dd class="mt-1">{{ selectedKind }}</dd>
        </div>
        <div>
          <dt class="text-xs text-muted-foreground">取值方式</dt>
          <dd class="mt-1">{{ selectedMetric.value_basis || "—" }}</dd>
        </div>
        <div class="min-w-0 max-w-full">
          <dt class="text-xs text-muted-foreground">所属基础指标</dt>
          <dd class="mt-1 break-words">
            <BaseButton
              v-if="owner && (owner.enabled || directory?.scope === 'all')"
              variant="link"
              size="sm"
              class="h-auto max-w-full p-0 text-sm whitespace-normal"
              :disabled="workspaceBusy"
              @click="inspectMetric(owner.metric_code, 'info')"
            >
              {{ baseLabel(owner) }}<ChevronRight class="size-3.5" />
            </BaseButton>
            <template v-else-if="owner">{{ baseLabel(owner) }}</template>
            <template v-else>{{ selectedMetric.source_metric_code?.trim() || "—" }}</template>
          </dd>
        </div>
      </dl>

      <TabsRoot :model-value="activeTab" @update:model-value="changeTab">
        <TabsList class="mb-5 flex gap-6 border-b" aria-label="指标维护内容">
          <TabsTrigger class="metric-tab" value="info" :disabled="workspaceBusy"
            >指标定义</TabsTrigger
          >
          <TabsTrigger v-if="isBase" class="metric-tab" value="derived" :disabled="workspaceBusy"
            >衍生指标
            <span class="ml-1 rounded bg-muted px-1.5 text-xs">{{
              derivatives.length
            }}</span></TabsTrigger
          >
          <TabsTrigger
            class="metric-tab"
            value="relations"
            :disabled="workspaceBusy"
            >指标血缘</TabsTrigger
          >
          <TabsTrigger
            v-if="canManageKnowledge"
            class="metric-tab"
            value="knowledge"
            :disabled="workspaceBusy"
            >业务知识</TabsTrigger
          >
        </TabsList>
        <TabsContent
          value="info"
          class="space-y-6 outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <section class="space-y-2 rounded-lg border bg-muted/35 p-4 text-sm">
            <h3 class="font-semibold">业务口径</h3>
            <p class="whitespace-pre-wrap break-words leading-7">
              <MetricCatalogText
                v-if="selectedMetric.description"
                :text="selectedMetric.description"
                :query="directory?.search || ''"
              /><span v-else class="text-muted-foreground">{{
                selectedKind === "衍生指标"
                  ? "暂未维护该衍生指标的业务口径。"
                  : "暂未维护业务口径。"
              }}</span>
            </p>
          </section>
          <dl
            v-if="selectedMetric.synonyms.length || selectedMetric.metric_explanation"
            class="space-y-5 text-sm"
          >
            <div v-if="selectedMetric.synonyms.length">
              <dt class="font-medium">同义词</dt>
              <dd class="mt-2 flex flex-wrap gap-2">
                <span
                  v-for="synonym in selectedMetric.synonyms"
                  :key="synonym"
                  class="max-w-full break-words rounded-md bg-muted px-2 py-1"
                  >{{ synonym }}</span
                >
              </dd>
            </div>
            <div v-if="selectedMetric.metric_explanation">
              <dt class="font-medium">指标说明</dt>
              <dd class="mt-2 whitespace-pre-wrap break-words leading-7 text-muted-foreground">
                {{ selectedMetric.metric_explanation }}
              </dd>
            </div>
          </dl>
          <footer
            v-if="canManage"
            class="flex flex-wrap items-center justify-between gap-3 border-t pt-4"
          >
            <p class="text-xs text-muted-foreground">
              {{
                selectedMetric.enabled
                  ? "不再使用的指标可先停用，保留已有定义。"
                  : "此指标已停用，可重新启用或继续维护。"
              }}
            </p>
            <BaseButton
              variant="ghost"
              size="sm"
              :disabled="workspaceBusy || catalogReadOnly"
              @click="toggleEnabled(selectedMetric, $event)"
            >
              <LoaderCircle v-if="togglingMetricCode === selectedCode" class="animate-spin" />
              <PowerOff v-else-if="selectedMetric.enabled" />
              <Power v-else />
              {{ selectedMetric.enabled ? "停用" : "启用" }}
            </BaseButton>
          </footer>
        </TabsContent>
        <TabsContent v-if="isBase" value="derived">
          <MetricDerivationsPanel
            :key="selectedCode"
            :items="derivatives"
            :initial-code="derivedCode"
            :initial-query="initialFilter"
            :initial-page="initialDerivationPage"
            :busy="workspaceBusy"
            @inspect="inspectDerivation"
          />
        </TabsContent>
        <TabsContent
          value="relations"
          class="outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MetricRelationsPanel
            ref="relationsPanel"
            :read-only="!canManage"
            :metrics="resource.items.value"
            :selected-code="selectedCode"
            @select="inspectMetric($event)"
            @busy="relationsBusy = $event"
          />
        </TabsContent>
        <TabsContent
          v-if="canManageKnowledge"
          value="knowledge"
          class="outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <MetricKnowledgePanel
            ref="knowledgePanel"
            :metric="selectedMetric"
            :metrics="resource.items.value"
            @busy="knowledgeBusy = $event"
          />
        </TabsContent>
      </TabsRoot>
    </article>
    <BaseModal
      :open="isDialogOpen"
      @update:open="!$event && closeEditor()"
      :busy="resource.isMutating.value"
      size="lg"
      :title="
        editingMetric
          ? catalogKind(editingMetric) === '基础指标'
            ? '编辑基础指标'
            : '编辑指标'
          : '新增指标'
      "
      description="维护指标定义和常用叫法。同义词可使用中文或英文逗号分隔。"
      @close-auto-focus="restoreDialogFocus"
    >
      <form id="metric-form" class="grid gap-4" novalidate @submit.prevent="submitForm">
        <label class="form-field"
          >指标编号<input
            v-model="form.metricCode"
            class="form-control"
            placeholder="填写正式指标编号"
            required
            :disabled="Boolean(editingMetric) || resource.isMutating.value"
          /><span v-if="editingMetric" class="field-help">指标编号不可修改。</span></label
        >
        <label class="form-field"
          >正式指标名称<input
            v-model="form.metricName"
            class="form-control"
            placeholder="填写业务使用的指标名称"
            required
            :disabled="resource.isMutating.value"
        /></label>
        <label class="form-field"
          >指标单位<input
            v-model="form.unit"
            class="form-control"
            maxlength="64"
            placeholder="填写源数据的单位，如元、万元或户"
            :disabled="resource.isMutating.value"
        /></label>
        <label class="form-field"
          >同义词<input
            v-model="form.synonyms"
            class="form-control"
            placeholder="填写业务中常用的其他叫法"
            :disabled="resource.isMutating.value"
        /></label>
        <label class="form-field"
          >指标说明<textarea
            v-model="form.metricExplanation"
            class="form-control min-h-20 resize-y py-2"
            placeholder="这个指标反映什么业务情况"
            :disabled="resource.isMutating.value"
          />
        </label>
        <label class="form-field"
          >指标口径<textarea
            v-model="form.description"
            class="form-control min-h-28 resize-y py-2"
            placeholder="说明统计范围、计算方式及包含或排除的项目"
            :disabled="resource.isMutating.value"
          />
        </label>
        <p v-if="formError" class="text-sm text-destructive" role="alert">{{ formError }}</p>
        <p v-if="resource.mutationError.value" class="text-sm text-destructive" role="alert">
          保存失败：{{ resource.mutationError.value }}
        </p>
      </form>
      <template #footer>
        <BaseButton variant="outline" :disabled="resource.isMutating.value" @click="closeEditor"
          >取消</BaseButton
        >
        <BaseButton
          type="submit"
          form="metric-form"
          :disabled="
            catalogReadOnly ||
            !form.metricCode.trim() ||
            !form.metricName.trim() ||
            resource.isMutating.value
          "
          ><LoaderCircle v-if="resource.isMutating.value" class="animate-spin" />{{
            resource.isMutating.value ? "保存中…" : "保存指标"
          }}</BaseButton
        >
      </template>
    </BaseModal>
    <ConfirmDialog
      :open="Boolean(disablingMetric)"
      title="停用指标"
      confirm-label="确认停用"
      busy-label="停用中…"
      :busy="resource.isMutating.value"
      @update:open="!$event && closeDisable()"
      @confirm="confirmDisable"
      @close-auto-focus="restoreDialogFocus"
    >
      停用「{{
        disablingMetric?.metric_name
      }}」后，它将从可用指标中移除。已有定义和数据保留，可在“全部启停状态”中重新启用。
      <p v-if="resource.mutationError.value" class="mt-3 text-destructive" role="alert">
        {{ resource.mutationError.value }}
      </p></ConfirmDialog
    >
  </AppShell>
</template>

<style scoped>
.metric-tab {
  margin-bottom: -1px;
  border-bottom: 2px solid transparent;
  padding: 0.5rem 0 0.75rem;
  color: var(--muted-foreground);
  font-size: 0.875rem;
}
.metric-tab[data-state="active"] {
  border-bottom-color: var(--foreground);
  color: var(--foreground);
  font-weight: 600;
}
.metric-tab:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 3px;
}
.metric-tab:disabled {
  cursor: default;
  opacity: 0.5;
}
</style>
