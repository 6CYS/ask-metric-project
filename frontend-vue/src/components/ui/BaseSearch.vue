<script setup lang="ts">
import { ref } from "vue"
import { Search, X } from "@lucide/vue"
import BaseButton from "./BaseButton.vue"

defineProps<{ label: string; placeholder?: string; disabled?: boolean; maxlength?: number }>()
const value = defineModel<string>({ required: true })
const input = ref<HTMLInputElement>()

function focus() {
  input.value?.focus()
}
function clear(event: MouseEvent | KeyboardEvent) {
  if ("isComposing" in event && event.isComposing) return
  if (!value.value) return
  event.preventDefault()
  event.stopPropagation()
  value.value = ""
  focus()
}
defineExpose({ focus })
</script>
<template>
  <div class="list-search">
    <Search aria-hidden="true" />
    <input
      ref="input"
      v-model="value"
      class="form-control"
      type="text"
      role="searchbox"
      :aria-label="label"
      :placeholder="placeholder || label"
      :disabled="disabled"
      :maxlength="maxlength"
      @keydown.esc="clear"
    />
    <BaseButton
      v-if="value"
      variant="ghost"
      size="icon"
      aria-label="清空搜索"
      :disabled="disabled"
      class="absolute top-1/2 right-0.5 -translate-y-1/2 text-muted-foreground"
      @click="clear"
      ><X
    /></BaseButton>
  </div>
</template>
