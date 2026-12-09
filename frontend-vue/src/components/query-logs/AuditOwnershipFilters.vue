<script setup lang="ts">
import { useId } from "vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import type { AuditFacets } from "@/types/auditOwnership"
defineProps<{
  facets?: AuditFacets
  orgCode: string
  userId: string
  orgSearch: string
  userSearch: string
  disabled?: boolean
}>()
const fieldId = useId()
const emit = defineEmits<{
  "update:orgCode": [value: string]
  "update:userId": [value: string]
  "update:orgSearch": [value: string]
  "update:userSearch": [value: string]
}>()
</script>
<template>
  <div class="audit-ownership-filters">
    <fieldset
      class="audit-ownership-field"
      :disabled="disabled"
      :aria-describedby="`${fieldId}-help`"
    >
      <legend>提问人所属机构</legend>
      <div class="audit-ownership-controls">
        <label class="sr-only" :for="`${fieldId}-org`">搜索机构名称或机构码</label>
        <input
          :id="`${fieldId}-org`"
          class="form-control"
          :value="orgSearch"
          :disabled="disabled"
          placeholder="机构名称或编码"
          autocomplete="off"
          @input="emit('update:orgSearch', ($event.target as HTMLInputElement).value)"
        />
        <BaseSelect
          :model-value="orgCode"
          :options="[
            { value: '', label: '全部机构' },
            ...(facets?.organizations ?? []).map((i) => ({
              ...i,
              label: i.label + ' · ' + i.count + ' 个会话',
            })),
          ]"
          aria-label="选择归属机构"
          :disabled="disabled"
          @update:model-value="emit('update:orgCode', $event)"
        />
      </div>
    </fieldset>
    <fieldset
      class="audit-ownership-field"
      :disabled="disabled"
      :aria-describedby="`${fieldId}-help`"
    >
      <legend>创建用户</legend>
      <div class="audit-ownership-controls">
        <label class="sr-only" :for="`${fieldId}-user`">搜索用户账号或姓名</label>
        <input
          :id="`${fieldId}-user`"
          class="form-control"
          :value="userSearch"
          :disabled="disabled"
          placeholder="账号或姓名"
          autocomplete="off"
          @input="emit('update:userSearch', ($event.target as HTMLInputElement).value)"
        />
        <BaseSelect
          :model-value="userId"
          :options="[
            { value: '', label: orgCode ? '该机构全部用户' : '全部用户' },
            ...(facets?.users ?? []).map((i) => ({
              ...i,
              label: i.label + ' · ' + i.count + ' 个会话',
            })),
          ]"
          aria-label="选择创建用户"
          :disabled="disabled"
          @update:model-value="emit('update:userId', $event)"
        />
      </div>
    </fieldset>
    <small :id="`${fieldId}-help`">按机构码精确筛选，仅代表会话创建归属，不代表查询对象。</small>
  </div>
</template>
<style scoped>
.audit-ownership-filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 24px;
  width: 100%;
  min-width: 0;
}
.audit-ownership-field {
  flex: 1 1 380px;
  min-width: 0;
  margin: 0;
  padding: 0;
  border: 0;
}
.audit-ownership-field legend {
  margin-bottom: 8px;
  padding: 0;
  font-size: 12px;
  font-weight: 500;
  line-height: 18px;
  color: var(--muted-foreground);
}
.audit-ownership-controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 156px), 1fr));
  gap: 8px;
  min-width: 0;
}
.audit-ownership-controls :deep(.form-control) {
  width: 100%;
  min-width: 0;
  max-width: none;
  height: 36px;
  min-height: 36px;
  padding: 0 12px;
  font-size: 14px;
  line-height: 20px;
  color: var(--foreground);
  text-align: left;
}
.audit-ownership-controls input::placeholder {
  color: var(--muted-foreground);
  font-size: 13px;
  opacity: 1;
}
/* 只保留公共 form-control 的边框和光晕，避免日志页外轮廓叠加。 */
.audit-ownership-controls :deep(.form-control:focus-visible) {
  outline: none;
  outline-offset: 0;
}
.audit-ownership-filters small {
  flex: 1 0 100%;
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 18px;
}
</style>
