<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import { listInquiryTools } from "@/lib/api"

const scopes: Record<string, string> = {
  metric_search: "查找正式指标与关联口径，不返回业务数值。",
  metric_query: "按正式指标、授权机构和期间查询。",
  metric_availability: "核对可查询日期，不替换用户指定的统计期。",
  topic_query: "执行本轮适用且已启用的查询方案。",
  analysis_read: "回读本人会话中的结果，重新校验访问权限。",
  analysis_calculate: "基于已核验的事实进行受控计算。",
  analysis_chart: "用已有结果选图，不补写缺失数据。",
  analysis_answer: "核验查询、计算和引用后交付回答。",
  business_skill_read: "读取当前接入的分析方法，不执行脚本。",
  business_knowledge_search: "搜索已启用业务知识，不能代替正式指标和事实。",
  session_history_read: "查阅当前会话的授权历史。",
  respond_without_business_action: "处理澄清、口径说明等无需新增取数的交互。",
}
const items = ref<{ name: string; label: string }[]>([])
const error = ref("")
const loading = ref(false)
const controller = new AbortController()
async function load() {
  error.value = ""
  loading.value = true
  try {
    items.value = (await listInquiryTools(controller.signal)).items
  } catch (reason) {
    if (!controller.signal.aborted)
      error.value = reason instanceof Error ? reason.message : "工具说明加载失败。"
  } finally {
    loading.value = false
  }
}
onMounted(load)
onBeforeUnmount(() => controller.abort())
</script>

<template>
  <section aria-label="工具说明" class="space-y-4 rounded-lg border p-5">
    <header class="flex items-center justify-between gap-3">
      <div>
        <h2 class="font-semibold">问数工具与调用范围</h2>
        <p class="mt-1 text-sm text-muted-foreground">
          当前服务注册的问数工具。每轮根据权限、已取得的事实和执行阶段决定可调用范围。
        </p>
      </div>
      <BaseButton variant="outline" :disabled="loading" @click="load">刷新</BaseButton>
    </header>
    <BaseAlert v-if="error" title="工具说明不可用" variant="destructive">{{ error }}</BaseAlert>
    <p v-else-if="loading" class="text-sm text-muted-foreground">正在读取工具…</p>
    <dl v-else class="divide-y text-sm">
      <div
        v-for="item in items"
        :key="item.name"
        class="grid items-center gap-4 py-3 lg:grid-cols-[240px_1fr]"
      >
        <dt>
          {{ item.label
          }}<code class="mt-1 block text-xs text-muted-foreground">{{ item.name }}</code>
        </dt>
        <dd>{{ scopes[item.name] ?? "遵循本轮授权和工具参数约束。" }}</dd>
      </div>
    </dl>
  </section>
</template>
