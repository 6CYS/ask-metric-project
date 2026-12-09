import { expect, it, vi } from "vitest"
import { readAnswerPdfParts } from "../src/lib/answerPdfContent"

it("明细区内滚动后仍按正文、明细、后续分析的页面布局导出", () => {
  const root = { querySelectorAll: () => [details, analysis, title, hidden] }
  const scrollBox = { parentElement: root, scrollTop: 480, scrollLeft: 0 }
  function block(innerText: string, top: number, parent: object, height = 20) {
    return {
      innerText, tagName: "P", dataset: {}, parentElement: parent, scrollTop: 0, scrollLeft: 0,
      getBoundingClientRect: () => ({ top, left: 0, width: 300, height }),
    }
  }
  const title = block("经营概况", 80, root)
  const details = block("当前页的明细", -210, scrollBox)
  const analysis = block("数据解读", 650, root)
  const hidden = block("折叠的内容", 500, root, 0)
  vi.stubGlobal("HTMLTableElement", class {})
  try {
    const parts = readAnswerPdfParts(root as unknown as HTMLElement)
    expect(parts.map(part => part.kind === "text" && part.text)).toEqual([
      "经营概况", "当前页的明细", "数据解读",
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})
