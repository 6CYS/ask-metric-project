<script setup lang="ts">
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseSearch from "@/components/ui/BaseSearch.vue"
import BaseSwitch from "@/components/ui/BaseSwitch.vue"
import LoadingSkeleton from "@/components/ui/LoadingSkeleton.vue"

defineProps<{
  title: string
  enabledOnly?: boolean
  isLoading: boolean
  isEmpty: boolean
  blockingError?: string
  refreshError?: string
  errorTitle: string
  refreshErrorTitle: string
  searchPlaceholder: string
  searchLabel: string
  matchCount: number
  emptyTitle: string
  emptyDescription?: string
}>()
const showDisabled = defineModel<boolean>("showDisabled", { required: true })
const search = defineModel<string>("search", { required: true })
</script>

<template>
  <section class="management-list" :aria-label="title">
    <BaseAlert v-if="blockingError" :title="errorTitle" variant="destructive">
      <template #icon><slot name="errorIcon" /></template>{{ blockingError }}
    </BaseAlert>
    <template v-else>
      <BaseAlert v-if="refreshError" class="mb-4" :title="refreshErrorTitle" variant="destructive">
        <template #icon><slot name="refreshIcon" /></template>{{ refreshError }}
      </BaseAlert>
      <div class="list-toolbar">
        <BaseSearch v-model="search" :label="searchLabel" :placeholder="searchPlaceholder" />
        <span v-if="!isLoading && search.trim()" role="status" class="text-xs text-muted-foreground"
          >匹配 {{ matchCount }} 条</span
        >
        <BaseSwitch v-if="!enabledOnly" v-model="showDisabled" label="显示已停用" class="list-switch" />
      </div>
      <LoadingSkeleton v-if="isLoading" :rows="6" />
      <div
        v-else-if="isEmpty"
        class="flex min-h-64 flex-col items-center justify-center gap-2 px-6 text-center"
      >
        <span class="mb-1 flex size-10 items-center justify-center rounded-lg bg-muted"
          ><slot name="emptyIcon"
        /></span>
        <h2 class="text-sm font-semibold">{{ emptyTitle }}</h2>
        <p v-if="emptyDescription" class="text-sm text-muted-foreground">{{ emptyDescription }}</p>
        <slot name="empty" />
      </div>
      <slot v-else />
    </template>
  </section>
</template>
