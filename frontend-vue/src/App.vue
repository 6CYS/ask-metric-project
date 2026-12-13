<script setup lang="ts">
import { RouterView } from "vue-router"
import { useAuth } from "@/composables/useAuth"

const { user } = useAuth()
</script>

<template>
  <RouterView v-slot="{ Component, route }">
    <component :is="Component" v-if="!route.meta.requiresAuth" :key="route.name" />
    <!-- 退出或切换账号时一并销毁后台页面中的管理凭据和未保存草稿。 -->
    <KeepAlive v-else-if="user" :key="user.id">
      <component :is="Component" :key="route.name" />
    </KeepAlive>
  </RouterView>
</template>
