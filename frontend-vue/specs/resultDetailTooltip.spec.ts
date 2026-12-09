import { describe, expect, it } from "vitest"
import { formatRawResultValue, formatResultTableValue, getResultValueTooltip } from "../src/lib/resultColumns"
import { getResultDetailRows, getResultDetailTooltip } from "../src/lib/resultDetails"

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
