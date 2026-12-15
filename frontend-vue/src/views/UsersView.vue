<script setup lang="ts">
import { computed, onActivated, onDeactivated, ref, watch } from "vue"
import { Check, LockKeyhole } from "@lucide/vue"

import AppShell from "@/components/AppShell.vue"
import ListPagination from "@/components/ListPagination.vue"
import PageHeader from "@/components/PageHeader.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseCheckbox from "@/components/ui/BaseCheckbox.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseRadioGroup from "@/components/ui/BaseRadioGroup.vue"
import BaseSearch from "@/components/ui/BaseSearch.vue"
import { useAuth } from "@/composables/useAuth"
import { canAccess, navigationItems, roleLabels } from "@/config/navigation"
import { listUsers, updateUserAccess } from "@/lib/api"
import type { ManagedUser, ModuleKey, UserPage, UserRole } from "@/types/api"

const { user } = useAuth()
const pageSize = 15
const search = ref("")
const result = ref<UserPage>()
const loading = ref(false)
const loadError = ref("")
const feedback = ref("")
let request: AbortController | undefined

async function load(page = result.value?.page || 1, debounce = false) {
  request?.abort()
  const controller = new AbortController()
  request = controller
  loading.value = true
  feedback.value = ""
  loadError.value = ""
  try {
    if (debounce) await new Promise((resolve) => setTimeout(resolve, 250))
    if (controller.signal.aborted) return
    const data = await listUsers(search.value.trim(), page, pageSize, controller.signal)
    if (!controller.signal.aborted) result.value = data
  } catch (error) {
    if (!controller.signal.aborted)
      loadError.value = error instanceof Error ? error.message : "请求失败"
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}

watch(search, () => load(1, true))
onActivated(() => load())
onDeactivated(() => {
  request?.abort()
  editing.value = null
})

const editing = ref<ManagedUser | null>(null)
const role = ref<UserRole>("USER")
const selected = ref<ModuleKey[]>([])
const saving = ref(false)
const saveError = ref("")
const roles = computed(() =>
  (["USER", "ADMIN", "SYSTEM_ADMIN"] as const).map((value) => ({
    value,
    label: roleLabels[value],
    disabled: value === "SYSTEM_ADMIN" && !editing.value?.can_be_super_admin,
  })),
)
const isSuper = computed(() => role.value === "SYSTEM_ADMIN")
const options = computed(() =>
  navigationItems.filter((item) => item.routeName !== "users" || isSuper.value),
)

function changeRole(next: UserRole) {
  role.value = next
  selected.value =
    next === editing.value?.role_code
      ? [...editing.value.modules]
      : next === "ADMIN"
        ? [...(result.value?.admin_defaults ?? [])]
        : []
  saveError.value = ""
}

function edit(account: ManagedUser) {
  feedback.value = ""
  editing.value = account
  changeRole(account.role_code)
}

function toggle(key: ModuleKey | "chat" | "users", checked: boolean) {
  if (key === "chat" || key === "users" || isSuper.value) return
  selected.value = checked ? [...selected.value, key] : selected.value.filter((v) => v !== key)
}

async function save() {
  const target = editing.value
  if (!target || saving.value) return
  saving.value = true
  saveError.value = ""
  try {
    const updated = await updateUserAccess({
      user_id: target.id,
      role_code: role.value,
      modules: isSuper.value ? [] : selected.value,
    })
    if (editing.value !== target) return
    if (result.value)
      result.value.items = result.value.items.map((row) => (row.id === updated.id ? updated : row))
    feedback.value = updated.display_name + " 的权限已更新"
    editing.value = null
  } catch (error) {
    saveError.value = error instanceof Error ? error.message : "保存失败"
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <AppShell>
    <PageHeader title="用户管理" :refreshing="loading" :refresh-disabled="saving" @refresh="load()">
      <div class="list-toolbar mb-0! max-w-lg flex-1 py-3">
        <BaseSearch
          v-model="search"
          label="搜索用户"
          placeholder="搜索账号、姓名或所属机构"
          :maxlength="100"
        />
        <span v-if="result && !loadError" class="text-sm text-muted-foreground"
          >共 {{ result.total }} 人</span
        >
      </div>
      <template #actions>
        <span role="status" class="flex items-center gap-1 text-sm text-emerald-700">
          <Check v-if="feedback" class="size-4" />{{ feedback }}
        </span>
      </template>
    </PageHeader>
    <BaseAlert v-if="loadError" title="用户列表加载失败" variant="destructive">{{
      loadError
    }}</BaseAlert>
    <section v-else class="management-list" :aria-busy="loading" aria-label="用户列表">
      <div class="overflow-x-auto">
        <table class="w-full min-w-[880px] table-fixed text-sm">
          <thead>
            <tr class="border-b bg-muted/45">
              <th class="table-head w-[18%]">用户</th>
              <th class="table-head w-[21%]">所属机构</th>
              <th class="table-head w-32">角色</th>
              <th class="table-head">开放模块</th>
              <th class="table-head w-24">状态</th>
              <th class="table-head w-28 text-center!">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="account in result?.items"
              :key="account.id"
              class="border-b hover:bg-muted/25"
            >
              <td class="table-cell break-all">
                <div class="font-medium">{{ account.display_name }}</div>
                <div
                  v-if="account.username !== account.display_name"
                  class="mt-1 text-xs text-muted-foreground"
                >
                  {{ account.username }}
                </div>
              </td>
              <td class="table-cell">{{ account.org_name }}</td>
              <td class="table-cell">
                <BaseBadge
                  :variant="
                    account.role_code === 'SYSTEM_ADMIN'
                      ? 'default'
                      : account.role_code === 'ADMIN'
                        ? 'secondary'
                        : 'outline'
                  "
                >
                  {{ roleLabels[account.role_code] }}
                </BaseBadge>
              </td>
              <td class="table-cell">
                <span v-if="account.role_code === 'SYSTEM_ADMIN'">全部模块</span>
                <div v-else class="flex flex-wrap gap-1.5">
                  <BaseBadge
                    v-for="item in navigationItems.filter((item) =>
                      canAccess(account, item.routeName),
                    )"
                    :key="item.routeName"
                    variant="secondary"
                    >{{ item.label }}</BaseBadge
                  >
                </div>
              </td>
              <td class="table-cell">
                <BaseBadge :variant="account.enabled ? 'success' : 'secondary'">{{
                  account.enabled ? "启用" : "停用"
                }}</BaseBadge>
              </td>
              <td class="table-cell text-center!">
                <span v-if="user?.id === account.id" class="text-xs text-muted-foreground"
                  >当前账号</span
                >
                <BaseButton
                  v-else
                  variant="ghost"
                  size="sm"
                  :disabled="loading || saving"
                  @click="edit(account)"
                  >设置权限</BaseButton
                >
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="!result?.items.length" class="py-16 text-center text-sm text-muted-foreground">
        {{ loading ? "正在加载…" : "没有匹配的用户" }}
      </p>
      <ListPagination
        v-if="result && result.total > pageSize"
        :page="result.page"
        :page-size="pageSize"
        :total-items="result.total"
        :total-pages="Math.ceil(result.total / pageSize)"
        @change="load"
      />
    </section>
    <BaseModal
      :open="!!editing"
      title="设置权限"
      :busy="saving"
      :description="
        editing ? [editing.display_name, editing.username, editing.org_name].join(' · ') : ''
      "
      @update:open="editing = null"
    >
      <div v-if="editing" class="space-y-5 py-1 text-sm">
        <div class="space-y-3">
          <h2 class="font-medium">角色</h2>
          <BaseRadioGroup
            aria-label="角色"
            :model-value="role"
            :options="roles"
            :disabled="saving"
            @update:model-value="changeRole"
          />
          <p v-if="!editing.can_be_super_admin" class="text-xs text-muted-foreground">
            仅总行账号可设为超级管理员
          </p>
        </div>
        <div>
          <div class="mb-3 flex items-center justify-between">
            <h2 class="font-medium">开放模块</h2>
            <span class="text-xs text-muted-foreground">勾选即开放模块内全部操作</span>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <label
              v-for="item in options"
              :key="item.routeName"
              class="flex items-center gap-2.5 rounded-md border px-3 py-3 has-[[data-state=checked]]:border-foreground/30"
              :class="
                item.routeName === 'chat' || isSuper
                  ? 'bg-muted/40'
                  : 'cursor-pointer hover:bg-muted/40'
              "
            >
              <BaseCheckbox
                :model-value="
                  isSuper ||
                  item.routeName === 'chat' ||
                  (item.routeName !== 'users' && selected.includes(item.routeName))
                "
                :disabled="saving || isSuper || item.routeName === 'chat'"
                :aria-label="item.label"
                @update:model-value="toggle(item.routeName, $event)"
              />
              <component :is="item.icon" class="size-4 text-muted-foreground" aria-hidden="true" />
              {{ item.label }}
              <LockKeyhole
                v-if="item.routeName === 'chat' || isSuper"
                class="ml-auto size-3.5 text-muted-foreground"
                aria-hidden="true"
              />
            </label>
          </div>
        </div>
        <p v-if="role !== editing.role_code" class="text-sm text-amber-700">
          {{
            isSuper ? "该账号将拥有全部权限，包括管理其他用户。" : ""
          }}角色变更后，该用户需重新登录。
        </p>
        <BaseAlert v-if="saveError" title="权限保存失败" variant="destructive">{{
          saveError
        }}</BaseAlert>
      </div>
      <template #footer>
        <BaseButton variant="outline" :disabled="saving" @click="editing = null">取消</BaseButton>
        <BaseButton :disabled="saving" @click="save">{{ saving ? "保存中…" : "保存" }}</BaseButton>
      </template>
    </BaseModal>
  </AppShell>
</template>
