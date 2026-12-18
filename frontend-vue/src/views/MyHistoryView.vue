<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, ref, shallowRef, watch } from "vue"
import { useRouter } from "vue-router"
import { ArrowLeft, ChevronRight, MessagesSquare } from "@lucide/vue"
import AppShell from "@/components/AppShell.vue"
import PageHeader from "@/components/PageHeader.vue"
import ListPagination from "@/components/ListPagination.vue"
import BackendNextChatPanel from "@/components/chat/BackendNextChatPanel.vue"
import BaseSearch from "@/components/ui/BaseSearch.vue"
import BaseSelect from "@/components/ui/BaseSelect.vue"
import BaseButton from "@/components/ui/BaseButton.vue"
import BaseAlert from "@/components/ui/BaseAlert.vue"
import { getAgentSession, listMyQuestions, type HistoryQuestion, type AgentSessionDetail } from "@/lib/agentApi"

const router = useRouter()
const periods = [
  { label: "全部时间", value: 0 },
  { label: "今天", value: 1 },
  { label: "近 7 天", value: 7 },
  { label: "近 30 天", value: 30 },
]
const search = ref("")
const days = ref(0)
const page = ref(1)
const pageSize = 12
const items = shallowRef<HistoryQuestion[]>([])
const selected = shallowRef<HistoryQuestion>()
const detail = shallowRef<AgentSessionDetail>()
const loading = ref(false)
const error = ref("")
const back = ref<HTMLElement>()
const list = ref<HTMLElement>()
let request: AbortController | undefined
let lastIndex = 0
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" })
const filtered = computed(() => {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  start.setDate(start.getDate() - days.value + 1)
  const keyword = search.value.trim().toLowerCase()
  return items.value.filter(item => (!days.value || item.asked_at >= start.getTime()) &&
    item.question.toLowerCase().includes(keyword))
})
const pages = computed(() => Math.max(1, Math.ceil(filtered.value.length / pageSize)))
const rows = computed(() => filtered.value.slice((page.value - 1) * pageSize, page.value * pageSize))
watch([search, days], () => { page.value = 1 })

async function load(question?: HistoryQuestion) {
  request?.abort()
  const controller = new AbortController()
  request = controller
  const { signal } = controller
  selected.value = question
  detail.value = undefined
  error.value = ""
  loading.value = true
  try {
    if (question) {
      const result = await getAgentSession(question.session_id, { history: true, signal })
      if (result.session_id !== question.session_id) throw new Error("会话不匹配，请刷新后重试。")
      if (!signal.aborted) detail.value = result
    } else {
      const result = await listMyQuestions(signal)
      if (signal.aborted) return
      items.value = result.items
      page.value = Math.min(page.value, pages.value)
    }
  } catch (cause) {
    if (!signal.aborted) error.value = cause instanceof Error ? cause.message : "读取问数记录失败"
  } finally {
    if (!signal.aborted) loading.value = false
  }
}

async function open(item: HistoryQuestion, index: number) {
  lastIndex = index
  const pending = load(item)
  await nextTick()
  back.value?.querySelector("button")?.focus()
  await pending
}

async function close() {
  request?.abort()
  loading.value = false
  error.value = ""
  selected.value = undefined
  detail.value = undefined
  await nextTick()
  list.value?.querySelectorAll("button")[lastIndex]?.focus()
}

function clear() {
  request?.abort()
  items.value = []
  detail.value = undefined
  selected.value = undefined
}
onActivated(() => load())
onDeactivated(clear)
onBeforeUnmount(clear)
</script>

<template>
  <AppShell :full-bleed="!!selected">
    <PageHeader title="我的问数记录" :refreshing="loading" @refresh="load(selected)">
      <div v-if="!selected" class="list-toolbar mb-0! max-w-2xl flex-1 py-3">
        <BaseSearch v-model="search" label="搜索我的问题" placeholder="搜索问题关键词" :maxlength="1000" />
        <BaseSelect v-model="days" :options="periods" aria-label="提问时间" class="w-32! shrink-0" />
        <span class="whitespace-nowrap text-sm text-muted-foreground">共 {{ filtered.length }} 条</span>
      </div>
      <template v-else>
        <span ref="back"><BaseButton variant="ghost" @click="close"><ArrowLeft />返回列表</BaseButton></span>
        <span class="min-w-0 truncate text-sm text-muted-foreground">{{ selected.question }}</span>
      </template>
      <template #primary>
        <BaseButton v-if="detail && !detail.legacy"
          @click="router.push({ name: 'chat', query: { session: detail.session_id } })">
          <MessagesSquare />返回原会话
        </BaseButton>
      </template>
    </PageHeader>
    <BaseAlert v-if="error" title="记录加载失败" variant="destructive">{{ error }}</BaseAlert>
    <p v-else-if="loading" role="status" class="py-16 text-center text-sm text-muted-foreground">正在读取问数记录…</p>
    <BackendNextChatPanel v-else-if="detail && selected" :history="{ detail, question: selected }" />
    <section v-else ref="list" aria-label="个人提问列表">
      <div class="flex justify-between border-b bg-muted/40 px-4 py-3 text-sm text-muted-foreground">
        <span>问题</span><span class="w-48">提问时间</span>
      </div>
      <button v-for="(item, index) in rows" :key="item.session_id + ':' + item.turn"
        type="button" class="flex w-full items-center justify-between gap-4 border-b px-4 py-4 text-left text-sm hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring"
        @click="open(item, index)">
        <span class="line-clamp-2 min-w-0 flex-1 break-words">{{ item.question }}</span>
        <span class="flex w-48 shrink-0 items-center justify-between text-muted-foreground">
          {{ date.format(item.asked_at) }}<ChevronRight class="size-4" />
        </span>
      </button>
      <p v-if="!rows.length" class="py-16 text-center text-muted-foreground">
        {{ items.length ? "没有匹配的问题，请调整关键词或时间范围。" : "暂无问数记录" }}
      </p>
      <ListPagination v-if="pages > 1" :page="page" :page-size="pageSize" :total-items="filtered.length"
        :total-pages="pages" @change="page = $event" />
    </section>
  </AppShell>
</template>
