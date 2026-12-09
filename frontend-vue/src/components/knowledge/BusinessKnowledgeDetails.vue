<script setup lang="ts">
import { computed } from "vue"
import { RouterLink } from "vue-router"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import { copyQueryPolicy, hasCustomQueryPolicy, queryDateLabels } from "@/lib/businessKnowledge"
import type { BusinessKnowledgeItem, MetricItem } from "@/types/api"

const props = withDefaults(
  defineProps<{
    item: BusinessKnowledgeItem | null
    metrics: MetricItem[]
    busy?: boolean
  }>(),
  { busy: false },
)
const emit = defineEmits<{ close: []; edit: [item: BusinessKnowledgeItem] }>()
const isPlan = computed(() => props.item?.batch_query_enabled === true)
const metricByCode = computed(
  () => new Map(props.metrics.map((metric) => [metric.metric_code, metric])),
)
const policy = computed(() => props.item?.query_policy ?? copyQueryPolicy())
const metricName = (code: string) => metricByCode.value.get(code)?.metric_name || code
</script>

<template>
  <BaseModal
    v-if="item"
    :open="true"
    :busy="busy"
    size="lg"
    :title="isPlan ? '查询方案详情' : '业务知识详情'"
    :description="
      isPlan ? '查看适用场景、回答要点和关联指标。' : '查看业务含义、分析方法和适用边界。'
    "
    @update:open="
      (value) => {
        if (!value) emit('close')
      }
    "
  >
    <div class="space-y-5">
      <div class="space-y-2">
        <h3 class="break-words font-medium">{{ item.title }}</h3>
        <BaseBadge :variant="item.enabled ? 'success' : 'secondary'">{{
          item.enabled ? "已启用" : "已停用"
        }}</BaseBadge>
      </div>
      <div class="space-y-2">
        <h4 class="text-sm font-medium">{{ isPlan ? "适用场景与回答说明" : "知识内容" }}</h4>
        <p class="whitespace-pre-wrap break-words text-sm leading-6">{{ item.text }}</p>
      </div>
      <div class="space-y-2">
        <h4 class="text-sm font-medium">{{ isPlan ? "关联指标" : "相关指标（选填）" }}</h4>
        <p class="text-xs leading-5 text-muted-foreground">
          {{
            isPlan
              ? "这些指标组成方案的取数范围，机构与期间以用户的问题为准。"
              : "关联用于帮助检索并在指标详情中展示，不代表必须查询；通用分析方法无需关联指标。"
          }}
        </p>
        <ul v-if="item.metric_codes?.length" class="divide-y">
          <li v-for="code in item.metric_codes" :key="code" class="py-2 text-sm">
            <RouterLink
              :to="{ path: '/metrics', query: { metric: code } }"
              class="block break-words rounded-sm text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring"
              @click="emit('close')"
            >
              <span>{{ metricByCode.get(code)?.metric_name || "指标名称暂不可用" }}</span>
              <span class="mt-1 block break-all text-xs text-muted-foreground">{{ code }}</span>
            </RouterLink>
          </li>
        </ul>
        <p v-else class="text-sm text-muted-foreground">未关联指标。</p>
      </div>
      <BaseDisclosure
        v-if="isPlan"
        class="rounded-lg border p-3"
        trigger-class="text-sm font-medium"
        content-class="mt-3"
      >
        <template #trigger>
          取数与比较规则
          <BaseBadge v-if="hasCustomQueryPolicy(policy)" variant="secondary" class="ml-1"
            >已配置</BaseBadge
          >
        </template>
        <dl
          class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 break-words text-sm leading-6"
        >
          <dt class="text-muted-foreground">默认取数日期</dt>
          <dd>{{ queryDateLabels[policy.date_policy] }}</dd>
          <dt class="text-muted-foreground">单机构取数日期</dt>
          <dd>
            {{
              policy.single_org_date_policy
                ? queryDateLabels[policy.single_org_date_policy]
                : "沿用默认取数日期"
            }}
          </dd>
          <dt class="text-muted-foreground">用于确定共同统计日</dt>
          <dd>{{ policy.core_metric_codes.map(metricName).join("、") || "全部关联指标" }}</dd>
          <dt class="text-muted-foreground">用于展示最低值机构</dt>
          <dd>
            {{ policy.rank_metric_codes.map(metricName).join("、") || "前 4 个关联指标" }}
          </dd>
          <dt class="text-muted-foreground">成对比较指标</dt>
          <dd>
            <ul v-if="policy.compare_pairs.length">
              <li
                v-for="[left, right] in policy.compare_pairs"
                :key="JSON.stringify([left, right])"
              >
                {{ metricName(left) }} 与 {{ metricName(right) }}
              </li>
            </ul>
            <template v-else>未设置</template>
          </dd>
        </dl>
      </BaseDisclosure>
    </div>
    <template #footer>
      <BaseButton variant="outline" :disabled="busy" @click="emit('close')">关闭</BaseButton>
      <BaseButton :disabled="busy" @click="emit('edit', item)">{{
        isPlan ? "编辑方案" : "编辑知识"
      }}</BaseButton>
    </template>
  </BaseModal>
</template>
