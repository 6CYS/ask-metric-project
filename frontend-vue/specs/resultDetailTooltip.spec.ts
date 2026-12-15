import { describe, expect, it } from "vitest"
import { formatRawResultValue, formatResultCellValue, formatResultTableValue, getResultValueTooltip } from "../src/lib/resultColumns"
import { getResultDetailRows, getResultDetailTooltip } from "../src/lib/resultDetails"

describe("图表数值展示", () => {
  it.each(["元", "万元", "亿元"])("指标名带排名也按金额单位显示小数：%s", unit => {
    const row = { metric_name: "排名前十机构存款余额", rank: 1, unit }
    expect(formatResultCellValue("1234.56", "metric_value", row)).toBe("1,234.56")
    expect(formatResultCellValue(row.rank, "rank", row)).toBe("1")
  })

  it("优先使用正式展示，缺少展示时只按明确的列、单位或数量类型识别名次", () => {
    const value_presentation = { display: "1.2345万元", value: "1.2345", unit: "万元" }
    expect(formatResultCellValue(12345, "metric_value", { unit: "元", value_presentation })).toBe("1.2345万元")
    expect(formatResultCellValue(1234, "metric_value", { unit: "名" })).toBe("1,234")
    expect(formatResultCellValue(1234, "metric_value", { quantity_kind: "ranking" })).toBe("1,234")
    expect(formatResultCellValue(1234, "metric_value", { unit: "户" })).toBe("1,234")
    expect(formatResultCellValue("1.23", "metric_value", { metric_name: "排名变化" })).toBeNull()
  })

  it("同名指标分别按值列、名次和正式展示取值，悬停可核实原值", () => {
    const row = {
      metric_name: "排名变化", unit: "元", rank: 3, raw_value: "12345.6700",
      value_presentation: { display: "1.23万元", value: "1.23", unit: "万元" },
    }
    expect(formatResultCellValue("12345.67", "metric_value", row)).toBe("1.23万元")
    expect(getResultValueTooltip("1.23", "metric_value", row)).toBe("完整原值：12345.6700")
    expect(formatResultCellValue(row.rank, " RANK ", row)).toBe("3")
    for (const column of ["current_value", "base_value", "difference", "left_value", "right_value"]) {
      expect(formatResultCellValue("-1234.56", column, row)).toBe("-1,234.56")
    }
    expect(formatResultCellValue("3", "metric_value", { metric_name: row.metric_name, unit: "名" })).toBe("3")
    expect(formatResultCellValue("0", "metric_value", { unit: "元" })).toBe("0.00")
  })

  it("空缺值不显示成零，非整数不改写为名次或户数", () => {
    for (const value of [null, "", "   ", false]) {
      expect(formatResultCellValue(value, "rank", {})).toBeNull()
      expect(formatResultCellValue(value, "metric_value", { unit: "元" })).toBeNull()
    }
    expect(formatResultCellValue(2.6, "rank", {})).toBe("2.6")
    for (const row of [{ unit: "名" }, { unit: "户" }, { quantity_kind: "ranking" }]) {
      expect(formatResultCellValue("2.6001", "metric_value", row)).toBe("2.6001")
    }
  })
})

describe("明细原值核验", () => {
  it("金额取整展示时，悬停保留已核验金额的符号、小数和尾零", () => {
    const source = { metric_value: "-1234", value_role: "分析时点", source_metric_value: "-1234.5600", unit: "元" }
    const [row] = getResultDetailRows([source])
    expect(formatResultTableValue(source.metric_value, "metric_value", source)).toBe("-1,234")
    expect(getResultDetailTooltip(row!, "metric_value")).toBe("完整原值：-1234.5600")
  })

  it("旧报告只有展示数字时，不能声称该数字是原值", () => {
    const [row] = getResultDetailRows([{ metric_value: "1234", value_role: "比较基期" }])
    expect(getResultDetailTooltip(row!, "metric_value")).toBeUndefined()
  })

  it("报告已有原值、普通取数和 SQL 增量都可核验，机构编码不当作数值", () => {
    const [report, query] = getResultDetailRows([
      { metric_value: "1.43%", raw_value: "0.014300", value_role: "分析时点" },
      { metric_value: "0.0000" },
    ])
    expect(getResultDetailTooltip(report!, "metric_value")).toBe("完整原值：0.014300")
    expect(getResultDetailTooltip(query!, "metric_value")).toBe("完整原值：0.0000")
    expect(getResultValueTooltip("1.234560", "metric_increment")).toBe("完整原值：1.234560")
    expect(formatRawResultValue("1.234560", "metric_increment")).toBeNull()
    expect(getResultValueTooltip("0012", "org_code")).toBeUndefined()
  })
})
