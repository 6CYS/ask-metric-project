<script setup lang="ts">
import type { AuditOwner } from "@/types/auditOwnership"
defineProps<{ owner?: AuditOwner }>()
const fields: Record<string, string> = {
  display_name: "姓名",
  username: "登录账号",
  org_code: "机构码",
  org_name: "机构名称",
}
</script>
<template>
  <div class="audit-owner-summary">
    <p>{{ owner?.display_name || "姓名未记录" }} · {{ owner?.username || "账号未记录" }}</p>
    <p class="am-muted">
      提问人所属机构：{{ owner?.org_name || "机构名称未记录" }} ·
      {{ owner?.org_code || "机构码未记录" }}
    </p>
    <small class="am-muted"
      >{{
        owner?.source === "creation_snapshot"
          ? "创建时归属快照"
          : owner?.source === "current_profile"
            ? "历史快照缺失，使用当前资料补充"
            : "历史归属资料缺失"
      }}<template v-if="owner?.source === 'creation_snapshot' && owner.supplemented_fields.length">
        · 当前资料补充：{{
          owner.supplemented_fields.map((key) => fields[key] || key).join("、")
        }}</template
      ></small
    >
  </div>
</template>
<style scoped>
.audit-owner-summary {
  font-size: 12px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
.audit-owner-summary p {
  margin: 0;
}
.audit-owner-summary small {
  font-size: 11px;
}
</style>
