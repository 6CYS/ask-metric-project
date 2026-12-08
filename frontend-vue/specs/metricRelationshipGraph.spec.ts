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
function render(selected: string, relations: MetricRelation[], missing = "", disabled = "") {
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
