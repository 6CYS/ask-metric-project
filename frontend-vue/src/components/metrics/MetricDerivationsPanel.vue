<script setup lang="ts">
import { computed, ref, watch } from "vue"
import { Search } from "@lucide/vue"

import ListPagination from "@/components/ListPagination.vue"
import MetricCatalogText from "@/components/metrics/MetricCatalogText.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import type { MetricItem } from "@/types/api"

const props = defineProps<{
  items: MetricItem[]
  initialQuery: string
  initialCode: string
  initialPage?: number
  busy: boolean
}>()
const emit = defineEmits<{ inspect: [code: string, query: string, page: number] }>()
const search = ref(props.initialQuery)
const selectedCode = ref(props.initialCode)
const page = ref(1)
const pageSize = 8
const keyword = computed(() => search.value.trim().toLowerCase())
const collator = new Intl.Collator("zh-CN", { numeric: true })
const ordered = computed(() =>
  props.items
    .slice()
    .sort(
      (a, b) =>
        collator.compare(a.value_basis ?? "", b.value_basis ?? "") ||
        collator.compare(a.metric_code, b.metric_code),
    ),
)
const filtered = computed(() => {
  if (!keyword.value) return ordered.value
  const words = keyword.value.split(/\s+/)
  const exact: MetricItem[] = [],
    matches: MetricItem[] = []
  for (const item of ordered.value) {
    const text = [item.value_basis, item.metric_name, item.metric_code].join(" ").toLowerCase()
    if (!words.every((word) => text.includes(word))) continue
    if (
      [item.value_basis, item.metric_code].some((value) => value?.toLowerCase() === keyword.value)
    )
      exact.push(item)
    else matches.push(item)
  }
  return [...exact, ...matches]
})
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)))
const rows = computed(() =>
  filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize),
)
const selected = computed(() => filtered.value.find((m) => m.metric_code === selectedCode.value))
watch(
  () => [props.initialQuery, props.initialCode, props.initialPage] as const,
  ([query, code, requestedPage = 1]) => {
    search.value = query
    selectedCode.value = code
    page.value = Number.isInteger(requestedPage)
      ? Math.max(1, Math.min(pages.value, requestedPage))
      : 1
  },
  { immediate: true },
)
watch(pages, (max) => {
  page.value = Math.min(page.value, max)
})
function changeSearch(input: Event) {
  search.value = (input.target as HTMLInputElement).value
  selectedCode.value = ""
  page.value = 1
}
</script>

<template>
  <section class="space-y-4" aria-label="衍生指标列表">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <h3 class="text-sm font-semibold">
        {{ keyword ? "匹配的衍生指标" : "衍生指标" }}
        <span class="ml-1 rounded bg-muted px-1.5 py-0.5 text-xs">{{ filtered.length }}</span>
      </h3>
      <label v-if="items.length" class="relative block">
        <Search class="pointer-events-none absolute left-2.5 top-2 size-4 text-muted-foreground" />
        <input
          type="search"
          :value="search"
          aria-label="搜索取值方式、名称或编号"
          placeholder="搜索取值方式、名称或编号"
          class="form-control h-8 pl-8!"
          @input="changeSearch"
        />
      </label>
    </div>
    <div
      v-if="selected"
      class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/40 px-4 py-3"
    >
      <div class="min-w-0">
        <p class="text-xs text-muted-foreground">当前衍生指标</p>
        <p class="mt-1 break-words text-sm font-semibold">{{ selected.metric_name }}</p>
        <p class="mt-1 break-all font-mono text-xs text-muted-foreground">
          {{ selected.metric_code }}
        </p>
      </div>
      <BaseButton
        size="sm"
        variant="outline"
        :disabled="busy"
        @click="emit('inspect', selected.metric_code, search, page)"
        >查看指标定义</BaseButton
      >
    </div>
    <div v-if="rows.length" class="overflow-hidden rounded-md border">
      <table class="w-full table-fixed text-left text-sm">
        <colgroup>
          <col class="w-[20%]" />
          <col />
          <col class="w-[34%]" />
          <col class="w-24" />
        </colgroup>
        <thead class="bg-muted text-xs text-muted-foreground">
          <tr>
            <th scope="col">取值方式</th>
            <th scope="col">衍生指标名称</th>
            <th scope="col">指标编号</th>
            <th scope="col">指标单位</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in rows" :key="item.metric_code" class="border-t">
            <td class="font-medium">
              <MetricCatalogText :text="item.value_basis || '—'" :query="keyword" />
            </td>
            <td>
              <button
                type="button"
                class="text-left font-medium hover:underline focus-visible:underline"
                :disabled="busy"
                @click="selectedCode = item.metric_code"
              >
                <MetricCatalogText :text="item.metric_name" :query="keyword" /></button
              ><span v-if="!item.enabled" class="ml-1 text-xs text-muted-foreground">已停用</span>
            </td>
            <td class="break-all font-mono text-xs text-muted-foreground">
              <MetricCatalogText :text="item.metric_code" :query="keyword" />
            </td>
            <td>{{ item.unit?.trim() || "未维护" }}</td>
          </tr>
        </tbody>
      </table>
      <ListPagination
        v-if="pages > 1"
        :page="page"
        :page-size="pageSize"
        :total-items="filtered.length"
        :total-pages="pages"
        @change="page = $event"
      />
    </div>
    <p v-else class="rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground">
      {{ keyword ? "没有符合搜索条件的衍生指标。" : "暂无衍生指标。" }}
    </p>
  </section>
</template>
<style scoped>
th,
td {
  padding: 0.75rem;
  overflow-wrap: anywhere;
}
</style>
