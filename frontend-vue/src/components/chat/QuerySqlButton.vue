<script setup lang="ts">
import AnswerAction from "./AnswerAction.vue"
import { CodeXml } from "@lucide/vue"
import { onDeactivated, ref } from "vue"
import QuerySqlPanel from "./QuerySqlPanel.vue"
import type { QuerySqlReference } from "@/types/querySql"

defineProps<{ references: QuerySqlReference[] }>()
const isOpen = ref(false)

onDeactivated(() => {
  isOpen.value = false
})
</script>

<template>
  <AnswerAction
    v-if="references.length"
    aria-haspopup="dialog"
    :aria-expanded="isOpen"
    @click="isOpen = true"
  >
    <CodeXml aria-hidden="true" />查看执行 SQL
    <span v-if="references.length > 1">· {{ references.length }} 项</span>
  </AnswerAction>
  <QuerySqlPanel
    v-if="isOpen"
    :open="isOpen"
    :references="references"
    @update:open="isOpen = $event"
  />
</template>
