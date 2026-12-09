<script setup lang="ts">
import { computed } from "vue"
import { Plus, X } from "@lucide/vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseCheckbox from "@/components/ui/BaseCheckbox.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import {
  copyQueryPolicy,
  hasCustomQueryPolicy,
  MAX_COMPARISON_PAIRS,
  queryDateLabels,
} from "@/lib/businessKnowledge"
import type { QueryPlanDatePolicy, QueryPlanPolicy } from "@/types/api"

const props = defineProps<{
  modelValue?: QueryPlanPolicy | null
  metrics: { value: string; label: string }[]
  disabled?: boolean
}>()
const emit = defineEmits<{
  "update:modelValue": [policy: QueryPlanPolicy]
  loadMetrics: []
}>()
const policy = computed(() => props.modelValue ?? copyQueryPolicy())
const dateOptions = (Object.keys(queryDateLabels) as QueryPlanDatePolicy[]).map((value) => ({
  value,
  label: queryDateLabels[value],
}))
const singleDateOptions = [{ value: "inherit" as const, label: "沿用默认取数日期" }, ...dateOptions]
function update<K extends keyof QueryPlanPolicy>(key: K, value: QueryPlanPolicy[K]) {
  emit("update:modelValue", { ...policy.value, [key]: value })
}
function toggleMetric(
  key: "core_metric_codes" | "rank_metric_codes",
  code: string,
  checked: boolean,
) {
  const current = policy.value[key]
  update(key, checked ? [...current, code] : current.filter((item) => item !== code))
}
function setPair(index: number, side: 0 | 1, code: string) {
  update(
    "compare_pairs",
    policy.value.compare_pairs.map(([left, right], i) =>
      i !== index ? [left, right] : side === 0 ? [code, right] : [left, code],
    ),
  )
}
</script>

<template>
  <BaseDisclosure
    class="rounded-lg border p-3"
    trigger-class="text-sm font-medium"
    content-class="mt-3 grid gap-4"
    @update:open="
      (open) => {
        if (open) emit('loadMetrics')
      }
    "
  >
    <template #trigger>
      取数与比较规则
      <BaseBadge v-if="hasCustomQueryPolicy(policy)" variant="secondary" class="ml-1"
        >已配置</BaseBadge
      >
    </template>
    <p class="text-xs text-muted-foreground">用户未指定日期时，按以下规则取数。</p>
    <div class="grid grid-cols-2 gap-3">
      <label class="form-field"
        >默认取数日期
        <BaseSelect
          :model-value="policy.date_policy"
          :options="dateOptions"
          :disabled="disabled"
          aria-label="默认取数日期"
          @update:model-value="update('date_policy', $event)"
        />
      </label>
      <label class="form-field"
        >单机构取数日期
        <BaseSelect
          :model-value="policy.single_org_date_policy ?? 'inherit'"
          :options="singleDateOptions"
          :disabled="disabled"
          aria-label="单机构取数日期"
          @update:model-value="
            update('single_org_date_policy', $event === 'inherit' ? null : $event)
          "
        />
      </label>
    </div>
    <template v-if="metrics.length">
      <div>
        <h4 class="text-sm font-medium">指标用途</h4>
        <p class="my-1 text-xs leading-5 text-muted-foreground">
          取共同统计日时，按勾选的指标确定日期，留空时采用全部关联指标。查询超过 20
          家机构时，每项排序指标优先展示数值最低的 5 家，留空时按前 4 个关联指标排序。
        </p>
        <div class="max-h-60 overflow-y-auto rounded-md border">
          <table class="w-full text-sm">
            <thead class="sticky top-0 bg-muted text-xs">
              <tr>
                <th scope="col" class="px-2 py-2 text-left">关联指标</th>
                <th scope="col" class="w-28 p-1.5">用于确定共同统计日</th>
                <th scope="col" class="w-32 p-1.5">用于展示最低值机构<br />（最多 4 项）</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="metric in metrics" :key="metric.value" class="border-t">
                <th scope="row" class="break-words px-2 py-1.5 text-left font-normal">
                  {{ metric.label }}
                </th>
                <td class="text-center">
                  <BaseCheckbox
                    :aria-label="metric.label + '用于确定共同统计日'"
                    :disabled="disabled"
                    :model-value="policy.core_metric_codes.includes(metric.value)"
                    @update:model-value="toggleMetric('core_metric_codes', metric.value, $event)"
                  />
                </td>
                <td class="text-center">
                  <BaseCheckbox
                    :aria-label="metric.label + '用于展示最低值机构'"
                    :disabled="
                      disabled ||
                      (policy.rank_metric_codes.length >= 4 &&
                        !policy.rank_metric_codes.includes(metric.value))
                    "
                    :model-value="policy.rank_metric_codes.includes(metric.value)"
                    @update:model-value="toggleMetric('rank_metric_codes', metric.value, $event)"
                  />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
      <div class="space-y-2">
        <h4 class="text-sm font-medium">成对比较指标（最多 {{ MAX_COMPARISON_PAIRS }} 组）</h4>
        <p class="text-xs leading-5 text-muted-foreground">
          选择需要对照的两项指标，按同日、同口径比较。若两项都是同一期间的变动值，还会统计首项为负且对照项为正的机构数。
        </p>
        <div
          v-for="(pair, index) in policy.compare_pairs"
          :key="index"
          class="flex items-center gap-2"
        >
          <BaseSelect
            :model-value="pair[0] || null"
            :options="metrics.filter((m) => m.value !== pair[1])"
            :aria-label="`第 ${index + 1} 组首项指标`"
            placeholder="选择首项指标"
            :disabled="disabled"
            @update:model-value="setPair(index, 0, $event)"
          />
          <span class="text-xs text-muted-foreground">与</span>
          <BaseSelect
            :model-value="pair[1] || null"
            :options="metrics.filter((m) => m.value !== pair[0])"
            :aria-label="`第 ${index + 1} 组对照指标`"
            placeholder="选择对照指标"
            :disabled="disabled"
            @update:model-value="setPair(index, 1, $event)"
          />
          <BaseButton
            variant="ghost"
            size="icon"
            :disabled="disabled"
            :aria-label="`移除第 ${index + 1} 组比较`"
            @click="
              update(
                'compare_pairs',
                policy.compare_pairs.filter((_, i) => i !== index),
              )
            "
            ><X
          /></BaseButton>
        </div>
        <BaseButton
          size="sm"
          variant="outline"
          :disabled="
            disabled || metrics.length < 2 || policy.compare_pairs.length >= MAX_COMPARISON_PAIRS
          "
          @click="update('compare_pairs', [...policy.compare_pairs, ['', '']])"
          ><Plus />添加比较组</BaseButton
        >
      </div>
    </template>
    <p v-else class="text-xs text-muted-foreground">
      选择关联指标后，可设置共同统计日、机构排序和成对比较。
    </p>
  </BaseDisclosure>
</template>
