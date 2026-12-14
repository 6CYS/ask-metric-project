<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowReactive,
  useId,
  watch,
} from "vue"
import {
  ArrowDown,
  ChartNoAxesColumnIncreasing,
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Search,
} from "@lucide/vue"
import ListPagination from "@/components/ListPagination.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import MetricFormulaFlow from "./MetricFormulaFlow.vue"
import { relationStatusLabel } from "@/lib/metricRelationships"
import { baseLabel, catalogKind } from "@/lib/metricCatalog"
import type { MetricItem } from "@/types/api"
import type { MetricRelation } from "@/types/metricRelationships"

const props = defineProps<{
  selected: string
  metrics: MetricItem[]
  relations: MetricRelation[]
}>()
const emit = defineEmits<{ select: [code: string] }>()
const pageSize = 5
interface GraphView {
  formulaId?: string
  search: string
  parentPage: number
  childPage: number
}
// 缓存在当前详情内；沿上级、路径或页内返回时恢复这一指标的筛选和翻页。
const views = shallowReactive(new Map<string, GraphView>())
const view = computed<GraphView>(
  () => views.get(props.selected) ?? { search: "", parentPage: 1, childPage: 1 },
)
function updateView(change: Partial<GraphView>) {
  views.set(props.selected, { ...view.value, ...change })
}
const search = computed({
  get: () => view.value.search,
  set: (value: string) => updateView({ search: value, childPage: 1 }),
})
const byCode = computed(() => new Map(props.metrics.map((metric) => [metric.metric_code, metric])))
function name(code: string) {
  const metric = byCode.value.get(code)
  return metric && catalogKind(metric) === "基础指标"
    ? baseLabel(metric)
    : metric?.metric_name || code
}

const hierarchy = computed(() => {
  const parents = new Map<string, Set<string>>()
  const children = new Map<string, Set<string>>()
  function add(map: Map<string, Set<string>>, source: string, target: string) {
    const group = map.get(source) ?? new Set<string>()
    group.add(target)
    map.set(source, group)
  }
  // 业务下钻只按维护的分类建边。公式输入与预置主题不参与路径或计数。
  for (const relation of props.relations) {
    if (
      relation.origin !== "managed" ||
      relation.kind !== "classification" ||
      relation.status === "retired" ||
      !byCode.value.get(relation.parent)?.enabled
    )
      continue
    for (const child of relation.children) {
      if (child === relation.parent || !byCode.value.get(child)?.enabled) continue
      add(parents, child, relation.parent)
      add(children, relation.parent, child)
    }
  }
  return { parents, children }
})
const parents = computed(() => [...(hierarchy.value.parents.get(props.selected) ?? [])])
const children = computed(() => [...(hierarchy.value.children.get(props.selected) ?? [])])
const visibleRelations = computed(() =>
  props.relations.filter(
    (item) =>
      item.kind === "classification" &&
      item.origin === "managed" &&
      item.status !== "retired" &&
      ((item.parent === props.selected &&
        item.children.some((child) => children.value.includes(child))) ||
        (parents.value.includes(item.parent) && item.children.includes(props.selected))),
  ),
)
const path = computed(() => {
  const codes = [props.selected]
  const seen = new Set(codes)
  // 多个上级没有唯一业务路径，从最近一个有分歧的节点开始展示，避免虚构祖先。
  let group = hierarchy.value.parents.get(props.selected)
  while (group?.size === 1) {
    const [parent] = group
    if (!parent || seen.has(parent)) break
    codes.unshift(parent)
    seen.add(parent)
    group = hierarchy.value.parents.get(parent)
  }
  return codes
})
const filteredChildren = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()
  return query
    ? children.value.filter((code) => `${name(code)} ${code}`.toLocaleLowerCase().includes(query))
    : children.value
})
const parentPages = computed(() => Math.max(1, Math.ceil(parents.value.length / pageSize)))
const childPages = computed(() => Math.max(1, Math.ceil(filteredChildren.value.length / pageSize)))
const parentPage = computed({
  get: () => Math.min(view.value.parentPage, parentPages.value),
  set: (value: number) => updateView({ parentPage: value }),
})
const childPage = computed({
  get: () => Math.min(view.value.childPage, childPages.value),
  set: (value: number) => updateView({ childPage: value }),
})
const columns = computed(() => {
  const groups: {
    role: "parent" | "current" | "child"
    label: string
    codes: string[]
    count?: number
  }[] = []
  if (parents.value.length)
    groups.push({
      role: "parent",
      label: "直接上级",
      codes: parents.value.slice((parentPage.value - 1) * pageSize, parentPage.value * pageSize),
      count: parents.value.length,
    })
  groups.push({ role: "current", label: "当前指标", codes: [props.selected] })
  if (children.value.length)
    groups.push({
      role: "child",
      label: "直接下级",
      codes: filteredChildren.value.slice(
        (childPage.value - 1) * pageSize,
        childPage.value * pageSize,
      ),
      count: children.value.length,
    })
  return groups
})
// 公式只挂在计算结果上。保留各条关系的身份与输入顺序，不能把多套公式拼成一套。
const formulas = computed(() => {
  const byResult = new Map<string, MetricRelation[]>()
  for (const row of props.relations) {
    if (
      (row.kind !== "ratio" && row.kind !== "composition") ||
      (row.status !== "approved" && row.status !== "draft") ||
      !byCode.value.get(row.parent)?.enabled ||
      !row.children.length ||
      (row.kind === "ratio" && row.children.length !== 2) ||
      new Set(row.children).size !== row.children.length ||
      row.children.some((code) => code === row.parent || !byCode.value.get(code)?.enabled)
    )
      continue
    const group = byResult.get(row.parent) ?? []
    group.push(row)
    byResult.set(row.parent, group)
  }
  return byResult
})
const formulaSection = useId()
// 仅在当前指标和搜索命中的直接下级间切换，跨页时同步定位对应下级。
const choices = computed(() =>
  [props.selected, ...filteredChildren.value].flatMap((code, i) =>
    (formulas.value.get(code) ?? []).map((row) => ({
      row,
      page: i === 0 ? 0 : Math.ceil(i / pageSize),
    })),
  ),
)
const selectedFormula = computed(() => {
  const visible = choices.value.filter((item) => !item.page || item.page === childPage.value)
  return visible.find((item) => item.row.id === view.value.formulaId) ?? visible[0]
})
const position = computed(() =>
  selectedFormula.value ? choices.value.indexOf(selectedFormula.value) + 1 : 0,
)
async function showFormula(code: string) {
  const row = formulas.value.get(code)?.[0]
  if (!row) return
  if (selectedFormula.value?.row.parent !== code) updateView({ formulaId: row.id })
  await nextTick()
  document.getElementById(formulaSection)?.scrollIntoView({ block: "nearest" })
}
async function moveFormula(step: -1 | 1) {
  const list = choices.value
  if (!list.length) return
  let offset = position.value - 1 + step
  if (!selectedFormula.value) {
    // 本页没有公式时，从相邻的有公式页面开始，首尾循环。
    const following = list.findIndex((item) => item.page > childPage.value)
    offset = (following < 0 ? list.length : following) - (step < 0 ? 1 : 0)
  }
  const next = list[(offset + list.length) % list.length]
  if (!next) return
  updateView({ formulaId: next.row.id, childPage: next.page || childPage.value })
  if (list.length === 1) {
    // 定位按钮会随结果出现而移除，焦点移到公式区。
    await nextTick()
    document.getElementById(formulaSection)?.focus()
  }
}

const board = ref<HTMLElement | null>(null)
const wires = ref<{ from: string; to: string; d: string }[]>([])
let observer: ResizeObserver | undefined
function draw() {
  const surface = board.value
  const current = surface?.querySelector<HTMLElement>('[data-role="current"]')
  if (!surface || !current) return
  const origin = surface.getBoundingClientRect()
  const edges = []
  for (const element of surface.querySelectorAll<HTMLElement>(".lineage-link[data-metric-node]")) {
    const [from, to] = element.dataset.role === "parent" ? [element, current] : [current, element]
    const source = from.getBoundingClientRect()
    const target = to.getBoundingClientRect()
    const startX = source.right - origin.left
    const startY = source.top + source.height / 2 - origin.top
    const endX = target.left - origin.left
    const endY = target.top + target.height / 2 - origin.top
    const midpoint = (startX + endX) / 2
    const radius = Math.min(13, Math.abs(endY - startY) / 2, (endX - startX) / 3)
    const turn = Math.sign(endY - startY) * radius
    const d =
      radius < 0.5
        ? `M${startX} ${startY} L${endX} ${endY}`
        : [
            `M${startX} ${startY} H${midpoint - radius}`,
            `Q${midpoint} ${startY} ${midpoint} ${startY + turn}`,
            `V${endY - turn} Q${midpoint} ${endY} ${midpoint + radius} ${endY}`,
            `H${endX}`,
          ].join(" ")
    edges.push({ from: from.dataset.metricNode ?? "", to: to.dataset.metricNode ?? "", d })
  }
  wires.value = edges
}
function observeNodes() {
  observer?.disconnect()
  if (!board.value) return
  observer?.observe(board.value)
  board.value.querySelectorAll("[data-metric-node]").forEach((node) => observer?.observe(node))
  draw()
}
onMounted(() => {
  observer = new ResizeObserver(draw)
  observeNodes()
})
watch(columns, observeNodes, { flush: "post" })
onBeforeUnmount(() => observer?.disconnect())
</script>

<template>
  <nav
    v-if="path.length > 2"
    class="flex flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-xs text-muted-foreground"
    aria-label="下钻路径"
  >
    <span>下钻路径</span>
    <ol class="flex flex-wrap items-center gap-1.5">
      <li v-for="(code, index) in path" :key="code" class="flex items-center gap-1.5">
        <ChevronRight v-if="index" class="size-3.5" aria-hidden="true" />
        <span v-if="code === selected" aria-current="page" class="font-medium text-foreground">{{
          name(code)
        }}</span>
        <button
          v-else
          type="button"
          class="cursor-pointer rounded-sm text-blue-700 hover:underline focus-visible:outline-2"
          @click="emit('select', code)"
        >
          {{ name(code) }}
        </button>
      </li>
    </ol>
  </nav>
  <section
    class="lineage-plot min-w-0 overflow-hidden rounded-xl border"
    aria-label="指标下钻关系图"
  >
    <header class="flex flex-wrap items-center justify-between gap-3 border-b bg-card px-5 py-3">
      <h3 class="flex items-center gap-2 text-sm font-semibold">
        <GitBranch class="size-4 text-slate-500" />业务下钻
        <span class="text-xs font-normal text-muted-foreground">同级指标不可直接加总</span>
      </h3>
      <label v-if="children.length > pageSize || search" class="relative w-60 max-w-full">
        <Search
          class="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <input
          v-model="search"
          type="search"
          aria-label="搜索下级名称、编号"
          placeholder="搜索下级名称、编号"
          class="form-control h-8! pl-8! text-xs!"
        />
      </label>
    </header>
    <details
      v-if="visibleRelations.length"
      class="px-5 py-2 text-xs leading-5 text-muted-foreground"
    >
      <summary class="cursor-pointer">分类依据 · {{ visibleRelations.length }} 条关系</summary>
      <p v-for="item in visibleRelations" :key="item.id" class="break-words">
        {{ relationStatusLabel(item) }} · {{ name(item.parent) }} →
        {{
          item.children
            .filter(
              (code) => code === selected || (item.parent === selected && children.includes(code)),
            )
            .map(name)
            .join("、")
        }}
        · {{ item.source || "依据未填写" }}
      </p>
    </details>
    <div class="lineage-scroll">
      <div ref="board" class="lineage-board" :data-columns="columns.length">
        <div
          class="lineage-groups"
          :style="{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }"
        >
          <p v-for="column in columns" :key="`heading-${column.role}`" class="lineage-heading">
            {{ column.label }}
            <span v-if="column.count !== undefined" class="lineage-count"
              ><template v-if="column.role === 'child' && search.trim()"
                >{{ filteredChildren.length }} / </template
              >{{ column.count }}</span
            >
          </p>
          <div
            v-for="column in columns"
            :key="column.role"
            class="lineage-column"
            role="group"
            :aria-label="column.label"
          >
            <template v-for="code in column.codes" :key="code">
              <div
                class="lineage-node"
                :class="{
                  'lineage-current': column.role === 'current',
                  'lineage-link': column.role !== 'current',
                  'has-parent': parents.length,
                  'has-child': filteredChildren.length,
                  'formula-selected': selectedFormula?.row.parent === code,
                }"
                :data-role="column.role"
                :data-metric-node="code"
                :aria-current="column.role === 'current' ? 'true' : undefined"
              >
                <template v-if="column.role === 'current'">
                  <ChartNoAxesColumnIncreasing class="lineage-icon" aria-hidden="true" />
                  <div class="lineage-copy">
                    <strong>{{ name(code) }}</strong
                    ><span>{{ code }}</span>
                  </div>
                </template>
                <button
                  v-else
                  type="button"
                  class="lineage-navigate"
                  :aria-label="`查看${column.label}指标：${name(code)}（${code}）`"
                  @click="emit('select', code)"
                >
                  <span class="lineage-copy">
                    <strong>{{ name(code) }}</strong
                    ><span>{{ code }}</span>
                  </span>
                  <span
                    v-if="column.role === 'child' && hierarchy.children.has(code)"
                    class="text-xs whitespace-nowrap text-blue-700"
                  >
                    {{ hierarchy.children.get(code)?.size }} 个下级
                  </span>
                  <ChevronRight class="size-3.5 shrink-0 text-slate-500" aria-hidden="true" />
                </button>
                <button
                  v-if="column.role !== 'parent' && formulas.has(code)"
                  class="formula-trigger"
                  type="button"
                  :aria-label="`查看公式：${name(code)}（${code}）`"
                  :aria-pressed="selectedFormula?.row.parent === code"
                  :aria-controls="formulaSection"
                  @click="showFormula(code)"
                >
                  查看公式<ArrowDown class="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </template>
            <p v-if="!column.codes.length" class="text-center text-sm text-muted-foreground">
              没有匹配的下级指标
            </p>
          </div>
        </div>
        <svg class="lineage-edges" aria-hidden="true" focusable="false">
          <path
            v-for="edge in wires"
            :key="`${edge.from}:${edge.to}`"
            :data-from="edge.from"
            :data-to="edge.to"
            :d="edge.d"
          />
        </svg>
      </div>
    </div>
    <p
      v-if="columns.length === 1"
      class="border-t px-4 py-2 text-center text-sm text-muted-foreground"
    >
      暂无已维护的上下级关系。
    </p>
    <div
      v-if="parentPages > 1"
      aria-label="直接上级分页"
      class="flex items-center justify-end gap-2 border-t px-3 py-2 text-xs"
    >
      <span>直接上级 · 第 {{ parentPage }} / {{ parentPages }} 页</span>
      <BaseButton
        size="icon"
        variant="outline"
        aria-label="上一页上级"
        :disabled="parentPage === 1"
        @click="parentPage--"
        ><ChevronLeft
      /></BaseButton>
      <BaseButton
        size="icon"
        variant="outline"
        aria-label="下一页上级"
        :disabled="parentPage === parentPages"
        @click="parentPage++"
        ><ChevronRight
      /></BaseButton>
    </div>
    <ListPagination
      v-if="childPages > 1"
      aria-label="直接下级分页"
      :page="childPage"
      :page-size="pageSize"
      :total-items="filteredChildren.length"
      :total-pages="childPages"
      @change="childPage = $event"
    />
    <MetricFormulaFlow
      :id="formulaSection"
      :formula="selectedFormula?.row"
      :position="position"
      :total="choices.length"
      :by-code="byCode"
      :name="name"
      @move="moveFormula"
    />
  </section>
</template>

<style scoped>
.lineage-plot {
  --wire: #829dd9;
  border-color: #dce3ed;
}
.lineage-scroll {
  overflow: auto;
  background: radial-gradient(#d8e1f0 0.8px, transparent 1px) 8px 8px / 16px 16px #f8fafd;
}
.lineage-board {
  position: relative;
  display: grid;
  align-items: center;
  min-height: 245px;
  padding: 19px clamp(21px, 4.4%, 62px) 21px;
}
.lineage-board[data-columns="3"] {
  min-width: 600px;
}
.lineage-board[data-columns="1"] {
  min-height: 165px;
}
.lineage-groups {
  position: relative;
  z-index: 1;
  display: grid;
  align-items: center;
  width: 100%;
  max-width: 910px;
  margin: auto;
  gap: 9px clamp(52px, 10%, 132px);
}
.lineage-board[data-columns="3"] .lineage-groups {
  max-width: 1050px;
  column-gap: clamp(38px, 6%, 100px);
}
.lineage-board[data-columns="1"] .lineage-groups {
  max-width: 290px;
}
.lineage-heading {
  display: flex;
  align-items: center;
  gap: 7px;
  color: #546379;
  font-size: 12px;
  font-weight: 600;
}
.lineage-count {
  min-width: 18px;
  padding: 0 5px;
  border-radius: 5px;
  background: #e9eef6;
  color: #485b79;
  font-size: 11px;
  line-height: 17px;
  text-align: center;
  font-variant-numeric: tabular-nums;
}
.lineage-column {
  display: grid;
  align-content: center;
  gap: 8px;
  min-width: 0;
}
.lineage-node {
  position: relative;
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-width: 0;
  min-height: 56px;
  padding: 8px 12px;
  text-align: left;
  border: 1px solid #ccd6e4;
  border-radius: 9px;
  background: #fff;
  box-shadow: 0 2px 4px #1f33540a;
}
.lineage-copy {
  display: grid;
  flex: 1 1 110px;
  gap: 3px;
  min-width: 0;
  overflow-wrap: anywhere;
}
.lineage-copy strong {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  color: #24354a;
}
.lineage-copy > span {
  font:
    11px/1.4 var(--font-mono),
    monospace;
  color: #5a6980;
}
.lineage-current {
  min-height: 82px;
  flex-wrap: wrap;
  border: 1.5px solid #6e8fda;
  background: #f1f5ff;
  box-shadow:
    0 0 0 3px #e5ecfc,
    0 3px 6px #294b8010;
}
.lineage-current strong {
  color: #223e7e;
  font-size: 17px;
}
.lineage-current .lineage-copy > span {
  color: #4c6090;
}
.lineage-icon {
  width: 33px;
  height: 33px;
  padding: 7px;
  flex-shrink: 0;
  border-radius: 8px;
  background: #385eb9;
  color: #fff;
}
.lineage-link {
  gap: 6px;
  flex-wrap: wrap;
}
.lineage-navigate {
  display: flex;
  flex: 1 1 135px;
  align-items: center;
  gap: 5px;
  min-width: 0;
  text-align: left;
  cursor: pointer;
}
.lineage-navigate::after {
  position: absolute;
  inset: 0;
  content: "";
  border-radius: 9px;
}
.formula-trigger {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 4px 7px;
  border-radius: 5px;
  color: #086856;
  background: #e7f6f1;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.formula-trigger:hover {
  background: #d4f1e9;
}
.lineage-link:hover,
.lineage-link:focus-within {
  background: #f4f7ff;
  border-color: #7393da;
}
.lineage-link.formula-selected {
  background: #ecf9f5;
  border-color: #4b9e90;
  box-shadow: 0 0 0 2px #4b9e9021;
}
.formula-trigger[aria-pressed="true"] {
  background: #d4f1e9;
}
.lineage-navigate:focus-visible,
.formula-trigger:focus-visible {
  outline: 2px solid #385fb6;
  outline-offset: 3px;
}
.lineage-node::before,
.lineage-node::after {
  position: absolute;
  top: 50%;
  width: 8px;
  height: 8px;
  transform: translate(-50%, -50%);
  border: 1px solid var(--wire);
  border-radius: 50%;
  background: white;
}
.lineage-link[data-role="child"]::before,
.lineage-current.has-parent::before {
  content: "";
  left: 0;
}
.lineage-link[data-role="parent"]::after,
.lineage-current.has-child::after {
  content: "";
  left: 100%;
}
.lineage-edges {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.lineage-edges path {
  fill: none;
  stroke: var(--wire);
  stroke-width: 1.8;
  stroke-linejoin: round;
  stroke-linecap: round;
}
@media (max-width: 1180px) {
  .lineage-board[data-columns="3"] .lineage-icon {
    display: none;
  }
  .lineage-board[data-columns="3"] .lineage-node {
    padding: 11px 12px;
    gap: 6px;
  }
}
</style>
