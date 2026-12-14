import { createSSRApp, type Component, type ComponentPublicInstance } from "vue"
import { renderToString } from "vue/server-renderer"
import { describe, expect, it, vi } from "vitest"
import MetricRelationsPanel from "../src/components/metrics/MetricRelationsPanel.vue"
import MetricRelationTransfer from "../src/components/metrics/MetricRelationTransfer.vue"
import * as api from "../src/lib/api"
import {
  exportRelations,
  previewRelations,
  previewWorkbookRows,
} from "../src/lib/metricRelationTransfer"
import type { MetricRelation, MetricRelationWriteResult } from "../src/types/metricRelationships"

const entry: MetricRelation = {
  id: "r1",
  parent: "RATE",
  kind: "ratio",
  children: ["A", "B"],
  status: "approved",
  source: "占比",
  origin: "managed",
  editable: true,
}
const preset: MetricRelation = { ...entry, id: "preset", origin: "topic", editable: false }
const metrics = ["A", "B", "RATE", "C"].map((metric_code) => ({
  metric_code,
  enabled: metric_code !== "C",
}))
const all = [entry, preset]
const file = exportRelations(all, "v1")
const preview = (items: unknown[], revision = "v1") =>
  previewRelations(JSON.stringify({ ...file, items, revision }), all, metrics, "v1")
const item = file.items[0]!

describe("指标关系批量交换", () => {
  it("只导出可维护关系，原文件回读无改动，不将未列出的关系标记删除", () => {
    expect(file.items).toHaveLength(1)
    expect(preview(file.items)[0]?.action).toBe("无变化")
    expect(preview([])).toEqual([])
  })
  it("按关系标识预填，保留分子分母顺序，原关系不变", () => {
    const [change] = preview([{ ...item, children: ["B", "A"] }])
    expect(change?.action).toBe("编辑")
    expect(change?.fields?.children).toEqual(["B", "A"])
    expect(change?.current).toBe(entry)
    expect(entry.children).toEqual(["A", "B"])
  })
  it("新增关系默认未启用，不能从文件启用或停用", () => {
    const draft = { ...item, id: undefined, status: "draft", kind: "classification" }
    expect(preview([draft])[0]?.action).toBe("新增")
    expect(preview([{ ...draft, status: "approved" }])[0]?.error).toContain("draft（问数未启用）")
    expect(preview([{ ...item, status: "retired" }])[0]?.error).toBeTruthy()
  })
  it("旧版本、未知格式和错误结构不进入预览", () => {
    expect(() => preview([item], "v0")).toThrow(/版本/)
    expect(() => previewRelations("{}", all, metrics, "v1")).toThrow(/格式/)
    expect(() => previewRelations("{", all, metrics, "v1")).toThrow(/JSON/)
  })
  it("重复标识两行均禁止载入", () => {
    expect(preview([item, { ...item, source: "变化" }]).every((row) => row.error)).toBe(true)
  })
  it.each([
    { id: "preset" },
    { id: "unknown" },
    { parent: "B", children: ["RATE", "A"] },
    { editable: true },
    { children: ["A"] },
    { children: ["A", "B", "C"] },
    { children: ["RATE", "B"] },
    { children: ["A", "A"] },
    { children: ["A", "C"] },
    { children: ["A", "unknown"] },
    { source: " " },
    { kind: "constructor" },
  ])("阻止越权或不合法的输入 %j", (patch) => {
    const row = preview([{ ...item, ...patch }])[0]
    expect(row?.error).toBeTruthy()
    expect(row?.fields).toBeUndefined()
  })
})

describe("指标关系工作簿预览", () => {
  it("旧浏览器中工作簿预览和导出都可发起请求，完成后释放定时器", async () => {
    const app = createSSRApp(MetricRelationTransfer as Component, {
      items: all,
      revision: "v1",
      metrics,
      disabled: false,
    })
    type TransferState = {
      input: { files: File[]; value: string }
      preview(): Promise<void>
      exportExcel(): Promise<void>
      error: string
      exportError: string
    }
    let state: TransferState | undefined
    app.mixin({
      created(this: ComponentPublicInstance) {
        if (!this.$.parent) state = Reflect.get(this.$, "setupState") as TransferState
      },
    })
    await renderToString(app)
    if (!state) throw new Error("未取得工作簿面板")
    const workbook = new File([""], "关系.xlsx")
    state.input = { files: [workbook], value: workbook.name }
    vi.stubGlobal("AbortSignal", class {})
    vi.useFakeTimers()
    try {
      const read = vi.spyOn(api, "previewRelationshipWorkbook").mockResolvedValue({
        revision: "v1",
        rows: [],
      })
      const write = vi.spyOn(api, "exportRelationshipWorkbook").mockResolvedValue()
      await state.preview()
      await state.exportExcel()
      expect(state.error).toBe("")
      expect(state.exportError).toBe("")
      expect(read).toHaveBeenCalledWith(workbook, "v1", expect.objectContaining({ aborted: false }))
      expect(write).toHaveBeenCalledWith(expect.objectContaining({ aborted: false }))
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it("从预览保存后提示重新导出，手工编辑不提示导入步骤", async () => {
    const app = createSSRApp(MetricRelationsPanel as Component, {
      metrics: [],
      selectedCode: entry.parent,
    })
    type PanelState = {
      initial: MetricRelation | null
      saved(result: MetricRelationWriteResult): Promise<void>
      savedNotice: string
    }
    let state: PanelState | undefined
    app.mixin({
      created(this: ComponentPublicInstance) {
        // 只访问根面板的脚本状态，不为隔离测试扩大生产组件的公开接口。
        if (!this.$.parent) state = Reflect.get(this.$, "setupState") as PanelState
      },
    })
    await renderToString(app)
    if (!state) throw new Error("未取得指标关系面板")
    const list = vi.spyOn(api, "listMetricRelationships").mockResolvedValue({
      revision: "v2",
      items: [entry],
      warnings: [],
    })
    try {
      state.initial = entry
      await state.saved({ item: entry, revision: "v2" })
      expect(state.savedNotice).toContain("重新导出")
      state.initial = null
      await state.saved({ item: entry, revision: "v2" })
      expect(state.savedNotice).not.toContain("重新导出")
    } finally {
      list.mockRestore()
    }
  })

  it("复用 JSON 校验并保留原行号、跳过说明和错误位置", () => {
    const result = previewWorkbookRows(
      {
        revision: "v1",
        rows: [
          { number: 2, note: "顶层指标" },
          { number: 4, error: "含公式" },
          { number: 5, item: { ...item, children: ["B", "A"] } },
          { number: 6, item: { ...item, id: "preset" } },
          {
            number: 7,
            item: {
              parent: "A",
              children: ["B"],
              status: "draft",
              source: "说明",
              kind: "classification",
            },
            note: "核对名称",
          },
        ],
      },
      all,
      metrics,
      "v1",
    )
    expect(result.map((row) => row.number)).toEqual([2, 4, 5, 6, 7])
    expect(result.map((row) => row.action)).toEqual([
      "跳过",
      "无法载入",
      "编辑",
      "无法载入",
      "新增",
    ])
    expect(result[2]?.fields?.children).toEqual(["B", "A"])
    expect(result[4]?.note).toBe("核对名称")
    expect(() => previewWorkbookRows({ revision: "v0", rows: [] }, all, metrics, "v1")).toThrow(
      /版本/,
    )
  })
})
