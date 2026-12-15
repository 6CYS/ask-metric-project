<script setup lang="ts">
import { computed, ref } from "vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import { useAuth } from "@/composables/useAuth"
import { canAccess } from "@/config/navigation"
import { listBusinessKnowledge } from "@/lib/api"
import type { DiagnosticEvent } from "@/types/inquiryDiagnostics"

const props = defineProps<{ fields: DiagnosticEvent["fields"] }>()
const { user } = useAuth()
const reasons = new Map([
  ["metric", "关联指标"],
  ["title", "标题"],
  ["body", "正文"],
  ["role", "角色"],
  ["context", "上下文"],
])
const hits = computed(() => {
  const { knowledge_entry_hashes: hashes, knowledge_matches: matches } = props.fields
  if (typeof hashes !== "string" || !hashes) return []
  const parts = typeof matches === "string" ? matches.split(",") : []
  return hashes.split(",").map((hash, i) => ({
    hash,
    reason: parts[i]
      ?.split("+")
      .map((key) => reasons.get(key))
      .filter(Boolean)
      .join("、"),
  }))
})
const loading = ref(false)
const status = ref("")
const titles = ref(new Map<string, string>())

// 只在用户主动核对时走知识管理自己的权限校验。历史版本不同就保留原标识。
async function lookup() {
  if (loading.value) return
  if (!globalThis.crypto?.subtle) {
    status.value = "当前浏览器无法核对条目标识。"
    return
  }
  loading.value = true
  try {
    const { revision, items } = await listBusinessKnowledge()
    if (revision !== props.fields.knowledge_revision) {
      status.value = "当前知识版本与问数时不同，未套用新版标题。"
      return
    }
    const encoder = new TextEncoder()
    const entries = await Promise.all(
      items.map(async (item) => {
        const digest = await crypto.subtle.digest("SHA-256", encoder.encode(item.id))
        const key = Array.from(new Uint8Array(digest, 0, 8), (n) =>
          n.toString(16).padStart(2, "0"),
        ).join("")
        return [key, item.title] as const
      }),
    )
    titles.value = new Map(entries)
    status.value = hits.value.every(({ hash }) => titles.value.has(hash))
      ? "已按同一版本核对。"
      : "部分条目未匹配，保留原标识。"
  } catch {
    status.value = "无法读取当前知识目录，请检查访问权限或稍后重试。"
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <p v-if="fields.knowledge_changed">后续召回发生变化，以下仅列首次记录。</p>
  <p v-if="fields.knowledge_incomplete">召回记录不完整。</p>
  <p v-for="item in hits" :key="item.hash">
    {{ titles.get(item.hash) || item.hash }} · 命中依据 {{ item.reason || "未单列" }}
  </p>
  <BaseButton
    v-if="hits.length && fields.knowledge_revision && !titles.size && canAccess(user, 'knowledge')"
    size="sm"
    variant="ghost"
    :disabled="loading"
    @click="lookup"
  >
    {{ loading ? "核对中" : "核对命中条目" }}
  </BaseButton>
  <p v-if="status" role="status" class="am-description">{{ status }}</p>
</template>
