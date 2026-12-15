<script setup lang="ts">
import type { Component } from "vue"
import { ChevronRight, CircleHelp, RefreshCw } from "@lucide/vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"

defineProps<{
  title: string
  refreshing?: boolean
  refreshDisabled?: boolean
  stats?: ReadonlyArray<{
    icon: Component
    title: string
    value?: string | number | null
    unit?: string
    tone?: "warning" | "danger" | ""
    text?: boolean
    hint?: string
  }>
}>()
defineEmits<{ refresh: [] }>()
</script>

<template>
  <header class="workspace-header">
    <div class="workspace-trail">
      <span>工作台</span><ChevronRight aria-hidden="true" />
      <h1>{{ title }}</h1>
    </div>
    <div class="workspace-heading" :class="{ 'with-navigation': $slots.default }">
      <slot />
      <div class="workspace-actions">
        <slot name="actions" />
        <BaseButton
          variant="ghost"
          :disabled="refreshing || refreshDisabled"
          @click="$emit('refresh')"
        >
          <RefreshCw :class="{ 'animate-spin': refreshing }" />刷新
        </BaseButton>
        <slot name="primary" />
      </div>
      <dl v-if="stats?.length" class="workspace-stats">
        <div v-for="stat in stats" :key="stat.title">
          <dt>
            <component :is="stat.icon" aria-hidden="true" />{{ stat.title }}
            <BaseTooltip v-if="stat.hint" :content="stat.hint" open-on-click>
              <button type="button" :aria-label="stat.title + '说明'"><CircleHelp /></button>
            </BaseTooltip>
          </dt>
          <dd :class="[stat.tone, { 'text-value': stat.text }]">
            {{ stat.value ?? "—" }}<small v-if="stat.unit">{{ stat.unit }}</small>
          </dd>
        </div>
      </dl>
    </div>
  </header>
</template>

<style>
.workspace-header {
  margin-bottom: 1rem;
  color: var(--foreground);
}
.workspace-trail {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: var(--workspace-header-height, 4rem);
  margin-inline: calc(-1 * var(--page-gutter, 0px));
  padding-inline: var(--page-gutter, 0px);
  border-bottom: 1px solid var(--border);
  color: var(--muted-foreground);
  font-size: 0.8125rem;
}
.workspace-trail h1 {
  font: inherit;
  color: var(--foreground);
  font-weight: 500;
}
.workspace-trail svg,
.workspace-stats dt svg {
  width: 1rem;
  height: 1rem;
  flex: none;
}
.workspace-heading {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  column-gap: 1.25rem;
  min-height: 3.625rem;
}
.workspace-heading.with-navigation::after {
  content: "";
  width: 100%;
  height: 1px;
  background: var(--border);
}
.workspace-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  margin-left: auto;
  gap: 0.5rem;
  padding-block: 0.625rem;
}
.workspace-header .workspace-actions > button {
  font-size: 0.875rem;
  font-weight: 500;
  line-height: 1.25rem;
}
.workspace-header .workspace-actions > button > svg {
  width: 1rem;
  height: 1rem;
}
.workspace-heading .workspace-tabs {
  display: flex;
  align-self: stretch;
  gap: 1.625rem;
  max-width: 100%;
  min-height: 3.625rem;
  flex-wrap: wrap;
}
.workspace-heading .workspace-tabs > button {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.4375rem;
  min-height: 2.75rem;
  border-bottom: 2px solid transparent;
  padding-top: 2px;
  margin-bottom: -1px;
  font-size: 1rem;
  line-height: 1.5;
  font-weight: 400;
  white-space: nowrap;
  background: transparent;
  color: var(--muted-foreground);
}
.workspace-heading .workspace-tabs > button:hover {
  color: var(--foreground);
}
.workspace-heading
  .workspace-tabs
  > button:is([data-state="active"], [aria-pressed="true"], [aria-current="page"]) {
  color: var(--foreground);
  font-weight: 600;
  border-color: currentColor;
}
.workspace-heading .workspace-tabs > button:focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
  border-radius: 4px;
}
.workspace-heading .workspace-tabs > button:disabled {
  cursor: default;
  opacity: 0.55;
}
.workspace-heading .tab-count {
  padding: 1px 6px;
  background: var(--muted);
  color: inherit;
  border-radius: 5px;
  font-size: 0.75rem;
  font-variant-numeric: tabular-nums;
}
.workspace-stats {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  order: -1;
  flex: 1 1 26rem;
  min-width: 0;
  margin: 1.25rem 0 0.375rem;
}
.workspace-heading.with-navigation .workspace-stats {
  order: 1;
  flex-basis: 100%;
}
.workspace-stats > div + div {
  border-left: 1px solid var(--border);
  padding-left: 1.5rem;
}
.workspace-stats dt {
  display: flex;
  align-items: center;
  gap: 0.4375rem;
  font-size: 0.8125rem;
  line-height: 1.125rem;
  color: var(--muted-foreground);
}
.workspace-stats dd {
  font-size: 1.5625rem;
  line-height: 1.875rem;
  font-weight: 600;
  margin: 0.3125rem 0 0;
  font-variant-numeric: tabular-nums;
}
.workspace-stats dd.text-value {
  font-size: 1rem;
  overflow-wrap: anywhere;
}
.workspace-stats dd small {
  line-height: 1;
  margin-left: 5px;
  font-size: 0.8125rem;
  font-weight: 400;
  color: var(--muted-foreground);
}
.workspace-stats dd.warning {
  color: #95651d;
}
.workspace-stats dd.danger {
  color: var(--destructive);
}
@media (max-width: 1120px) {
  .workspace-heading .workspace-tabs {
    gap: 1rem;
  }
  .workspace-stats > div + div {
    padding-left: 0.875rem;
  }
}
@media (max-width: 680px) {
  .workspace-heading .workspace-tabs {
    row-gap: 0;
  }
  .workspace-stats {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-flow: row;
    row-gap: 0.875rem;
  }
  .workspace-stats > div:nth-child(odd) {
    padding-left: 0;
    border-left: 0;
  }
}
</style>
