import { describe, expect, it } from "vitest"
import { createSSRApp, type Component } from "vue"
import { renderToString } from "vue/server-renderer"
import MetricRelationshipGraph from "../src/components/metrics/MetricRelationshipGraph.vue"
import type { MetricItem } from "../src/types/api"
import type { MetricRelation } from "../src/types/metricRelationships"

function relation(
  parent: string,
  children: string[],
  extra: Partial<MetricRelation> = {},
): MetricRelation {
  return {
    id: `${parent}-${children.join("-")}`,
    parent,
    children,
    status: "draft",
    kind: "classification",
    source: "业务下钻",
    origin: "managed",
    editable: true,
    ...extra,
  }
}
function render(
  selected: string,
  relations: MetricRelation[],
  missing = "",
  disabled = "",
  units: Record<string, string> = {},
) {
  const codes = new Set([selected, ...relations.flatMap((item) => [item.parent, ...item.children])])
  const metrics: MetricItem[] = [...codes]
    .filter((code) => code !== missing)
    .map((code) => ({
      metric_code: code,
      metric_name: `指标${code}`,
      metric_explanation: "",
      description: "",
      synonyms: [],
      enabled: code !== disabled,
      unit: units[code] ?? null,
    }))
  return renderToString(
    createSSRApp(MetricRelationshipGraph as Component, { selected, relations, metrics }),
  )
}

describe("指标血缘的直接上下级", () => {
  it("跨多条维护记录去重，显示本页下级并可按名称编号搜索", async () => {
    const children = Array.from({ length: 30 }, (_, index) => `CHILD_${index}`)
    const html = await render("ROOT", [
      relation("ROOT", children.slice(0, 15)),
      relation("ROOT", children.slice(15)),
      relation("ROOT", ["CHILD_0"]),
    ])
    expect(html).toContain('aria-label="直接下级"')
    expect(html).toContain('aria-label="搜索下级名称、编号"')
    expect(html).toContain('aria-label="下一页"')
    expect(html).toContain('data-metric-node="CHILD_4"')
    expect(html).not.toContain('data-metric-node="CHILD_5"')
    expect(html.match(/data-metric-node=/g)).toHaveLength(6)
    expect(html).toContain("共 30 条")
  })
  it("只展示可绑定的有效下钻边，排除公式、预置投影及停用关系", async () => {
    const html = await render(
      "ROOT",
      [
        relation("P", ["ROOT"]),
        relation("ROOT", ["CHILD", "MISSING", "DISABLED"]),
        relation("ROOT", ["PRESET"], { origin: "topic", editable: false }),
        relation("ROOT", ["RETIRED"], { status: "retired" }),
        relation("ROOT", ["SUM"], { kind: "composition" }),
        relation("RATIO", ["ROOT", "DEN"], { kind: "ratio" }),
      ],
      "MISSING",
      "DISABLED",
    )
    expect(html.match(/data-metric-node=/g)).toHaveLength(3)
    for (const code of ["P", "ROOT", "CHILD"]) expect(html).toContain(`data-metric-node="${code}"`)
    for (const code of ["PRESET", "RETIRED", "SUM", "RATIO", "DEN", "MISSING", "DISABLED"])
      expect(html).not.toContain(`data-metric-node="${code}"`)
  })
  it("进入中间节点展示唯一上级路径，图区仅绘一跳", async () => {
    const html = await render("C", [
      relation("A", ["B"]),
      relation("B", ["C"]),
      relation("C", ["D"]),
      relation("D", ["E"]),
    ])
    expect(html).toContain('aria-label="下钻路径"')
    expect(html).toContain("指标A")
    expect(html.match(/data-metric-node=/g)).toHaveLength(3)
    expect(html).not.toContain('data-metric-node="A"')
    expect(html).not.toContain("指标E")
  })
  it("多个上级展示为并列关系，不能伪造一条祖先路径", async () => {
    const html = await render("C", [relation("A", ["C"]), relation("B", ["C"])])
    expect(html).not.toContain('aria-label="下钻路径"')
    expect(html.match(/data-role="parent"/g)).toHaveLength(2)
  })
  it("没有上下级时展示独立指标", async () => {
    const html = await render("ROOT", [])
    expect(html.match(/data-metric-node=/g)).toHaveLength(1)
    expect(html).toContain("暂无已维护的上下级关系。")
    expect(html).not.toContain("直接下级")
  })
})

describe("分类与计算来源分开展示", () => {
  it("下级自身有公式，按顺序展示分子分母，依赖不进入下钻计数", async () => {
    const html = await render("ROOT", [
      relation("ROOT", ["NUM", "RATE"]),
      relation("NUM", ["N1", "N2"]),
      relation("RATE", ["NUM", "ROOT"], { kind: "ratio", source: "来源清单第 12 行" }),
    ])
    expect(html).toContain("业务下钻")
    expect(html).toContain("同级指标不可直接加总")
    expect(html).toContain("2 个下级")
    expect(html).toContain("查看公式")
    expect(html).toContain("计算血缘")
    expect(html).toContain("来源清单第 12 行")
    expect(html).toContain("问数未启用")
    expect(html).not.toMatch(/草稿|未审核|已审核|业务待确认/)
    expect(html.match(/data-metric-node=/g)).toHaveLength(3)
    expect(html).toContain('data-formula-result="RATE"')
    expect(html.match(/data-formula-input="[^"]+"/g)).toEqual([
      'data-formula-input="NUM"',
      'data-formula-input="ROOT"',
    ])
    expect(html.indexOf("分子")).toBeLessThan(html.indexOf("分母"))
    expect(html).toContain("单位未维护")
  })

  it("保留原表依据，不能从人工确认或已投产字样推断问数已启用", async () => {
    const html = await render("RATE", [
      relation("RATE", ["A", "B"], { kind: "ratio", source: "原表已投产，人工确认标志为是" }),
    ])
    expect(html).toContain("来源依据 · 原表已投产，人工确认标志为是")
    expect(html).toContain("问数未启用")
    expect(html).not.toMatch(/问数已启用|业务已确认|业务待确认|草稿|审核/)
  })

  it("独立结果的组成按原顺序展示全部加项，多条公式不会合并", async () => {
    const html = await render("T", [
      relation("T", ["C", "A", "B"], {
        kind: "composition",
        status: "approved",
        source: "业务确认",
      }),
      relation("T", ["A", "D"], { kind: "composition", origin: "topic", editable: false }),
    ])
    expect(html).toContain("问数已启用")
    expect(html).not.toContain("业务已确认")
    expect(html).toContain("来源依据 · 业务确认")
    expect(html).toContain("下一条公式")
    expect(html).toContain("加项 3")
    expect(html.match(/data-formula-input="[^"]+"/g)).toEqual([
      'data-formula-input="C"',
      'data-formula-input="A"',
      'data-formula-input="B"',
    ])
    expect(html.match(/data-metric-node=/g)).toHaveLength(1)
  })

  it("只显示目录单位，单位不一致时提示核对，保留预置公式的只读身份", async () => {
    const rows = [
      relation("RATE", ["N", "D"], { kind: "ratio", origin: "topic", editable: false, source: "" }),
    ]
    const html = await render("RATE", rows, "", "", { RATE: "%", N: "万元", D: "万元" })
    expect(html).toContain("预置 · 只读")
    expect(html).not.toMatch(/草稿|已审核|未审核|问数未启用|业务待确认/)
    expect(html).toContain("来源依据 · 未填写")
    expect(html).toContain("计算结果 · %")
    expect(html.match(/万元/g)).toHaveLength(2)
    expect(html).not.toContain("请核对来源和单位")
    const mismatch = await render("RATE", rows, "", "", { RATE: "%", N: "元", D: "万元" })
    expect(mismatch).toContain("请核对来源和单位")
    expect(mismatch).toContain('data-formula-result="RATE"')
  })

  it("只有其他分页的下级有公式时给出定位入口，不把依赖画在当前页", async () => {
    const html = await render("ROOT", [
      relation("ROOT", ["A", "B", "C", "D", "E", "F"]),
      relation("F", ["X", "Y"], { kind: "composition" }),
    ])
    expect(html).toContain("本页暂无公式")
    expect(html).toContain("定位公式")
    expect(html).not.toContain("data-formula-result")
    expect(html).not.toContain("下一条公式")
    expect(html.match(/data-metric-node=/g)).toHaveLength(6)
  })

  it("不从名称、反向依赖、已停用关系和不完整依赖推测公式", async () => {
    const html = await render(
      "占比",
      [
        relation("T", ["占比", "B"], { kind: "ratio" }),
        relation("占比", ["A", "B"], { kind: "ratio", status: "retired" }),
        relation("占比", ["A"], { kind: "ratio" }),
        relation("占比", ["A", "OFF"], { kind: "composition" }),
        relation("占比", ["A", "LOST"], { kind: "ratio" }),
        relation("占比", ["A", "A"], { kind: "ratio" }),
      ],
      "LOST",
      "OFF",
    )
    expect(html).not.toContain("查看公式")
    expect(html).not.toContain("data-formula-result")
    expect(html).toContain("暂无可展示的计算公式")
    expect(html).not.toContain("直接下级")
  })
})
