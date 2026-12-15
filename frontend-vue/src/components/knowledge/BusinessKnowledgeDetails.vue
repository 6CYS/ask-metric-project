<script setup lang="ts">
import { computed, onDeactivated } from "vue"
import KnowledgeMetricLink from "@/components/knowledge/KnowledgeMetricLink.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import { useKnowledgeHistory } from "@/composables/useKnowledgeHistory"
import type { KnowledgeDraft } from "@/lib/businessKnowledge"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseDisclosure from "@/components/ui/BaseDisclosure.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import { copyQueryPolicy, hasCustomQueryPolicy, queryDateLabels } from "@/lib/businessKnowledge"
import type { BusinessKnowledgeItem, MetricOption } from "@/types/api"

const props = withDefaults(
  defineProps<{
    item: BusinessKnowledgeItem | null
    metrics: MetricOption[]
    revision: string
    busy?: boolean
  }>(),
  { busy: false },
)
const emit = defineEmits<{
  close: []
  edit: [item: BusinessKnowledgeItem, draft?: KnowledgeDraft]
}>()
const { history, selected, options, draft, item, differentKind, loading, error, load, reset } =
  useKnowledgeHistory(props)
onDeactivated(reset)
const isPlan = computed(() => item.value?.batch_query_enabled === true)
const metricByCode = computed(
  () => new Map(props.metrics.map((metric) => [metric.metric_code, metric])),
)
const policy = computed(() => item.value?.query_policy ?? copyQueryPolicy())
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
      <div class="space-y-2 text-sm">
        <BaseButton
          v-if="!history"
          variant="outline"
          size="sm"
          :disabled="loading || busy"
          @click="load"
        >
          {{ loading ? "读取中…" : error ? "重试读取历史版本" : "查看历史版本" }}
        </BaseButton>
        <p v-if="error" role="alert" class="text-destructive">{{ error }}</p>
        <template v-if="history">
          <p v-if="!history.available" class="text-muted-foreground">文件存储只保留当前内容。</p>
          <template v-else>
            <label v-if="history.items.length" class="form-field"
              >最近 20 次配置中的不同版本
              <BaseSelect v-model="selected" :options="options" :disabled="busy" />
            </label>
            <p v-else class="text-muted-foreground">最近 20 次配置中未找到其他可查看版本。</p>
            <p v-if="history.skipped" role="status">
              已跳过 {{ history.skipped }} 个格式不兼容的配置版本。
            </p>
          </template>
          <p v-if="differentKind" role="status">条目类型已变化，此版本仅供查看。</p>
          <p v-else-if="draft" class="text-muted-foreground" role="status">
            正在查看历史内容。载入后保留当前启停状态，手动保存才会生效。
          </p>
        </template>
      </div>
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
            <KnowledgeMetricLink
              :code="code"
              class="block break-words rounded-sm text-primary underline-offset-4 focus-visible:outline-2 focus-visible:outline-ring"
              @open="emit('close')"
            >
              <span>{{ metricByCode.get(code)?.metric_name || "指标名称暂不可用" }}</span>
              <span v-if="metricByCode.get(code)?.enabled === false" class="ml-2 text-xs">已停用</span>
              <span class="mt-1 block break-all text-xs text-muted-foreground">{{ code }}</span>
            </KnowledgeMetricLink>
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
      <BaseButton
        v-if="props.item"
        :disabled="busy || differentKind"
        @click="emit('edit', props.item, draft)"
        >{{ draft ? "载入草稿" : isPlan ? "编辑方案" : "编辑知识" }}</BaseButton
      >
    </template>
  </BaseModal>
</template>
