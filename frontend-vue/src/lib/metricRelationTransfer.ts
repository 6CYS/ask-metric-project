import { relationPayload, relationForm } from "./metricRelationships"
import type { MetricItem } from "@/types/api"
import type { MetricRelation, MetricRelationFields } from "@/types/metricRelationships"

const format = "ask-metric.metric-relationships.v1"
const keys = ["id", "parent", "kind", "children", "status", "source"]

export function exportRelations(items: MetricRelation[], revision: string) {
  return {
    format,
    revision,
    items: items
      .filter((r) => r.editable && r.origin === "managed")
      .map(({ id, parent, kind, children, status, source }) => ({
        id,
        parent,
        kind,
        children,
        status,
        source,
      })),
  }
}

export interface PreviewRow {
  action: "无变化" | "编辑" | "新增" | "无法载入"
  current?: MetricRelation
  fields?: MetricRelationFields
  error?: string
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function previewRelations(
  text: string,
  items: MetricRelation[],
  metrics: Pick<MetricItem, "metric_code" | "enabled">[],
  revision: string,
): PreviewRow[] {
  let doc: unknown
  try {
    doc = JSON.parse(text)
  } catch {
    throw new Error("文件不是有效的 JSON。")
  }
  if (
    !record(doc) ||
    doc.format !== format ||
    !Array.isArray(doc.items) ||
    Object.keys(doc).some((key) => !["format", "revision", "items"].includes(key))
  )
    throw new Error("文件格式不符，请使用指标关系导出文件。")
  if (!revision || doc.revision !== revision)
    throw new Error("关系版本已变化，请重新导出后核对修改。")
  const enabled = new Set(metrics.filter((m) => m.enabled).map((m) => m.metric_code))
  const managed = new Map(
    items.filter((r) => r.editable && r.origin === "managed").map((r) => [r.id, r]),
  )
  const counts = new Map<string, number>()
  for (const row of doc.items) {
    if (record(row) && typeof row.id === "string") counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
  }
  return doc.items.map((row: unknown): PreviewRow => {
    try {
      if (!record(row) || Object.keys(row).some((key) => !keys.includes(key)))
        throw new Error("关系字段不正确。")
      const { id, kind, parent, children, source, status } = row
      const current = typeof id === "string" ? managed.get(id) : undefined
      if (id !== undefined && !current) throw new Error("找不到可维护的关系，新增请移除 id。")
      if (current && counts.get(current.id) !== 1) throw new Error("关系标识重复。")
      if (status !== (current?.status ?? "draft"))
        throw new Error("新增状态须为 draft。已有关系请保留原状态。")
      if (kind !== "ratio" && kind !== "classification" && kind !== "composition")
        throw new Error("关系类型无效。")
      if (
        typeof parent !== "string" ||
        typeof source !== "string" ||
        !Array.isArray(children) ||
        !children.every((code) => typeof code === "string")
      )
        throw new Error("请核对指标编号、关联指标和关系说明。")
      if (kind === "ratio" && children.length !== 2)
        throw new Error("占比关系必须依次提供分子和分母。")
      if (children.length > 15) throw new Error("关联指标不能超过 15 个。")
      const fields = relationPayload(
        relationForm({
          kind,
          parent: parent.trim(),
          children: children.map((code) => code.trim()),
          source,
          status: current?.status ?? "draft",
        }),
        revision,
        current?.status,
      )
      if (current && fields.parent !== current.parent) throw new Error("已有关系的主指标不可更换。")
      if ([fields.parent, ...fields.children].some((code) => !enabled.has(code)))
        throw new Error("包含不存在或已停用的指标。")
      const unchanged =
        current &&
        current.parent === fields.parent &&
        current.kind === fields.kind &&
        current.source === fields.source &&
        JSON.stringify(current.children) === JSON.stringify(fields.children)
      return { action: unchanged ? "无变化" : current ? "编辑" : "新增", fields, current }
    } catch (cause) {
      return {
        action: "无法载入",
        error: cause instanceof Error ? cause.message : "请检查关系内容。",
      }
    }
  })
}
