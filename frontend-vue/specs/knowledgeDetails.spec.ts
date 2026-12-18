import { describe, expect, it, vi } from "vitest"
import { createSSRApp, effectScope, reactive, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter } from "vue-router"
import { useKnowledgeHistory } from "../src/composables/useKnowledgeHistory"
import BusinessKnowledgeDetails from "../src/components/knowledge/BusinessKnowledgeDetails.vue"
import type { BusinessKnowledgeItem } from "../src/types/api"

const access = vi.hoisted(() => ({ modules: ["knowledge", "metrics"] }))
vi.mock("../src/composables/useAuth", async () => {
  const { ref } = await import("vue")
  return { useAuth: () => ({ user: ref({ role_code: "ADMIN", modules: access.modules }) }) }
})

vi.mock("../src/components/ui/BaseModal.vue", async () => {
  const { defineComponent, h } = await import("vue")
  return {
    default: defineComponent({
      setup:
        (_, { slots }) =>
        () =>
          h("section", [slots.default?.(), slots.footer?.()]),
    }),
  }
})

async function render(item: BusinessKnowledgeItem | null) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/metrics", name: "metrics", component: { template: "<div />" } }],
  })
  await router.push("/metrics")
  return renderToString(
    createSSRApp(BusinessKnowledgeDetails as Component, {
      item,
      revision: "r1",
      metrics: [
        {
          metric_code: "A",
          metric_name: "贷款余额",
          enabled: true,
          unit: "元",
          synonyms: [],
          description: "",
          metric_explanation: "",
        },
      ],
    }).use(router),
  )
}

const knowledge: BusinessKnowledgeItem = {
  id: "k1",
  title: "完整知识标题",
  text: "第一行\n<script>不执行</script>",
  enabled: true,
  updated_at: null,
}

describe("知识与查询方案只读详情", () => {
  it("完整显示正文并转义内容，不提供编辑表单", async () => {
    const html = await render(knowledge)
    expect(html).toContain("完整知识标题")
    expect(html).toContain("第一行\n&lt;script&gt;不执行&lt;/script&gt;")
    expect(html).toContain("whitespace-pre-wrap")
    expect(html).toContain("已启用")
    expect(html).toContain("相关指标（选填）")
    expect(html).toContain("无需关联指标")
    expect(html).not.toContain("<textarea")
    expect(html).toContain("编辑知识")
    expect(html).toContain("查看历史版本")
  })
  it("方案保留停用状态并完整显示已知和未知指标及跳转链接", async () => {
    const html = await render({
      ...knowledge,
      enabled: false,
      batch_query_enabled: true,
      metric_codes: ["A", "UNKNOWN"],
    })
    expect(html).toContain("已停用")
    expect(html).toContain("关联指标")
    expect(html).toContain("贷款余额")
    expect(html).toContain("UNKNOWN")
    expect(html).toContain('href="/metrics?metric=A"')
    expect(html).toContain('href="/metrics?metric=UNKNOWN"')
    expect(html).toContain("编辑方案")
  })
  it("只开放业务知识时可以跳转到指标只读页", async () => {
    access.modules = ["knowledge"]
    try {
      const html = await render({ ...knowledge, metric_codes: ["A"] })
      expect(html).toContain("贷款余额")
      expect(html).toContain('href="/metrics?metric=A"')
    } finally {
      access.modules = ["knowledge", "metrics"]
    }
  })
  it("无条目时不呈现详情", async () => {
    expect(await render(null)).not.toContain("编辑知识")
  })
  it("旧方案只展示当前查询说明和指标", async () => {
    const oldPlan = {
      ...knowledge,
      batch_query_enabled: true,
      metric_codes: ["A"],
      report_layout: { title: "旧报告标题", sections: [{ id: "a", title: "旧固定章节" }] },
    }
    const html = await render(oldPlan)
    expect(html).toContain("贷款余额")
    expect(html).toContain("适用场景与回答说明")
    expect(html).not.toContain("报告输出结构")
    expect(html).not.toContain("旧报告标题")
    expect(html).not.toContain("旧固定章节")
  })
})

describe("详情中的历史版本", () => {
  const history = {
    available: true,
    skipped: 1,
    revision: "r1",
    items: [
      {
        version_number: 2,
        created_ms: 1000,
        item: { ...knowledge, title: "旧方案", batch_query_enabled: true },
      },
    ],
  }

  it("仅展示同一条目的历史，跨类型只能查看，切换回当前版本还原详情", async () => {
    const scope = effectScope()
    const props = reactive({ item: knowledge, revision: "r1" })
    const view = scope.run(() => useKnowledgeHistory(props, () => Promise.resolve(history)))
    if (!view) throw new Error("未初始化历史")
    await view.load()
    expect(view.options.value).toHaveLength(2)
    expect(view.history.value?.skipped).toBe(1)
    view.selected.value = 2
    expect(view.item.value?.title).toBe("旧方案")
    expect(view.differentKind.value).toBe(true)
    view.selected.value = 0
    expect(view.draft.value).toBeUndefined()
    expect(view.item.value?.title).toBe(knowledge.title)
    props.revision = "r2"
    expect(view.history.value).toBeNull()
    await view.load()
    expect(view.error.value).toContain("刷新")
    expect(view.draft.value).toBeUndefined()
    scope.stop()
  })

  it("切换条目时中止旧请求，迟到结果不能覆盖新详情", async () => {
    const scope = effectScope()
    const props = reactive({ item: knowledge, revision: "r1" })
    const signals: AbortSignal[] = []
    const view = scope.run(() =>
      useKnowledgeHistory(props, (_id, signal) => {
        signals.push(signal)
        return Promise.resolve(signals.length === 1 ? history : { ...history, items: [] })
      }),
    )
    if (!view) throw new Error("未初始化历史")
    const pending = view.load()
    props.item = { ...knowledge, id: "k2" }
    const next = view.load()
    expect(signals[0]?.aborted).toBe(true)
    await pending
    await next
    expect(view.item.value?.id).toBe("k2")
    expect(view.history.value?.items).toEqual([])
    expect(view.error.value).toBe("")
    scope.stop()
  })
})
