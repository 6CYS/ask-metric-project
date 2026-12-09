import {
  createSSRApp,
  type Component,
  type ComponentPublicInstance,
  type ComponentInternalInstance,
} from "vue"
import { renderToString } from "vue/server-renderer"
import { beforeEach, describe, expect, it, vi } from "vitest"

import KnowledgeWorkbookActions from "../src/components/knowledge/KnowledgeWorkbookActions.vue"
import * as api from "../src/lib/api"
import type { KnowledgeWorkbookPreview } from "../src/types/api"

vi.mock("../src/lib/api", async (loadOriginal) => ({
  ...(await loadOriginal<typeof api>()),
  exportKnowledgeWorkbook: vi.fn(),
  importKnowledgeWorkbook: vi.fn(),
}))

const available: KnowledgeWorkbookPreview = {
  revision: "r1",
  rows: [{ row: 2, id: "target", title: "贷款", action: "update", changes: ["标题"] }],
  counts: { create: 0, update: 1, unchanged: 0, error: 0 },
}

async function actions(onImported = vi.fn(), onExportFinished = vi.fn()) {
  const app = createSSRApp(KnowledgeWorkbookActions as Component, {
    kind: "plan",
    onImported,
    onExportFinished,
  })
  let instance: ComponentInternalInstance | undefined
  app.mixin({
    created(this: ComponentPublicInstance) {
      if (this.$.type.__file === (KnowledgeWorkbookActions as { __file?: string }).__file)
        instance = this.$
    },
  })
  await renderToString(app)
  if (!instance) throw new Error("未取得 Excel 操作组件")
  return Reflect.get(instance, "setupState") as {
    download(): Promise<void>
    selectFile(file: File): Promise<void>
    previewFile(): Promise<void>
    applyFile(): Promise<void>
    preview: KnowledgeWorkbookPreview | null
    previewRows: KnowledgeWorkbookPreview["rows"]
    error: string
  }
}

beforeEach(() => vi.resetAllMocks())

it("导出失败后重试成功，向列表发送最新结果清除失败提示", async () => {
  const onExportFinished = vi.fn()
  const state = await actions(vi.fn(), onExportFinished)
  vi.mocked(api.exportKnowledgeWorkbook)
    .mockRejectedValueOnce(new Error("导出暂时不可用"))
    .mockResolvedValueOnce(undefined)
  await state.download()
  await state.download()
  expect(onExportFinished.mock.calls).toEqual([["导出暂时不可用"], []])
})

describe("查询方案 Excel 导入", () => {
  const file = new File(["sample"], "方案.xlsx")

  it("使用原文件先预览，确认时带上预览版本且同时只能提交一次", async () => {
    const onImported = vi.fn()
    const state = await actions(onImported)
    const request = vi.mocked(api.importKnowledgeWorkbook).mockResolvedValue(available)
    await state.applyFile()
    expect(request).not.toHaveBeenCalled()
    await state.selectFile(file)
    expect(request.mock.calls).toEqual([["plan", file]])
    await Promise.all([state.applyFile(), state.applyFile()])
    expect(request.mock.calls[1]).toEqual(["plan", file, "r1"])
    expect(request).toHaveBeenCalledTimes(2)
    expect(onImported).toHaveBeenCalledTimes(1)
  })

  it("大于 4 MiB 的文件不上传，并清除上一份文件的预览", async () => {
    const state = await actions()
    const request = vi.mocked(api.importKnowledgeWorkbook).mockResolvedValue(available)
    await state.selectFile(file)
    const large = new File([new Uint8Array(4 * 1024 * 1024 + 1)], "过大.xlsx")
    await state.selectFile(large)
    expect(state.preview).toBeNull()
    expect(state.error).toContain("4 MiB")
    await state.previewFile()
    await state.applyFile()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("文件含错误行和全部无变化均不可提交", async () => {
    const state = await actions()
    const request = vi.mocked(api.importKnowledgeWorkbook)
    for (const counts of [
      { create: 1, update: 0, unchanged: 0, error: 1 },
      { create: 0, update: 0, unchanged: 1, error: 0 },
    ]) {
      request.mockResolvedValue({ ...available, counts })
      await state.selectFile(file)
      await state.applyFile()
    }
    expect(request.mock.calls).toEqual([
      ["plan", file],
      ["plan", file],
    ])
  })

  it("无变化行中只显示含保留目标提示的行，且无需提交", async () => {
    const state = await actions()
    const retained = {
      row: 3,
      id: "updated-target",
      title: "目标已更新",
      action: "unchanged" as const,
      message: "Excel 未改动此行，保留目标内容。",
    }
    const request = vi.mocked(api.importKnowledgeWorkbook).mockResolvedValue({
      revision: "r2",
      counts: { create: 0, update: 0, unchanged: 2, error: 0 },
      rows: [{ row: 2, title: "一致", action: "unchanged" }, retained],
    })
    await state.selectFile(file)
    expect(state.previewRows).toEqual([retained])
    await state.applyFile()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it("冲突后必须用同一文件重新预览，再按新版本确认", async () => {
    const state = await actions()
    const request = vi
      .mocked(api.importKnowledgeWorkbook)
      .mockResolvedValueOnce(available)
      .mockRejectedValueOnce(new api.ApiError("已变更", 409))
      .mockResolvedValue({ ...available, revision: "r2" })
    await state.selectFile(file)
    await state.applyFile()
    expect(state.preview).toBeNull()
    expect(state.error).toContain("重新预览")
    await state.applyFile()
    expect(request).toHaveBeenCalledTimes(2)
    await state.previewFile()
    await state.applyFile()
    expect(request.mock.calls.slice(2)).toEqual([
      ["plan", file],
      ["plan", file, "r2"],
    ])
  })
})
