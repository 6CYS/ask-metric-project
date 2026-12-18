<script setup lang="ts">
import { watch } from "vue"
import { RouterView, useRoute, useRouter } from "vue-router"
import { clearCatalogCaches } from "@/lib/catalogCache"
import { canAccess } from "@/config/navigation"
import { useAuth } from "@/composables/useAuth"

const { user } = useAuth()
const route = useRoute()
const router = useRouter()
watch(user, async (current, previous) => {
  if (previous?.org_code !== current?.org_code ||
    previous?.can_query_all_organizations !== current?.can_query_all_organizations) clearCatalogCaches()
  if (current && route.meta.requiresAuth && !canAccess(current, String(route.name))) {
    await router.replace({ name: "chat" })
  }
})
</script>

<template>
  <RouterView v-slot="{ Component, route }">
    <component :is="Component" v-if="!route.meta.requiresAuth" :key="route.name" />
    <!-- 退出或切换账号时一并销毁后台页面中的管理凭据和未保存草稿。 -->
    <KeepAlive
      v-else-if="user && canAccess(user, String(route.name))"
      :key="JSON.stringify([user.id, user.role_code, user.modules, user.org_code, user.can_query_all_organizations])"
    >
      <component :is="Component" :key="route.name" />
    </KeepAlive>
  </RouterView>
</template>
