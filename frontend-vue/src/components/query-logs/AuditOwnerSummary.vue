<script setup lang="ts">
import { computed } from "vue"
import { logDate } from "@/lib/queryLogPresentation"
import type { AuditOwner } from "@/types/auditOwnership"
import BaseTooltip from "@/components/ui/BaseTooltip.vue"

const props = defineProps<{
  owner?: AuditOwner
  lastActive?: number
  name?: string | null
  username?: string | null
}>()
const fields: Record<string, string> = {
  display_name: "姓名",
  username: "账号",
  org_code: "机构码",
  org_name: "机构名称",
}
const source = computed(() => {
  if (props.owner?.source === "current_profile") return "历史快照缺失，使用当前资料"
  if (props.owner?.source !== "creation_snapshot") return "历史归属资料缺失"
  const added = props.owner.supplemented_fields.map((key) => fields[key] || key)
  return added.length ? "当前资料补充了" + added.join("、") : "会话创建时归属快照"
})
</script>
<template>
  <dl class="audit-identity">
    <div>
      <dt>提问人</dt>
      <dd>{{ owner?.display_name || name || "—" }}</dd>
      <span>{{ owner?.username || username || "—" }}</span>
    </div>
    <div>
      <BaseTooltip :content="source"
        ><dt tabindex="0">
          {{
            owner?.source === "creation_snapshot" &&
            !owner.supplemented_fields.some((f) => f.startsWith("org_"))
              ? "创建时所属机构"
              : owner?.source === "missing" || !owner
                ? "所属机构"
                : "所属机构 · 当前资料"
          }}
        </dt></BaseTooltip
      >
      <dd>{{ owner?.org_name || "—" }}</dd>
      <span>{{ owner?.org_code || "—" }}</span>
    </div>
    <div>
      <dt>最近活动</dt>
      <dd>{{ logDate(lastActive ?? null) }}</dd>
    </div>
  </dl>
</template>
