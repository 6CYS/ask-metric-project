import { computed, onScopeDispose, ref, shallowRef, watch } from "vue"
import { listBusinessKnowledgeVersions } from "@/lib/api"
import type { KnowledgeDraft, KnowledgeHistory } from "@/lib/businessKnowledge"
import type { BusinessKnowledgeItem } from "@/types/api"

export function useKnowledgeHistory(
  props: { item: BusinessKnowledgeItem | null; revision: string },
  fetchHistory = listBusinessKnowledgeVersions,
) {
  const history = shallowRef<KnowledgeHistory | null>(null)
  const selected = ref(0)
  const loading = ref(false)
  const error = ref("")
  let controller: AbortController | undefined

  function reset() {
    controller?.abort()
    controller = undefined
    history.value = null
    selected.value = 0
    loading.value = false
    error.value = ""
  }
  watch([() => props.item, () => props.revision], reset, { flush: "sync" })
  onScopeDispose(reset)

  async function load() {
    const current = props.item
    if (!current || loading.value) return
    reset()
    controller = new AbortController()
    const { signal } = controller
    loading.value = true
    try {
      const data = await fetchHistory(current.id, signal)
      if (signal.aborted) return
      if (
        data.revision !== props.revision ||
        data.items.some(({ item }) => item.id !== current.id)
      ) {
        error.value = "列表已变化，请关闭详情，刷新后重新查看。"
        return
      }
      history.value = data
    } catch (cause) {
      if (!signal.aborted)
        error.value = cause instanceof Error ? cause.message : "读取历史版本失败，请重试。"
    } finally {
      if (!signal.aborted) loading.value = false
    }
  }
  const options = computed(() => [
    { value: 0, label: "当前版本" },
    ...(history.value?.items ?? []).map((version) => ({
      value: version.version_number,
      label: `第 ${version.version_number} 版 · ${new Date(version.created_ms).toLocaleString("zh-CN")}`,
    })),
  ])
  const draft = computed<KnowledgeDraft | undefined>(() => {
    const data = history.value
    const version = data?.items.find((row) => row.version_number === selected.value)
    return data && version ? { ...version, revision: data.revision } : undefined
  })
  const item = computed(() => draft.value?.item ?? props.item)
  const differentKind = computed(
    () => Boolean(item.value?.batch_query_enabled) !== Boolean(props.item?.batch_query_enabled),
  )
  return { history, selected, options, draft, item, differentKind, loading, error, load, reset }
}
