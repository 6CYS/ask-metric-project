<script setup lang="ts">
import { ref } from "vue"
import { X } from "@lucide/vue"
import {
  DialogRoot,
  DialogPortal,
  DialogOverlay,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from "reka-ui"
import BaseButton from "./BaseButton.vue"

defineProps<{ open: boolean; title: string; description?: string; contentClass?: string }>()
const emit = defineEmits<{ "update:open": [open: boolean]; "close-auto-focus": [event: Event] }>()
const scrollElement = ref<HTMLElement>()
defineExpose({ scrollElement })
</script>

<template>
  <DialogRoot :open="open" @update:open="emit('update:open', $event)">
    <DialogPortal>
      <DialogOverlay class="base-drawer-overlay" />
      <DialogContent
        class="base-drawer-content"
        :class="contentClass"
        @close-auto-focus="emit('close-auto-focus', $event)"
      >
        <header class="base-drawer-header">
          <div>
            <DialogTitle class="base-drawer-title">{{ title }}</DialogTitle>
            <DialogDescription v-if="description" class="base-drawer-description">{{
              description
            }}</DialogDescription>
          </div>
          <div class="base-drawer-actions">
            <slot name="actions" />
            <DialogClose as-child>
              <BaseButton variant="ghost" size="icon" aria-label="关闭详情抽屉"><X /></BaseButton>
            </DialogClose>
          </div>
        </header>
        <div
          ref="scrollElement"
          class="base-drawer-scroll"
          data-drawer-scroll
          tabindex="0"
          aria-label="详情内容"
        >
          <slot />
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<style scoped>
.base-drawer-overlay {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  z-index: 50;
  background: #00000026;
}
.base-drawer-content {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 51;
  width: min(780px, 100vw);
  height: 100vh;
  height: 100dvh;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--background, white);
  color: var(--foreground, #18181b);
  border-left: 1px solid var(--border, #e7e7eb);
  box-shadow: -8px 0 32px #00000012;
  outline: none;
}
.base-drawer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex: none;
  padding: 18px 24px;
  border-bottom: 1px solid var(--border, #e7e7eb);
}
.base-drawer-title {
  font-size: 16px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.base-drawer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.base-drawer-description {
  font-size: 12px;
  color: var(--muted-foreground, #71717a);
  margin-top: 4px;
  overflow-wrap: anywhere;
}
.base-drawer-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-gutter: stable;
  padding: 20px 24px;
}
@media (max-width: 600px) {
  .base-drawer-header {
    padding: 14px 16px;
  }
  .base-drawer-scroll {
    padding: 16px;
  }
}
</style>
