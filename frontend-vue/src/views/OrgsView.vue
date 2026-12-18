<script setup lang="ts">
import { canManageModule } from "@/config/navigation"
import { computed, onMounted, reactive, ref } from "vue"
import {
  Building2,
  CheckCircle2,
  ChevronRight,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Tags,
} from "@lucide/vue"

import AppShell from "@/components/AppShell.vue"
import ManagementRowActions from "@/components/ManagementRowActions.vue"
import ManagementListPanel from "@/components/ManagementListPanel.vue"
import PageHeader from "@/components/PageHeader.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import BaseBadge from "@/components/ui/BaseBadge.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseModal from "@/components/ui/BaseModal.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseTextPreview from "@/components/ui/BaseTextPreview.vue"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue"
import { useAuth } from "@/composables/useAuth"
import { useManagementResource } from "@/composables/useManagementResource"
import { createOrg, deleteOrg, listOrgs, updateOrg } from "@/lib/api"
import { organizationTreeRows, type OrganizationTreeRow } from "@/lib/organizationTree"
import { organizationConflicts, organizationParentOptions } from "@/lib/organizationForm"
import type { OrganizationLevels, OrgItem, OrgPayload } from "@/types/api"

const { user } = useAuth()
const canManage = computed(() => canManageModule(user.value, "orgs"))
const hierarchyLevels = ref<OrganizationLevels | null>(null)
const resource = useManagementResource<OrgItem>(async () => {
  const result = await listOrgs(canManage.value ? "management" : "view")
  hierarchyLevels.value = result.hierarchy_levels
  return result
})
const rowBusy = computed(
  () => resource.isMutating.value || resource.isRefreshing.value || resource.isRefreshError.value,
)
const showDisabled = ref(false)
const searchKeyword = ref("")
const expanded = ref(new Map<string, boolean>())
const isDialogOpen = ref(false)
const editingOrg = ref<OrgItem | null>(null)
const disablingOrg = ref<OrgItem | null>(null)
const togglingOrgCode = ref<string | null>(null)
const form = reactive({ orgCode: "", orgName: "", aliases: "", parentCode: "", level: "" })
const parentOptions = computed(() =>
  organizationParentOptions(
    resource.items.value,
    editingOrg.value?.org_code,
    editingOrg.value?.parent_org_code ?? undefined,
  ),
)
const parentSelectOptions = computed(() => [
  { value: "", label: "无上级（根机构）" },
  ...parentOptions.value.map(({ org, depth }) => ({
    value: org.org_code,
    label: `${"—".repeat(depth)}${org.org_name}（${org.org_code}）${org.enabled ? "" : " · 已停用"}`,
    disabled: !org.enabled,
  })),
])
const levelSelectOptions = computed(() => [
  { value: "", label: "请选择机构类型", disabled: true },
  ...(hierarchyLevels.value
    ? [
        { value: hierarchyLevels.value.root, label: "省级汇总" },
        { value: hierarchyLevels.value.legal_entity, label: "法人机构" },
        { value: hierarchyLevels.value.branch, label: "分支机构" },
      ]
    : []),
])
const conflicts = computed(() =>
  organizationConflicts(resource.items.value, buildPayload(true), editingOrg.value?.org_code),
)
const canSubmit = computed(() =>
  Boolean(
    form.orgCode.trim() &&
    form.orgName.trim() &&
    (form.level || (editingOrg.value && !hierarchyChanged.value)) &&
    !conflicts.value.duplicateCode &&
    !resource.isMutating.value,
  ),
)
const hierarchyChanged = computed(() =>
  Boolean(
    editingOrg.value &&
    (form.parentCode !== (editingOrg.value.parent_org_code ?? "") ||
      form.level !== (editingOrg.value.hierarchy_level ?? "")),
  ),
)

const tree = computed(() =>
  organizationTreeRows(resource.items.value, {
    keyword: searchKeyword.value,
    showDisabled: showDisabled.value,
    expanded: expanded.value,
  }),
)
const enabledCount = computed(() => resource.items.value.filter((item) => item.enabled).length)
const queryableCount = computed(() => {
  const items = resource.items.value
  if (items.some((item) => typeof item.can_query !== "boolean")) return undefined
  return items.filter((item) => item.can_query).length
})
const aliasCount = computed(() =>
  resource.items.value
    .filter((item) => item.enabled)
    .reduce((total, item) => total + item.aliases.length, 0),
)
const hasSearch = computed(() => Boolean(searchKeyword.value.trim()))
const emptyTitle = computed(() =>
  hasSearch.value ? "未找到匹配机构" : showDisabled.value ? "暂无机构" : "暂无启用的机构",
)
const stats = computed(() => [
  {
    icon: Building2,
    title: canManage.value ? "机构总数" : "已启用机构",
    value: resource.hasLoaded.value ? resource.items.value.length : undefined,
  },
  {
    icon: CheckCircle2,
    title: canManage.value ? "已启用" : "可问数机构",
    value: resource.hasLoaded.value ? (canManage.value ? enabledCount.value : queryableCount.value) : undefined,
    hint: canManage.value ? undefined : "可查询经营数据的机构数量。其他机构仅展示名称、编号、别名和层级。",
  },
  {
    icon: Tags,
    title: "启用机构别名",
    value: resource.hasLoaded.value ? aliasCount.value : undefined,
  },
])

function toggleExpanded(row: OrganizationTreeRow) {
  const next = new Map(expanded.value)
  next.set(row.org.org_code, !row.expanded)
  expanded.value = next
}

function closeEditor() {
  if (resource.isMutating.value) return
  isDialogOpen.value = false
  resource.clearMutationError()
}

function refresh() {
  resource.clearMutationError()
  return resource.load(true)
}

function openCreateDialog(parent?: OrgItem) {
  if (!canManage.value || rowBusy.value) return
  const root = resource.items.value.find(
    (org) =>
      org.enabled && !org.parent_org_code && org.hierarchy_level === hierarchyLevels.value?.root,
  )
  const selected = parent ?? root
  Object.assign(form, {
    orgCode: "",
    orgName: "",
    aliases: "",
    parentCode: selected?.org_code ?? "",
    level: "",
  })
  editingOrg.value = null
  setNewOrganizationLevel()
  resource.clearMutationError()
  isDialogOpen.value = true
}

function setNewOrganizationLevel() {
  if (editingOrg.value || !hierarchyLevels.value) return
  const parent = resource.items.value.find((org) => org.org_code === form.parentCode)
  form.level = !parent
    ? hierarchyLevels.value.root
    : parent.hierarchy_level === hierarchyLevels.value.root
      ? hierarchyLevels.value.legal_entity
      : hierarchyLevels.value.branch
}

function openEditDialog(org: OrgItem) {
  if (!canManage.value || rowBusy.value) return
  Object.assign(form, {
    orgCode: org.org_code,
    orgName: org.org_name,
    aliases: org.aliases.join("，"),
    parentCode: org.parent_org_code ?? "",
    level: org.hierarchy_level ?? "",
  })
  editingOrg.value = org
  resource.clearMutationError()
  isDialogOpen.value = true
}

function buildPayload(enabled: boolean): OrgPayload {
  return {
    org_code: form.orgCode.trim(),
    org_name: form.orgName.trim(),
    aliases: [
      ...new Set(
        form.aliases
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter(Boolean),
      ),
    ],
    enabled,
    parent_org_code: form.parentCode || null,
    hierarchy_level: form.level || null,
  }
}

async function submitForm() {
  if (!canManage.value || !canSubmit.value) return
  const current = editingOrg.value
  const payload = buildPayload(current?.enabled ?? true)
  const ok = await resource.mutate(() =>
    current ? updateOrg(current.org_code, payload) : createOrg(payload),
  )
  if (!ok) return
  const next = new Map(expanded.value)
  const byCode = new Map(resource.items.value.map((org) => [org.org_code, org]))
  const seen = new Set<string>()
  let parent = payload.parent_org_code
  while (parent && !seen.has(parent)) {
    seen.add(parent)
    next.set(parent, true)
    parent = byCode.get(parent)?.parent_org_code
  }
  expanded.value = next
  searchKeyword.value = ""
  isDialogOpen.value = false
  editingOrg.value = null
}

async function toggleEnabled(org: OrgItem) {
  if (!canManage.value || rowBusy.value) return
  if (org.enabled) {
    resource.clearMutationError()
    disablingOrg.value = org
    return
  }
  togglingOrgCode.value = org.org_code
  try {
    await resource.mutate(() =>
      updateOrg(org.org_code, {
        org_code: org.org_code,
        org_name: org.org_name,
        aliases: org.aliases,
        enabled: true,
      }),
    )
  } finally {
    togglingOrgCode.value = null
  }
}

function closeDisable() {
  if (resource.isMutating.value) return
  disablingOrg.value = null
  resource.clearMutationError()
}

async function confirmDisable() {
  const org = disablingOrg.value
  if (!canManage.value || rowBusy.value || !org) return
  if (await resource.mutate(() => deleteOrg(org.org_code))) disablingOrg.value = null
}

function formatDateTime(value?: string | null) {
  if (!value) return "-"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date)
}

onMounted(() => resource.load())
</script>

<template>
  <AppShell>
    <PageHeader
      :title="canManage ? '机构管理' : '机构查看'"
      :stats="stats"
      :refreshing="resource.isRefreshing.value"
      :refresh-disabled="resource.isMutating.value || resource.isLoading.value"
      @refresh="refresh"
    >
      <template #primary>
        <BaseButton
          v-if="canManage"
          :disabled="!hierarchyLevels || resource.isLoading.value || rowBusy"
          @click="openCreateDialog()"
        >
          <Plus />新增机构
        </BaseButton>
      </template>
    </PageHeader>

    <BaseAlert
      v-if="resource.mutationError.value && !isDialogOpen && !disablingOrg"
      title="操作未完成"
      variant="destructive"
      >{{ resource.mutationError.value }}</BaseAlert
    >

    <ManagementListPanel
      v-model:show-disabled="showDisabled"
      :enabled-only="!canManage"
      v-model:search="searchKeyword"
      title="机构目录"
      :match-count="tree.matchedCount"
      :is-loading="resource.isLoading.value"
      :is-empty="tree.rows.length === 0"
      :blocking-error="resource.isBlockingError.value ? resource.loadError.value : ''"
      :refresh-error="resource.isRefreshError.value ? resource.loadError.value : ''"
      error-title="机构列表请求失败"
      refresh-error-title="机构列表刷新失败，请刷新后再操作"
      search-label="搜索机构"
      search-placeholder="搜索机构编号、标准机构名或别名"
      :empty-title="emptyTitle"
      :empty-description="
        !canManage && !hasSearch && !resource.items.value.length
          ? '请联系管理员维护机构。'
          : undefined
      "
    >
      <template #errorIcon><Building2 /></template><template #refreshIcon><RefreshCw /></template
      ><template #emptyIcon><Tags class="size-5" /></template>
      <div class="overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full min-w-[900px] table-fixed text-sm">
            <thead>
              <tr class="border-b bg-muted/45">
                <th class="table-head">标准机构名</th>
                <th class="w-[12%] table-head">机构编号</th>
                <th class="w-[16%] table-head">别名</th>
                <th v-if="canManage" class="w-[9%] table-head">状态</th>
                <th class="table-head" :class="canManage ? 'w-[17%]' : 'w-[13%]'">
                  {{ canManage ? "更新时间" : "机构类型" }}
                </th>
                <th v-if="!canManage" scope="col" class="w-44 table-head">问数权限</th>
                <th v-if="canManage" scope="col" class="w-56 table-head text-center!">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in tree.rows"
                :key="row.org.org_code"
                :data-org-code="row.org.org_code"
                class="border-b last:border-0 hover:bg-muted/35"
                :class="row.hasChildren && 'bg-muted/15'"
              >
                <td class="table-cell">
                  <div
                    class="flex items-start gap-1"
                    :style="{ paddingLeft: `${row.depth * 20}px` }"
                  >
                    <BaseTooltip
                      v-if="row.hasChildren"
                      :content="hasSearch ? '搜索时自动展开上级路径' : undefined"
                    >
                      <span
                        class="inline-flex"
                        :tabindex="hasSearch ? 0 : undefined"
                        :aria-label="hasSearch ? '搜索时自动展开上级路径' : undefined"
                      >
                        <BaseButton
                          variant="ghost"
                          size="icon"
                          class="size-6"
                          :aria-expanded="row.expanded"
                          :aria-label="`${row.expanded ? '收起' : '展开'}${row.org.org_name}的下级机构`"
                          :disabled="hasSearch"
                          @click="toggleExpanded(row)"
                        >
                          <ChevronRight :class="row.expanded && 'rotate-90'" />
                        </BaseButton>
                      </span>
                    </BaseTooltip>
                    <span v-else class="size-6 shrink-0" aria-hidden="true" />
                    <div class="min-w-0 pt-0.5">
                      <BaseTooltip :content="row.org.org_name">
                        <span class="line-clamp-2 font-medium" tabindex="0">{{
                          row.org.org_name
                        }}</span>
                      </BaseTooltip>
                      <span v-if="row.issue" class="text-xs text-muted-foreground">{{
                        row.issue
                      }}</span>
                      <span v-else-if="row.isContext" class="text-xs text-muted-foreground"
                        >上级路径</span
                      >
                    </div>
                  </div>
                </td>
                <td class="table-cell">
                  <BaseTooltip :content="row.org.org_code">
                    <span class="line-clamp-2" tabindex="0">{{ row.org.org_code }}</span>
                  </BaseTooltip>
                </td>
                <td class="table-cell">
                  <BaseTextPreview
                    :label="`${row.org.org_name}的别名`"
                    :text="row.org.aliases.join('、') || '-'"
                  />
                </td>
                <td v-if="canManage" class="table-cell">
                  <BaseBadge :variant="row.org.enabled ? 'default' : 'secondary'"
                    ><CheckCircle2 class="mr-1 size-3" />{{
                      row.org.enabled ? "启用" : "停用"
                    }}</BaseBadge
                  >
                </td>
                <td class="table-cell text-muted-foreground">
                  {{ canManage ? formatDateTime(row.org.updated_at)
                    : levelSelectOptions.find(level => level.value && level.value === row.org.hierarchy_level)?.label ?? "—" }}
                </td>
                <td v-if="!canManage" class="table-cell">
                  <BaseBadge v-if="row.org.can_query === true" variant="success">
                    {{ row.org.org_code === user?.org_code ? "本机构可查" : "可问数" }}
                  </BaseBadge>
                  <BaseBadge v-else-if="row.org.can_query === false" variant="secondary">
                    仅可查看机构信息
                  </BaseBadge>
                  <BaseBadge v-else variant="outline">权限未确认</BaseBadge>
                </td>
                <td v-else class="table-cell">
                  <ManagementRowActions>
                    <BaseButton
                      variant="ghost"
                      :disabled="rowBusy || !row.org.enabled || !hierarchyLevels"
                      :aria-label="`新增下级：${row.org.org_name}`"
                      @click="openCreateDialog(row.org)"
                      >新增下级</BaseButton
                    >
                    <BaseButton
                      variant="ghost"
                      :disabled="rowBusy"
                      :aria-label="`编辑机构：${row.org.org_name}`"
                      @click="openEditDialog(row.org)"
                      >编辑</BaseButton
                    >
                    <BaseButton
                      variant="ghost"
                      :disabled="rowBusy"
                      :aria-label="`${row.org.enabled ? '停用' : '启用'}机构：${row.org.org_name}`"
                      @click="toggleEnabled(row.org)"
                    >
                      <LoaderCircle
                        v-if="togglingOrgCode === row.org.org_code"
                        class="animate-spin"
                      />
                      <span v-else>{{ row.org.enabled ? "停用" : "启用" }}</span>
                    </BaseButton>
                  </ManagementRowActions>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </ManagementListPanel>

    <BaseModal
      :open="isDialogOpen"
      @update:open="!$event && closeEditor()"
      :busy="resource.isMutating.value"
      size="lg"
      :title="editingOrg ? '编辑机构' : '新增机构'"
      :description="
        editingOrg
          ? '维护机构名称、所属上级和常用别名。'
          : '机构编号需与指标数据对应，新增目录不会自动产生指标数据。'
      "
    >
      <form id="org-form" class="grid gap-4" @submit.prevent="submitForm">
        <label class="form-field"
          >机构编号<input
            v-model="form.orgCode"
            class="form-control"
            placeholder="填写正式机构编号"
            maxlength="128"
            :disabled="Boolean(editingOrg) || resource.isMutating.value"
          /><span v-if="editingOrg" class="field-help">机构编号作为主键不可修改。</span></label
        >
        <p v-if="conflicts.duplicateCode" role="alert" class="text-sm text-destructive">
          编号已被「{{ conflicts.duplicateCode.org_name }}」使用。{{
            conflicts.duplicateCode.enabled
              ? "请编辑已有机构。"
              : "该机构已停用，请在列表中显示已停用机构后恢复。"
          }}
        </p>
        <label class="form-field"
          >上级机构
          <BaseSelect
            v-model="form.parentCode"
            :options="parentSelectOptions"
            :disabled="resource.isMutating.value"
            @update:model-value="setNewOrganizationLevel"
          />
        </label>
        <label class="form-field"
          >机构类型
          <BaseSelect
            v-model="form.level"
            :options="levelSelectOptions"
            :disabled="resource.isMutating.value || !hierarchyLevels"
          />
        </label>
        <p v-if="hierarchyChanged" role="status" class="field-help">
          修改所属层级会影响上下级机构的查询范围和数据权限。
        </p>
        <label class="form-field"
          >标准机构名<input
            v-model="form.orgName"
            class="form-control"
            placeholder="紫金农商行"
            maxlength="255"
            :disabled="resource.isMutating.value"
        /></label>
        <label class="form-field"
          >别名<input
            v-model="form.aliases"
            class="form-control"
            placeholder="紫金，紫金银行，紫金农商"
            :disabled="resource.isMutating.value"
          /><span class="field-help">支持中文逗号或英文逗号分隔，保存时会自动去重。</span></label
        >
        <div
          v-if="conflicts.nameConflicts.length || conflicts.aliasConflicts.length"
          role="status"
          class="rounded-lg border bg-muted/30 p-3 text-sm"
        >
          <p class="font-medium">以下名称或别名已被使用，请核对是否为不同机构</p>
          <ul class="mt-2 list-disc space-y-1 pl-5">
            <li v-for="org in conflicts.nameConflicts" :key="`name-${org.org_code}`">
              同名机构：{{ org.org_name }}（{{ org.org_code }}）
            </li>
            <li v-for="entry in conflicts.aliasConflicts" :key="`alias-${entry.org.org_code}`">
              「{{ entry.terms.join("、") }}」也指向 {{ entry.org.org_name }}（{{
                entry.org.org_code
              }}）
            </li>
          </ul>
        </div>
        <p class="field-help">此处修改不会回写数仓；后续源表同步仍以源表为准。</p>
        <p v-if="resource.mutationError.value" class="text-sm text-destructive">
          保存失败：{{ resource.mutationError.value }}
        </p>
      </form>
      <template #footer
        ><BaseButton variant="outline" :disabled="resource.isMutating.value" @click="closeEditor"
          >取消</BaseButton
        ><BaseButton type="submit" form="org-form" :disabled="!canSubmit"
          ><LoaderCircle v-if="resource.isMutating.value" class="animate-spin" /><Pencil
            v-else-if="editingOrg"
          /><Plus v-else />{{
            resource.isMutating.value ? "保存中..." : editingOrg ? "保存修改" : "保存机构"
          }}</BaseButton
        ></template
      >
    </BaseModal>

    <ConfirmDialog
      :open="Boolean(disablingOrg)"
      title="停用机构"
      confirm-label="确认停用"
      busy-label="停用中…"
      :busy="resource.isMutating.value"
      @update:open="!$event && closeDisable()"
      @confirm="confirmDisable"
      >即将停用机构
      <strong class="font-medium text-foreground">「{{ disablingOrg?.org_name }}」</strong
      >。历史配置会保留，可打开“显示已停用”重新启用。
      <p v-if="resource.mutationError.value" role="alert" class="mt-3 text-destructive">
        {{ resource.mutationError.value }}
      </p></ConfirmDialog
    >
  </AppShell>
</template>
