<script setup lang="ts">
import { computed } from "vue"
import BaseCheckbox from "@/components/ui/BaseCheckbox.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import { checks, dimensions, scored, vetoes } from "@/lib/evaluationScoring"
import type { EvaluationScorecard } from "@/types/evaluation"
const card = defineModel<EvaluationScorecard>({ required: true })
defineProps<{ disabled: boolean }>()
const score = computed(() => scored(card.value))
const choices = [
  { label: "未评", value: "" },
  { label: "是", value: "yes" },
  { label: "否", value: "no" },
  { label: "不适用", value: "na" },
] as const
function setVeto(key: string, on: boolean) {
  card.value.vetoes = on ? [...card.value.vetoes, key] : card.value.vetoes.filter((v) => v !== key)
}
</script>
<template>
  <div class="space-y-4">
    <div class="flex flex-wrap gap-3 items-baseline">
      <h3>业务正确性与综合评分</h3>
      <strong>{{ score === null ? "评分未完成" : score + " / 100 分" }}</strong>
      <span class="evaluation-note"
        >按适用权重折算。通过须核对真实回执，前三项至少评一项，适用的核心项不能为零。</span
      >
    </div>
    <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
      <label v-for="[key, name, max] in dimensions" :key="key" class="form-field">
        {{ name }} · {{ max }}
        <BaseSelect
          :aria-label="name"
          :disabled="disabled"
          :model-value="card.scores[key] ?? ''"
          :options="[
            { value: '', label: '未评' },
            { value: 'na', label: '不适用' },
            ...Array.from({ length: max + 1 }, (_, i) => ({
              value: max - i,
              label: max - i + ' 分',
            })),
          ]"
          @update:model-value="
            card.scores[key] = typeof $event === 'number' ? $event : $event === 'na' ? 'na' : null
          "
        />
      </label>
    </div>
    <div v-for="[section, items] in checks" :key="section" class="space-y-2 border-t pt-3">
      <h3>
        {{ section
        }}<span v-if="section === '图表'" class="ml-3 text-xs font-normal text-muted-foreground"
          >单值或明确不要图时，可将图表及相关检查标为不适用。</span
        >
      </h3>
      <div class="grid gap-x-5 gap-y-2 lg:grid-cols-2 xl:grid-cols-3">
        <label
          v-for="[key, label] in items"
          :key="key"
          class="grid items-center gap-2 text-sm grid-cols-[1fr_7rem]"
        >
          {{ label
          }}<BaseSelect
            :aria-label="label"
            :model-value="card.quality[key] ?? ''"
            :options="choices"
            :disabled="disabled"
            @update:model-value="card.quality[key] = $event || null"
          />
        </label>
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-4 border-t pt-3 text-sm">
      <h3>一票否决</h3>
      <label v-for="[key, label] in vetoes" :key="key" class="inline-flex items-center gap-2">
        <BaseCheckbox
          :aria-label="label"
          :disabled="disabled"
          :model-value="card.vetoes.includes(key)"
          @update:model-value="setVeto(key, $event)"
        />{{ label }}
      </label>
      <strong v-if="card.vetoes.length" class="text-destructive">已否决，业务未通过</strong>
    </div>
  </div>
</template>
