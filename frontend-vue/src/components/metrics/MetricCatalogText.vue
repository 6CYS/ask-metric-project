<script setup lang="ts">
import { computed } from "vue"
import { highlightParts } from "@/lib/metricCatalog"

const props = defineProps<{ text: string; query: string }>()
const parts = computed(() => highlightParts(props.text, props.query))
</script>

<template>
  <template v-for="(part, index) in parts" :key="index">
    <mark v-if="part.match" class="rounded-sm bg-amber-100 text-inherit">{{ part.text }}</mark>
    <template v-else>{{ part.text }}</template>
  </template>
</template>
