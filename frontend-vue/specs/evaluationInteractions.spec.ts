import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createSSRApp,
  h,
  reactive,
  type Component,
  type ComponentInternalInstance,
  type ComponentPublicInstance,
} from "vue"
import { renderToString } from "vue/server-renderer"
import { createMemoryHistory, createRouter, RouterView } from "vue-router"
import EvaluationDatasetPanel from "../src/components/evaluation/EvaluationDatasetPanel.vue"
import EvaluationTurnDetail from "../src/components/evaluation/EvaluationTurnDetail.vue"
import EvaluationView from "../src/views/EvaluationView.vue"
import { evaluationApi } from "../src/lib/evaluationApi"
import type { DatasetInput, EvaluationDataset, EvaluationRun } from "../src/types/evaluation"
import { runFixture } from "./evaluationFixtures"

vi.mock("@/components/AppShell.vue", async () => {
  const { defineComponent, h } = await import("vue")
  return {
    default: defineComponent({
      setup:
        (_, { slots }) =>
        () =>
          h("main", slots.default?.()),
    }),
  }
})

// 当前测试入口以 SSR 编译 Vue；直接调用真实组件处理器，桌面浮层与焦点另行验收。
function capture(app: ReturnType<typeof createSSRApp>, component: Component) {
  let instance: ComponentInternalInstance | undefined
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (
        this.$.type === component ||
        this.$.type.__file === (component as { __file?: string }).__file
      )
        instance = this.$
    },
  })
  return () => {
    if (!instance) throw new Error("未捕获组件实例")
    const state: unknown = Reflect.get(instance, "setupState")
    if (!state || typeof state !== "object") throw new Error("组件缺少 setup 状态")
    return state as Record<string, unknown>
  }
}
type Editor = {
  open(dataset?: EvaluationDataset): void
  addGroup(): void
  removeGroup(index: number): void
  handleImport(event: Event): void
  confirmAction(): Promise<void>
  closeConfirmation(): void
  draft: DatasetInput
  pendingAction: object | null
  error: string
}
async function dirtyEditor() {
  const app = createSSRApp(EvaluationDatasetPanel as Component, {
    datasets: [runFixture().dataset],
    busy: false,
  })
  const captured = capture(app, EvaluationDatasetPanel as Component)
  await renderToString(app)
  const editor = captured() as Editor
  editor.open()
  editor.addGroup()
  return editor
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("问题集确认操作", () => {
  it("切换前保留草稿，取消不切换，确认后才打开目标问题集", async () => {
    const editor = await dirtyEditor()
    const draft = editor.draft
    editor.open(runFixture().dataset)
    expect(editor.pendingAction).not.toBeNull()
    expect(editor.draft).toBe(draft)
    editor.closeConfirmation()
    expect(editor.draft).toBe(draft)
    editor.open(runFixture().dataset)
    await editor.confirmAction()
    expect(editor.draft.name).toBe("隔离题集")
    expect(editor.draft.groups).toHaveLength(1)
  })
  it("移除会话先确认，取消保留，重复确认不会删除下一个会话", async () => {
    const editor = await dirtyEditor()
    editor.removeGroup(0)
    expect(editor.draft.groups).toHaveLength(2)
    editor.closeConfirmation()
    expect(editor.draft.groups).toHaveLength(2)
    const retainedId = editor.draft.groups[1]?.id
    editor.removeGroup(0)
    editor.draft.groups.reverse()
    await Promise.all([editor.confirmAction(), editor.confirmAction()])
    expect(editor.draft.groups).toHaveLength(1)
    expect(editor.draft.groups[0]?.id).toBe(retainedId)
  })
  it("导入取消不读取文件，确认只读取一次，失败保留原草稿并允许重试", async () => {
    const editor = await dirtyEditor()
    const draft = editor.draft
    const text = vi.fn().mockRejectedValue(new Error("文件读取失败"))
    const event = new Event("change")
    Object.defineProperty(event, "target", { value: { files: [{ size: 10, text }], value: "x" } })
    editor.handleImport(event)
    expect(text).not.toHaveBeenCalled()
    editor.closeConfirmation()
    expect(text).not.toHaveBeenCalled()
    editor.handleImport(event)
    await Promise.all([editor.confirmAction(), editor.confirmAction()])
    expect(text).toHaveBeenCalledTimes(1)
    expect(editor.error).toBe("文件读取失败")
    expect(editor.draft).toBe(draft)
    expect(editor.pendingAction).not.toBeNull()
    text.mockResolvedValue(JSON.stringify(runFixture().dataset))
    await editor.confirmAction()
    expect(text).toHaveBeenCalledTimes(2)
    expect(editor.draft.groups).toHaveLength(1)
  })
})

type ViewState = {
  state: { activate(): Promise<void>; deactivate(): void }
  datasetEditor: {
    isDirty(): boolean
    deleted?(id: string): Promise<void>
    saved?(dataset: EvaluationDataset): void
  }
  reviewEditor: { isDirty(): boolean }
  pendingLeave: object | null
  selectRun(id: string): Promise<void>
  openRun(): Promise<void>
  runDialogOpen: boolean
  saveDataset(input: DatasetInput, existing?: EvaluationDataset): Promise<void>
  changeTab(tab: string): void
  closeLeaveConfirmation(): void
  confirmLeave(): Promise<void>
  cancelRun(run: EvaluationRun): Promise<void> | void
  confirmCancelRun(): Promise<void>
  pendingCancelRun: EvaluationRun | null
  requestDeleteRun(run: EvaluationRun): void
  requestDeleteDataset(dataset: EvaluationDataset): void
  closeDelete(): void
  confirmDelete(): Promise<void>
  pendingDelete: { kind: "run" | "dataset"; value: EvaluationRun | EvaluationDataset } | null
  actionError: string
}
async function view() {
  const run = runFixture({ status: "running", finished_at: null })
  vi.spyOn(evaluationApi, "listDatasets").mockResolvedValue([run.dataset])
  vi.spyOn(evaluationApi, "listRuns").mockResolvedValue([run])
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/evaluations", name: "evaluations", component: EvaluationView as Component },
      { path: "/other", component: { render: () => h("p", "其他页面") } },
    ],
  })
  await router.push("/evaluations?tab=datasets")
  const app = createSSRApp(RouterView)
  app.use(router)
  const captured = capture(app, EvaluationView as Component)
  await renderToString(app)
  const state = captured() as ViewState
  await state.state.activate()
  return { state, router, run }
}

it.each([true, false])("测评列表首次读取失败与成功空列表分别显示（失败 %s）", async (failed) => {
  vi.spyOn(evaluationApi, "listDatasets").mockResolvedValue([])
  const runs = vi.spyOn(evaluationApi, "listRuns").mockResolvedValue([])
  if (failed) runs.mockRejectedValueOnce(new Error("暂不可用"))
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/evaluations", name: "evaluations", component: EvaluationView as Component }],
  })
  await router.push("/evaluations")
  const app = createSSRApp(RouterView).use(router)
  app.mixin({
    async serverPrefetch(this: ComponentPublicInstance) {
      if (this.$.type !== EvaluationView) return
      const { state } = Reflect.get(this.$, "setupState") as { state: { refresh(): Promise<void> } }
      await state.refresh()
    },
  })
  const html = await renderToString(app)
  expect(html.includes("测评中心加载失败")).toBe(failed)
  expect(html.includes("还没有测评批次")).toBe(!failed)
})

describe("测评页离开与停止确认", () => {
  it.each([true, false])(
    "同轮人工复核变更时同步表单，保留有冲突的本地草稿（编辑中 %s）",
    async (editing) => {
      const review = { verdict: "passed", note: "原记录", reviewer: "复核员", updated_at: "1" }
      const turn = reactive({ ...runFixture().turns[0], review })
      const onReview = vi.fn()
      const app = createSSRApp(EvaluationTurnDetail as Component, {
        detail: { turn, messages: [] },
        loading: false,
        error: "",
        busy: false,
        onReview,
      })
      const captured = capture(app, EvaluationTurnDetail as Component)
      app.mixin({
        created(this: ComponentPublicInstance) {
          if (this.$parent) return
          if (editing) captured().note = "我的草稿"
          turn.review = { ...review, verdict: "failed", note: "外部复核", updated_at: "2" }
        },
      })
      const html = await renderToString(app)
      const editor = captured() as {
        note: string
        verdict: string
        saved: boolean
        save(): void
        resetDraft(): void
      }
      expect(html.includes("复核结果已更新")).toBe(editing)
      if (editing) {
        expect(editor.note).toBe("我的草稿")
        expect(editor.saved).toBe(false)
        editor.save()
        expect(onReview).not.toHaveBeenCalled()
        editor.resetDraft()
      }
      expect(editor.note).toBe("外部复核")
      expect(editor.verdict).toBe("failed")
      expect(editor.saved).toBe(true)
    },
  )
  it("已有复核再编辑时撤下已记录提示，提交前后均以实际回执为准", async () => {
    const review = { verdict: "passed", note: "已核对", reviewer: "复核员", updated_at: "" }
    const onReview = vi.fn()
    const turn = reactive({ ...runFixture().turns[0], review })
    const app = createSSRApp(EvaluationTurnDetail as Component, {
      detail: { turn, messages: [] },
      loading: false,
      error: "",
      busy: false,
      onReview,
    })
    const captured = capture(app, EvaluationTurnDetail as Component)
    await renderToString(app)
    const editor = captured() as { note: string; verdict: string; saved: boolean; save(): void }
    expect(editor.saved).toBe(true)
    editor.note = " 有疑问 "
    expect(editor.saved).toBe(false)
    editor.verdict = "failed"
    editor.save()
    expect(onReview).toHaveBeenCalledWith({ verdict: "failed", note: "有疑问", simple: true })
    expect(editor.saved).toBe(false)
    editor.note = review.note
    expect(editor.saved).toBe(false)
    editor.verdict = review.verdict
    expect(editor.saved).toBe(true)
    editor.note = "补充依据"
    turn.review = { ...review, note: "旧回执" }
    expect(editor.note).toBe("补充依据")
    expect(editor.saved).toBe(false)
    turn.review = { ...review, note: "补充依据" }
    expect(editor.saved).toBe(true)
  })
  it("未保存的复核拦截切轮次、关闭、切批次、切分区和离开页面，确认后才移动", async () => {
    const { state, router } = await view()
    try {
      const initial = "/evaluations?tab=runs&run=a&turn=first"
      await router.replace(initial)
      state.reviewEditor = { isDirty: () => true }
      for (const target of [
        "/evaluations?tab=runs&run=a&turn=second",
        "/evaluations?tab=runs&run=a",
        "/evaluations?tab=runs&run=b",
        "/evaluations?tab=compare",
        "/other",
      ]) {
        const moving = router.push(target)
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(state.pendingLeave).not.toBeNull()
        state.closeLeaveConfirmation()
        await moving
        expect(router.currentRoute.value.fullPath).toBe(initial)
      }
      const accepted = state.selectRun("b")
      await new Promise((resolve) => setTimeout(resolve, 0))
      await state.confirmLeave()
      await accepted
      expect(router.currentRoute.value.query).toEqual({ tab: "runs", run: "b" })
    } finally {
      state.state.deactivate()
    }
  })
  it("经查看批次离开问题集也须确认，旧保存回执不得重置新编辑器", async () => {
    const { state, router, run } = await view()
    try {
      state.datasetEditor = { isDirty: () => true }
      const moving = state.selectRun(run.id)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(state.pendingLeave).not.toBeNull()
      state.closeLeaveConfirmation()
      await moving
      expect(router.currentRoute.value.query.tab).toBe("datasets")
      const saved = vi.fn()
      vi.spyOn(evaluationApi, "saveDataset").mockResolvedValue({ ...run.dataset, version: 2 })
      const saving = state.saveDataset(run.dataset, run.dataset)
      state.datasetEditor = { isDirty: () => true, saved }
      await saving
      expect(saved).not.toHaveBeenCalled()
    } finally {
      state.state.deactivate()
    }
  })
  it("保存中的问题集不被切换打断，失败后可带原草稿重试", async () => {
    const { state, router, run } = await view()
    try {
      const saved = vi.fn()
      state.datasetEditor = { isDirty: () => true, saved }
      let fail: (reason: Error) => void = () => undefined
      const pending = new Promise<EvaluationDataset>((_, reject) => {
        fail = reject
      })
      const next = { ...run.dataset, version: 2 }
      const save = vi
        .spyOn(evaluationApi, "saveDataset")
        .mockReturnValueOnce(pending)
        .mockResolvedValueOnce(next)
      const saving = state.saveDataset(run.dataset, run.dataset)
      await state.selectRun(run.id)
      expect(router.currentRoute.value.query.tab).toBe("datasets")
      expect(state.pendingLeave).toBeNull()
      fail(new Error("保存超时"))
      await saving
      expect(saved).not.toHaveBeenCalled()
      expect(state.actionError).toBe("保存超时")
      expect(state.datasetEditor.isDirty()).toBe(true)
      await state.saveDataset(run.dataset, run.dataset)
      expect(save).toHaveBeenCalledTimes(2)
      expect(saved).toHaveBeenCalledWith(next)
      expect(state.actionError).toBe("")
    } finally {
      state.state.deactivate()
    }
  })
  it("从页头发起测评前也保护草稿，取消留在原处，确认后才打开新建窗口", async () => {
    const { state } = await view()
    try {
      state.datasetEditor = { isDirty: () => true }
      const cancelled = state.openRun()
      state.closeLeaveConfirmation()
      await cancelled
      expect(state.runDialogOpen).toBe(false)
      const allowed = state.openRun()
      await state.confirmLeave()
      await allowed
      expect(state.runDialogOpen).toBe(true)
    } finally {
      state.state.deactivate()
    }
  })
  it("批次删除必须确认，取消保留数据；失败保留弹窗，成功才关闭且不重复提交", async () => {
    const { state, run } = await view()
    const completed = { ...run, status: "completed" as const }
    const remove = vi.spyOn(evaluationApi, "deleteRun").mockRejectedValue(new Error("删除未完成"))
    try {
      state.requestDeleteRun(run)
      expect(state.pendingDelete).toBeNull()
      state.requestDeleteRun(completed)
      expect(remove).not.toHaveBeenCalled()
      state.closeDelete()
      expect(remove).not.toHaveBeenCalled()
      state.requestDeleteRun(completed)
      await Promise.all([state.confirmDelete(), state.confirmDelete()])
      expect(remove).toHaveBeenCalledTimes(1)
      expect(state.pendingDelete?.value.id).toBe(run.id)
      expect(state.actionError).toBe("删除未完成")
      remove.mockResolvedValue(undefined)
      await state.confirmDelete()
      expect(state.pendingDelete).toBeNull()
      expect(remove).toHaveBeenCalledTimes(2)
    } finally {
      state.state.deactivate()
    }
  })
  it("删除问题集只在确认后发送，取消不清除未保存草稿", async () => {
    const { state, run } = await view()
    const remove = vi.spyOn(evaluationApi, "deleteDataset").mockResolvedValue(undefined)
    try {
      state.datasetEditor = { isDirty: () => true, deleted: () => Promise.resolve() }
      state.requestDeleteDataset(run.dataset)
      state.closeDelete()
      expect(remove).not.toHaveBeenCalled()
      expect(state.datasetEditor.isDirty()).toBe(true)
      state.requestDeleteDataset(run.dataset)
      await state.confirmDelete()
      expect(remove).toHaveBeenCalledWith(run.dataset)
      expect(state.pendingDelete).toBeNull()
    } finally {
      state.state.deactivate()
    }
  })
  it("未保存草稿切换分区和离开路由都等待确认，取消保留原位置", async () => {
    const { state, router } = await view()
    try {
      state.datasetEditor = { isDirty: () => true }
      state.changeTab("compare")
      expect(router.currentRoute.value.query.tab).toBe("datasets")
      state.closeLeaveConfirmation()
      expect(router.currentRoute.value.query.tab).toBe("datasets")
      const rejected = router.push("/other")
      await vi.waitFor(() => expect(router.currentRoute.value.path).toBe("/evaluations"))
      await new Promise((resolve) => setTimeout(resolve, 0))
      state.closeLeaveConfirmation()
      await rejected
      expect(router.currentRoute.value.path).toBe("/evaluations")
      const accepted = router.push("/other")
      await new Promise((resolve) => setTimeout(resolve, 0))
      await state.confirmLeave()
      await accepted
      expect(router.currentRoute.value.path).toBe("/other")
    } finally {
      state.state.deactivate()
    }
  })
  it("停止失败保留确认与错误，重复点击不重发，成功才关闭", async () => {
    const { state, run } = await view()
    try {
      const cancel = vi
        .spyOn(evaluationApi, "cancelRun")
        .mockRejectedValue(new Error("停止服务不可用"))
      await state.cancelRun(run)
      expect(cancel).not.toHaveBeenCalled()
      await Promise.all([state.confirmCancelRun(), state.confirmCancelRun()])
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(state.actionError).toBe("停止服务不可用")
      expect(state.pendingCancelRun?.id).toBe(run.id)
      cancel.mockResolvedValue({ ...run, status: "cancelled" })
      await state.confirmCancelRun()
      expect(cancel).toHaveBeenCalledTimes(2)
      expect(state.pendingCancelRun).toBeNull()
    } finally {
      state.state.deactivate()
    }
  })
})

it.each(["needs_review", "partial"] as const)(
  "执行页按人工复核 %s 统计已评分轮数",
  async (verdict) => {
    const run = runFixture({ status: "running", finished_at: null })
    const turn = run.turns[0]
    if (!turn) throw new Error("缺少轮次")
    if (verdict === "needs_review")
      turn.ai_score = { score: 1, reason: "", model: "judge", updated_at: "1" }
    turn.review = { verdict, note: "复核", reviewer: "测试", updated_at: "2" }
    const html = await renderExecution(run)
    expect(html).toContain(`已评分 ${verdict === "needs_review" ? 0 : 1} 轮`)
  },
)

async function renderExecution(active?: EvaluationRun) {
  const run = runFixture()
  vi.spyOn(evaluationApi, "listDatasets").mockResolvedValue([run.dataset])
  vi.spyOn(evaluationApi, "listRuns").mockResolvedValue(active ? [active] : [])
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/evaluations", name: "evaluations", component: EvaluationView as Component }],
  })
  await router.push("/evaluations?tab=execute")
  const app = createSSRApp(RouterView).use(router)
  app.mixin({
    async serverPrefetch(this: ComponentPublicInstance) {
      if (this.$.type !== EvaluationView) return
      const { state } = Reflect.get(this.$, "setupState") as { state: { refresh(): Promise<void> } }
      await state.refresh()
    },
  })
  return renderToString(app)
}

it("只保留测评集、执行测评和测评结果三个分区，执行页直接配置测评", async () => {
  const html = await renderExecution()
  for (const label of ["测评集", "执行测评", "测评结果", "测评范围", "开始测评", "AI 评分"])
    expect(html).toContain(label)
  expect(html).not.toContain("逐题人工复核")
})
