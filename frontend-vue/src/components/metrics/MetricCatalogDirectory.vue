<script setup lang="ts">
import { computed, nextTick, ref, toRef } from "vue"
import { TabsContent, TabsList, TabsRoot, TabsTrigger } from "reka-ui"
import { Plus, Search, X } from "@lucide/vue"
import ManagementRowActions from "@/components/ManagementRowActions.vue"
import ListPagination from "@/components/ListPagination.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import MetricCatalogText from "@/components/metrics/MetricCatalogText.vue"
import { useMetricDirectory } from "@/composables/useMetricDirectory"
import { baseLabel, catalogKind, catalogOwner, definitionExcerpt } from "@/lib/metricCatalog"
import type { MetricItem } from "@/types/api"

const props = defineProps<{
  items: MetricItem[]
  canManage?: boolean
  busy?: boolean
  readOnly?: boolean
  initialView?: "base" | "all"
}>()
const emit = defineEmits<{
  open: [code: string, derivedCode?: string, query?: string]
  create: []
  edit: [metric: MetricItem]
}>()
const {
  view,
  search,
  scope,
  page,
  pageSize,
  index,
  visibleBases,
  visibleAll,
  total,
  totalPages,
  stats,
  onlyDefinitions,
} = useMetricDirectory(toRef(props, "items"))
view.value = props.initialView ?? "base"
const searchInput = ref<HTMLInputElement>()
const root = ref<HTMLElement>()
let lastFocus = ""
const query = computed(() => search.value.trim())
const searchLabel = computed(() =>
  view.value === "base" ? "搜索指标名称、编号或业务口径" : "搜索指标名称或编号",
)
const nameQuery = computed(() =>
  view.value === "base" && query.value.length > 2 && query.value.startsWith("机构")
    ? query.value.slice(2)
    : query.value,
)

function rememberAction(event: MouseEvent) {
  const button = event.target instanceof Element && event.target.closest("button[data-focus]")
  if (button instanceof HTMLButtonElement) lastFocus = button.dataset.focus || ""
}
function open(code: string, child?: string, filter?: string) {
  if (props.busy) return
  emit("open", code, child, filter)
}
function ownerLabel(metric: MetricItem) {
  if (catalogKind(metric) !== "衍生指标") return "—"
  const owner = catalogOwner(metric, index.value)
  return owner ? baseLabel(owner) : metric.base_name || metric.source_metric_code || "—"
}
function clearSearch() {
  search.value = ""
  searchInput.value?.focus()
}
async function restoreFocus() {
  await nextTick()
  const button = Array.from(
    root.value?.querySelectorAll<HTMLButtonElement>("button[data-focus]") || [],
  ).find((b) => b.dataset.focus === lastFocus)
  const target = button || searchInput.value
  target?.focus()
}
async function showCreatedMetric(code: string) {
  view.value = "all"
  search.value = code
  page.value = 1
  lastFocus = "flat-" + code
  await restoreFocus()
}
defineExpose({ view, search, scope, restoreFocus, showCreatedMetric })
</script>

<template>
  <section
    ref="root"
    aria-label="指标目录"
    class="overflow-hidden rounded-xl border bg-card"
    @click.capture="rememberAction"
  >
    <TabsRoot v-model="view">
      <header class="space-y-4 p-5">
        <div class="flex flex-wrap items-start justify-between gap-4">
          <div>
            <TabsList aria-label="指标范围" class="flex items-center gap-6">
              <TabsTrigger class="catalog-tab" value="base"
                >基础指标 <span>{{ index.bases.length.toLocaleString("zh-CN") }}</span></TabsTrigger
              >
              <TabsTrigger class="catalog-tab" value="all"
                >全部指标 <span>{{ index.all.length.toLocaleString("zh-CN") }}</span></TabsTrigger
              >
            </TabsList>
            <p v-if="stats" role="status" class="mt-2 text-sm text-muted-foreground">{{ stats }}</p>
          </div>
          <div class="flex items-center gap-2">
            <BaseSelect
              v-model="scope"
              :options="[
                { value: 'enabled', label: '已启用' },
                { value: 'all', label: '全部启停状态' },
              ]"
              class="w-36!"
              aria-label="指标显示范围"
              :disabled="busy"
            />
            <BaseButton
              v-if="canManage"
              data-focus="create"
              :disabled="busy || readOnly"
              @click="emit('create')"
              ><Plus />新增指标</BaseButton
            >
          </div>
        </div>
        <div class="relative max-w-md">
          <Search
            class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <input
            ref="searchInput"
            v-model="search"
            class="form-control pr-9! pl-9!"
            :placeholder="searchLabel"
            :aria-label="searchLabel"
            :disabled="busy"
          />
          <BaseButton
            v-if="search"
            class="absolute right-0.5 top-1/2 -translate-y-1/2"
            size="icon"
            variant="ghost"
            aria-label="清空搜索"
            :disabled="busy"
            @click="clearSearch"
            ><X
          /></BaseButton>
        </div>
      </header>
      <TabsContent value="base" class="catalog-panel">
        <table v-if="visibleBases.length" class="catalog-table">
          <colgroup>
            <col class="w-[21%]" />
            <col class="w-[23%]" />
            <col class="w-24" />
            <col />
            <col :class="canManage ? 'w-48' : 'w-36'" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">基础指标名称</th>
              <th scope="col">指标编号</th>
              <th scope="col">指标单位</th>
              <th scope="col">
                {{ !query ? "业务口径" : onlyDefinitions ? "匹配的业务口径" : "匹配内容" }}
              </th>
              <th class="text-center!" scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in visibleBases" :key="row.base.metric_code">
              <td>
                <button
                  type="button"
                  class="catalog-name"
                  :data-focus="'base-' + row.base.metric_code"
                  :disabled="busy"
                  @click="open(row.base.metric_code)"
                >
                  <MetricCatalogText :text="baseLabel(row.base)" :query="nameQuery" /></button
                ><small v-if="!row.base.enabled" class="catalog-note">已停用</small>
              </td>
              <td class="catalog-code">
                <MetricCatalogText :text="row.base.metric_code" :query="nameQuery" />
              </td>
              <td>{{ row.base.unit?.trim() || "未维护" }}</td>
              <td>
                <p v-if="!query" class="line-clamp-2 text-muted-foreground">
                  {{ row.base.description || "暂未维护业务口径" }}
                </p>
                <template v-else>
                  <div v-if="row.definitionMatch">
                    <small v-if="!onlyDefinitions" class="catalog-note">业务口径</small>
                    <MetricCatalogText
                      :text="definitionExcerpt(row.base.description, query)"
                      :query="query"
                    />
                  </div>
                  <div v-if="row.aliasMatch">
                    <small class="catalog-note">同义词</small
                    ><MetricCatalogText :text="row.aliasMatch" :query="nameQuery" />
                  </div>
                  <div v-if="row.children.length">
                    <small class="catalog-note"
                      >衍生指标 · 命中 {{ row.children.length }} / {{ row.childCount }} 项</small
                    >
                    <button
                      v-for="child in row.children.slice(0, 2)"
                      :key="child.metric_code"
                      type="button"
                      class="catalog-child"
                      :data-focus="'child-' + child.metric_code"
                      :disabled="busy"
                      @click="open(row.base.metric_code, child.metric_code, nameQuery)"
                    >
                      <MetricCatalogText :text="child.metric_name" :query="nameQuery" />
                    </button>
                  </div>
                  <span
                    v-if="!row.definitionMatch && !row.children.length && !row.aliasMatch"
                    class="text-muted-foreground"
                    >基础指标名称或编号匹配</span
                  >
                </template>
              </td>
              <td>
                <ManagementRowActions>
                  <BaseButton
                    v-if="!query || row.exactBase || !row.children.length"
                    variant="ghost"
                    :aria-label="`${query ? '查看定义' : '查看详情'}：${baseLabel(row.base)}`"
                    :data-focus="'detail-' + row.base.metric_code"
                    :disabled="busy"
                    @click="open(row.base.metric_code)"
                  >
                    {{ query ? "查看定义" : "查看详情" }}
                  </BaseButton>
                  <BaseButton
                    v-else
                    variant="ghost"
                    :data-focus="'matched-' + row.base.metric_code"
                    :disabled="busy"
                    @click="open(row.base.metric_code, row.exactChild?.metric_code, nameQuery)"
                  >
                    {{ row.exactChild ? "查看衍生指标" : "查看 " + row.children.length + " 项" }}
                  </BaseButton>
                  <BaseButton
                    v-if="canManage"
                    variant="ghost"
                    :aria-label="'编辑' + baseLabel(row.base)"
                    :data-focus="'edit-base-' + row.base.metric_code"
                    :disabled="busy || readOnly"
                    @click="emit('edit', row.base)"
                    >编辑</BaseButton
                  >
                </ManagementRowActions>
              </td>
            </tr>
          </tbody>
        </table>
      </TabsContent>
      <TabsContent value="all" class="catalog-panel">
        <table v-if="visibleAll.length" class="catalog-table">
          <colgroup>
            <col class="w-[24%]" />
            <col class="w-[26%]" />
            <col class="w-24" />
            <col class="w-[10%]" />
            <col />
            <col class="w-[13%]" />
            <col v-if="canManage" class="w-24" />
          </colgroup>
          <thead>
            <tr>
              <th scope="col">指标名称</th>
              <th scope="col">指标编号</th>
              <th scope="col">指标单位</th>
              <th scope="col">指标类型</th>
              <th scope="col">所属基础指标</th>
              <th scope="col">取值方式</th>
              <th v-if="canManage" scope="col" class="text-center!">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="metric in visibleAll" :key="metric.metric_code">
              <td>
                <button
                  type="button"
                  class="catalog-name"
                  :data-focus="'flat-' + metric.metric_code"
                  :disabled="busy"
                  @click="open(metric.metric_code)"
                >
                  <MetricCatalogText
                    :text="metric.metric_name || '未维护名称'"
                    :query="query"
                  /></button
                ><small v-if="!metric.enabled" class="catalog-note">已停用</small>
              </td>
              <td class="catalog-code">
                <MetricCatalogText :text="metric.metric_code" :query="query" />
              </td>
              <td>{{ metric.unit?.trim() || "未维护" }}</td>
              <td>{{ catalogKind(metric) }}</td>
              <td>{{ ownerLabel(metric) }}</td>
              <td>{{ metric.value_basis || "—" }}</td>
              <td v-if="canManage">
                <ManagementRowActions>
                  <BaseButton
                    variant="ghost"
                    :aria-label="'编辑' + (metric.metric_name || metric.metric_code)"
                    :data-focus="'edit-flat-' + metric.metric_code"
                    :disabled="busy || readOnly"
                    @click="emit('edit', metric)"
                    >编辑</BaseButton
                  >
                </ManagementRowActions>
              </td>
            </tr>
          </tbody>
        </table>
      </TabsContent>
      <div
        v-if="!total"
        class="flex min-h-40 flex-col items-center justify-center gap-2 px-4 text-sm text-muted-foreground"
      >
        <Search class="size-5" /><strong>{{
          query ? "未找到匹配指标" : view === "base" ? "暂无基础指标" : "暂无指标"
        }}</strong>
        <BaseButton
          v-if="!query && view === 'base' && index.all.length"
          variant="link"
          @click="view = 'all'"
          >查看全部指标</BaseButton
        >
        <span v-if="query">{{
          view === "base" ? "可尝试指标名称、编号或业务口径中的词" : "可尝试指标名称或编号"
        }}</span>
      </div>
      <ListPagination
        :page="page"
        :page-size="pageSize"
        :total-items="total"
        :total-pages="totalPages"
        @change="page = $event"
      />
    </TabsRoot>
  </section>
</template>

<style scoped>
@reference "../../styles/main.css";
.catalog-tab {
  @apply flex items-center gap-2 border-b-2 border-transparent py-2 text-base font-medium text-muted-foreground outline-offset-4 data-[state=active]:border-foreground data-[state=active]:font-semibold data-[state=active]:text-foreground;
}
.catalog-tab span {
  @apply rounded bg-muted px-1.5 text-xs leading-5 tabular-nums;
}
.catalog-panel {
  @apply overflow-x-auto outline-offset-[-2px];
}
.catalog-table {
  @apply w-full min-w-[820px] table-fixed border-collapse text-left text-sm;
}
.catalog-table th {
  @apply border-y bg-muted/60 px-4 py-3 font-medium text-muted-foreground;
}
.catalog-table td {
  @apply border-b px-4 py-3 leading-6;
  overflow-wrap: anywhere;
}
.catalog-table tbody tr:last-child td {
  @apply border-b-0;
}
.catalog-name,
.catalog-child {
  @apply cursor-pointer rounded-sm text-left hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default;
}
.catalog-name {
  @apply font-semibold;
}
.catalog-child {
  @apply block text-primary;
}
.catalog-code {
  @apply font-mono text-xs text-muted-foreground;
}
.catalog-note {
  @apply block text-xs leading-5 text-muted-foreground;
}
</style>
