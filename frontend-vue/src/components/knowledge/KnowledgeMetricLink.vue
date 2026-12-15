<script setup lang="ts">
import { RouterLink } from "vue-router"
import { useAuth } from "@/composables/useAuth"
import { canAccess } from "@/config/navigation"

defineProps<{ code: string }>()
defineEmits<{ open: [] }>()
const { user } = useAuth()
</script>

<template>
  <RouterLink
    v-if="canAccess(user, 'metrics')"
    :to="{ name: 'metrics', query: { metric: code } }"
    class="hover:underline"
    @click="$emit('open')"
    ><slot
  /></RouterLink>
  <span v-else><slot /></span>
</template>
