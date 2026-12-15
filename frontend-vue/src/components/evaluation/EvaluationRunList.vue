<script setup lang="ts">
import { computed, ref } from "vue"
import BaseSearch from "@/components/ui/BaseSearch.vue"
import ManagementRowActions from "@/components/ManagementRowActions.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import EvaluationStatusBadge from "./EvaluationStatusBadge.vue"
import {
  cancellationUnconfirmed,
  evaluationDate,
  evaluationSummary,
  isActiveRun,
} from "@/lib/evaluation"
import type { EvaluationRun } from "@/types/evaluation"
const props = defineProps<{ runs: EvaluationRun[]; selectedId: string; busy: boolean }>()
const emit = defineEmits<{
  select: [id: string]
  cancel: [run: EvaluationRun]
  delete: [run: EvaluationRun]
}>()
const keyword = ref("")
const shown = computed(() =>
  props.runs.filter((run) =>
    `${run.name} ${run.version_label} ${run.dataset.name}`
      .toLocaleLowerCase()
      .includes(keyword.value.trim().toLocaleLowerCase()),
  ),
)

const summaries = computed(
  () => new Map(shown.value.map((run) => [run.id, evaluationSummary(run)])),
)
</script>
<template>
  <section aria-label="测评批次列表" tabindex="-1">
    <div class="list-toolbar">
      <BaseSearch v-model="keyword" label="搜索测评批次" placeholder="搜索批次、版本或问题集" />
      <span v-if="keyword.trim()" class="text-xs text-muted-foreground" role="status"
        >匹配 {{ shown.length }} 条</span
      >
    </div>
    <div v-if="!shown.length" class="evaluation-empty">
      <h3>{{ runs.length ? "没有匹配的批次" : "还没有测评批次" }}</h3>
      <p v-if="!runs.length">请先创建问题集，再发起测评。</p>
    </div>
    <div v-else class="overflow-x-auto">
      <table class="evaluation-table min-w-[850px]">
        <thead>
          <tr>
            <th>批次 / 版本</th>
            <th>问题集</th>
            <th>执行状态</th>
            <th>业务复核</th>
            <th>发起时间</th>
            <th scope="col" class="text-center!">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="run in shown" :key="run.id" :class="{ selected: run.id === selectedId }">
            <td>
              <button
                type="button"
                class="evaluation-link font-medium text-left"
                @click="emit('select', run.id)"
              >
                {{ run.name }}
              </button>
              <p class="evaluation-note">{{ run.version_label || "未登记版本说明" }}</p>
            </td>
            <td>
              {{ run.dataset.name }}
              <p class="evaluation-note">
                v{{ run.dataset.version }} · {{ summaries.get(run.id)?.total }} 轮
              </p>
            </td>
            <td>
              <EvaluationStatusBadge :status="run.status" batch />
              <p v-if="run.status !== 'deleting'" class="evaluation-note">
                {{ summaries.get(run.id)?.completed }}/{{ summaries.get(run.id)?.total }} 轮执行完成
              </p>
            </td>
            <td>
              <p v-if="run.status === 'deleting'" class="evaluation-note">部分记录可能已清理</p>
              <template v-else
                ><p>
                  {{ summaries.get(run.id)?.passed }} 通过 ·
                  {{ summaries.get(run.id)?.failed }} 未通过
                </p>
                <p class="evaluation-note">{{ summaries.get(run.id)?.pendingReview }} 待复核</p>
                <p v-if="summaries.get(run.id)?.missing.length" class="evaluation-note">
                  {{ summaries.get(run.id)?.missing.length }} 缺执行记录
                </p>
              </template>
            </td>
            <td class="text-xs">{{ evaluationDate(run.created_at) }}</td>
            <td class="align-middle!">
              <ManagementRowActions>
                <BaseButton variant="ghost" size="sm" @click="emit('select', run.id)"
                  >查看</BaseButton
                ><BaseButton
                  v-if="isActiveRun(run)"
                  variant="destructive"
                  size="sm"
                  :disabled="busy || (run.status === 'cancelling' && !cancellationUnconfirmed(run))"
                  @click="emit('cancel', run)"
                  >{{
                    cancellationUnconfirmed(run)
                      ? "重新确认停止"
                      : run.status === "cancelling"
                        ? "停止中"
                        : "停止"
                  }}</BaseButton
                >
                <BaseButton
                  v-else
                  variant="ghost"
                  size="sm"
                  class="text-destructive"
                  :disabled="busy"
                  @click="emit('delete', run)"
                  >{{ run.status === "deleting" ? "继续删除" : "删除" }}</BaseButton
                >
              </ManagementRowActions>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>
