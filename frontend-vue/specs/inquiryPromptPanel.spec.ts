import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { afterEach, describe, expect, it, vi } from "vitest"
import InquiryPromptPanel from "../src/components/llm/InquiryPromptPanel.vue"
import * as api from "../src/lib/api"
import type { InquiryPromptDocument, InquiryPromptHistory } from "../src/types/api"

const snapshot: InquiryPromptHistory = {
  current: { version_number: 2, version_id: "a", document: { behavior: "口径", style: "简洁" } },
  revision: "rev",
  history: [{ version_number: 1, version_id: "b", document: { behavior: "", style: "" } }],
}
type Panel = {
  load(): Promise<void>
  refresh(): Promise<void>
  confirm(): Promise<void>
  draft: InquiryPromptDocument
  snapshot: InquiryPromptHistory
  comparison: string | null
  pending: "publish" | "refresh" | "rollback" | null
  error: string
}
async function setup(canWrite = true) {
  vi.spyOn(api, "getInquiryPrompt").mockResolvedValue(snapshot)
  const app = createSSRApp(InquiryPromptPanel as Component, {
    canWrite,
    refreshKey: 0,
    adminToken: "test",
  })
  let state: Panel | undefined
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$.type.__file === (InquiryPromptPanel as { __file?: string }).__file)
        state = Reflect.get(this.$, "setupState") as Panel
    },
  })
  await renderToString(app)
  if (!state) throw new Error("提示词面板初始化失败")
  await state.load()
  return state
}

afterEach(() => vi.restoreAllMocks())

describe("问数通用提示词", () => {
  it("错误变量禁止发布，冲突和刷新确认保留未保存草稿", async () => {
    const panel = await setup()
    const save = vi.spyOn(api, "publishInquiryPrompt").mockRejectedValue(new Error("版本冲突"))
    panel.draft.style = "{authorization}"
    panel.pending = "publish"
    await panel.confirm()
    expect(save).not.toHaveBeenCalled()
    panel.draft.style = "{calendar_date}"
    await panel.refresh()
    expect(panel.pending).toBe("refresh")
    panel.pending = "publish"
    await panel.confirm()
    expect(save).toHaveBeenCalledWith("rev", { document: panel.draft }, "test")
    expect(panel.error).toContain("版本冲突")
    expect(panel.draft.style).toBe("{calendar_date}")
    expect(panel.snapshot.revision).toBe("rev")
  })

  it("选择历史只做对比，回滚提交受信版本 ID 并更新服务端修订", async () => {
    const panel = await setup()
    const save = vi
      .spyOn(api, "publishInquiryPrompt")
      .mockResolvedValue({ ...snapshot, revision: "next" })
    panel.comparison = "b"
    expect(save).not.toHaveBeenCalled()
    expect(panel.draft).toEqual(snapshot.current.document)
    panel.pending = "rollback"
    await panel.confirm()
    expect(save).toHaveBeenCalledWith("rev", { rollback_version_id: "b" }, "test")
    expect(panel.snapshot.revision).toBe("next")
    expect(panel.comparison).toBeNull()
  })

  it("只读模式不得发布和回滚", async () => {
    const panel = await setup(false)
    const save = vi.spyOn(api, "publishInquiryPrompt")
    panel.comparison = "b"
    panel.pending = "rollback"
    await panel.confirm()
    panel.draft.style = "修改"
    panel.pending = "publish"
    await panel.confirm()
    expect(save).not.toHaveBeenCalled()
  })
})
