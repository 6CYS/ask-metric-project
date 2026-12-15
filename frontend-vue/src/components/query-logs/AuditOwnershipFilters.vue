<script setup lang="ts">
import { computed, ref, watch } from "vue"
import { Check, ListFilter, Search } from "@lucide/vue"
import {
  PopoverRoot,
  PopoverTrigger,
  PopoverPortal,
  PopoverContent,
  TabsRoot,
  TabsList,
  TabsTrigger,
  ListboxRoot,
  ListboxFilter,
  ListboxContent,
  ListboxItem,
} from "reka-ui"
import BaseButton from "@/components/ui/BaseButton.vue"
import type { AuditFacets } from "@/types/auditOwnership"

const props = defineProps<{
  facets?: AuditFacets
  orgCode: string
  userId: string
  count: number
}>()
const emit = defineEmits<{ select: [kind: "org" | "user", value: string, fuzzy: boolean] }>()
const open = ref(false)
const kind = ref<"org" | "user">("org")
const term = ref("")
const byOrg = computed(() => kind.value === "org")
const selected = computed(() => (byOrg.value ? props.orgCode : props.userId))
const options = computed(() => {
  const values = byOrg.value ? props.facets?.organizations : props.facets?.users
  const query = term.value.trim().toLowerCase()
  return (values ?? []).filter((item) => item.label.toLowerCase().includes(query))
})
watch([kind, open], () => {
  term.value = ""
})
function apply(value: string, fuzzy = false) {
  emit("select", kind.value, value, fuzzy)
  open.value = false
}
</script>

<template>
  <PopoverRoot v-model:open="open">
    <PopoverTrigger as-child>
      <BaseButton variant="outline" class="audit-filter-trigger"
        ><ListFilter />筛选
        <span v-if="count" class="rounded-full bg-foreground px-1.5 text-xs text-background">{{
          count
        }}</span>
      </BaseButton>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent
        align="end"
        :side-offset="7"
        :collision-padding="12"
        aria-label="按会话归属筛选"
        class="z-[70] w-80 max-w-[calc(100vw-24px)] rounded-xl border bg-popover p-3 text-sm text-popover-foreground shadow-lg"
      >
        <TabsRoot v-model="kind">
          <TabsList aria-label="筛选条件" class="mb-3 flex gap-1 rounded-lg bg-muted p-1">
            <TabsTrigger
              v-for="opt in [
                { value: 'org', label: '提问人所属机构' },
                { value: 'user', label: '提问人' },
              ]"
              :key="opt.value"
              :value="opt.value"
              class="flex-1 rounded-md py-1.5 text-muted-foreground data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm"
              >{{ opt.label }}</TabsTrigger
            >
          </TabsList>
        </TabsRoot>
        <ListboxRoot
          :key="kind"
          :model-value="selected"
          @update:model-value="apply(String($event ?? ''))"
        >
          <label
            class="mb-2 flex h-9 items-center gap-2 rounded-lg border px-3 focus-within:ring-2 focus-within:ring-ring/40"
          >
            <Search class="size-4 text-muted-foreground" />
            <ListboxFilter
              v-model="term"
              :maxlength="byOrg ? 255 : 128"
              class="min-w-0 flex-1 outline-none"
              :aria-label="byOrg ? '搜索机构名称或编码' : '搜索姓名或账号'"
              :placeholder="byOrg ? '机构名称或编码' : '姓名或账号'"
            />
          </label>
          <ListboxContent
            class="max-h-56 overflow-auto"
            :aria-label="byOrg ? '所属机构' : '提问人'"
          >
            <ListboxItem
              v-for="item of options"
              :key="item.value"
              :value="item.value"
              class="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 data-[highlighted]:bg-muted hover:bg-muted"
            >
              <span class="min-w-0 flex-1 break-words">{{ item.label }}</span>
              <Check v-if="item.value === selected" class="size-4 shrink-0" />
              <span v-else class="text-xs text-muted-foreground">{{ item.count }}</span>
            </ListboxItem>
            <p v-if="!options.length" class="p-4 text-center text-muted-foreground">
              {{ term ? "无匹配项" : "暂无可选项" }}
            </p>
          </ListboxContent>
        </ListboxRoot>
        <BaseButton
          v-if="term.trim()"
          variant="ghost"
          class="mt-1 w-full"
          @click="apply(term.trim(), true)"
          >按关键词筛选</BaseButton
        >
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
