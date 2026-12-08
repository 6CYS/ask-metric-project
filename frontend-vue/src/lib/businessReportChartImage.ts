import { initBusinessChart } from "./businessChartEngine"
import { businessChartOption, defaultReportChartView } from "./businessReportChart"
import type { BusinessReportChart } from "@/types/api"

/** 纸面没有滑动窗口，按完整数据集排布，复用屏幕图表的数值、单位和标签。 */
export async function renderBusinessReportChartImage(chart: BusinessReportChart): Promise<string> {
  await document.fonts.ready
  const view = defaultReportChartView(chart)
  const count = chart.type === "grouped_bar" ? chart.categories.length : chart.points.length
  const seriesCount = chart.type === "grouped_bar" ? chart.series.length : 1
  const horizontal = view === "horizontal_bar"
  const width = horizontal || chart.type === "pie" ? 900 : Math.max(900, 140 + count * Math.max(78, seriesCount * 44))
  const height = horizontal ? Math.max(360, 112 + count * Math.max(42, seriesCount * 28 + 16)) : 380
  const option = businessChartOption(chart, view, { width, height })
  if (!option) throw new Error("图表数据不完整，无法导出 PDF。")
  const canvas = document.createElement("canvas")
  const instance = initBusinessChart(canvas, undefined, { width, height, devicePixelRatio: 2 })
  try {
    instance.setOption({ ...option, animation: false, dataZoom: [], backgroundColor: "#fff" })
    return instance.getDataURL({ type: "png", pixelRatio: 2, backgroundColor: "#fff" })
  } finally {
    instance.dispose()
  }
}
