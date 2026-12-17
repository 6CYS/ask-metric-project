import { queryExecutionProgress } from "../../queryResultStatus.js";
import { analysisEvidenceAliases } from "../../analysis/verifiedFindings.js";
import { inquiryEvidenceView } from "../view.js";
import { changeDirection, compareDecimal } from "./decimal.js";
import type { KnowledgePlan } from "./knowledge.js";

const maxFocusOrgs = 20;
const rankSize = 5;

type Row = Record<string, unknown>;
export const record = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
export const records = (value: unknown): Row[] => (Array.isArray(value) ? value.map(record) : []);
export const string = (value: unknown): string => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

// 仅使用正式取数结果标注的期间与引用用途；原值和跨期数据不能证明反向变动。
function changePeriod(table: Row): string | undefined {
  if (table.reference_usage !== "change_or_value" && table.reference_usage !== "direction_only") return;
  const periods: Record<string, string> = {yoy: "同比", "较同期": "同比", mom: "环比", "较上月": "环比", ytd: "较年初", "较年初": "较年初"};
  return periods[string(table.basis)];
}

/** 先计算全范围事实，再筛选展示行。完整证据及别名从不截断或重新编号。 */
export function topicEvidenceView(
  source: Row,
  evidenceRef: string,
  topic: KnowledgePlan,
  execution?: Row,
): Row {
  const view = record(inquiryEvidenceView(source, evidenceRef)),
    tables = records(view.tables);
  const atoms = records(source.evidence_items);
  const aliases = analysisEvidenceAliases(
    evidenceRef,
    atoms.map((atom) => ({
      ref: string(atom.ref),
      type: string(atom.type),
      judgment_kind: string(atom.judgment_kind),
      topic_alias: string(atom.topic_alias),
    })),
  );
  const atomsByRef = new Map(atoms.map((atom) => [string(atom.ref), atom]));
  const values = new Map(
    [...aliases].map(([alias, ref]) => [alias, string(atomsByRef.get(ref)?.value)]),
  );
  const numericRows = (table: Row): string[][] =>
    Array.isArray(table.rows)
      ? table.rows.filter(
          (row): row is string[] =>
            Array.isArray(row) &&
            row.length >= 3 &&
            row.every((value) => typeof value === "string") &&
            values.has(row[0]!),
        )
      : [];
  const metricCodes = new Set(topic.metric_codes);
  const queriedOrgs = [...new Set(strings(source.org_codes))],
    focus = new Set<string>();
  const large = queriedOrgs.length > maxFocusOrgs;
  const progress = queryExecutionProgress(source, topic.metric_codes);
  const complete = !progress.incomplete && source.has_fact_conflicts !== true &&
    execution?.completed !== false && !strings(execution?.unbound_metric_codes).length;
  const rankings: Row[] = [],
    distribution: Row[] = [];
  const rankCodes = new Set(topic.rank_metric_codes);
  const firstRanks: Row[] = [];
  for (const table of tables) {
    const rows = numericRows(table),
      code = string(table.metric_code);
    if (!metricCodes.has(code)) continue;
    distribution.push({
      metric_code: code,
      date: table.date,
      valid_orgs: new Set(rows.map((row) => row[1])).size,
      negative_orgs: rows.filter((row) => compareDecimal(values.get(row[0]!)!, "0") < 0).length,
      coverage: "仅本表同日有效值；不是评价阈值或总体经营评分",
    });
    // 截断、同机构重复或缺项时只交付实际样本，无法签发全体位次。
    const covered = new Set(rows.map(row => row[1]));
    if (!large || table.reference_usage === "direction_only" || !complete || rows.length !== covered.size ||
        !rows.every(row => queriedOrgs.includes(string(row[1])))) continue;
    // 名次类指标与金额的排名方向可相反。只选择后端实际签发且能追溯至整组原值的后序名次。
    const cohort = new Set(rows.map(row => aliases.get(string(row[0]))));
    const entries = records(view.findings).flatMap(finding => {
      if (finding.judgment_kind !== "ranking" || finding.position !== "bottom" ||
          finding.metric_code !== code || finding.date !== table.date ||
          typeof finding.rank !== "number" || !Number.isSafeInteger(finding.rank) ||
          finding.rank < 1 || finding.rank > covered.size) return [];
      const row = rows.find(item => item[1] === finding.org_code);
      const inputs = strings(atomsByRef.get(aliases.get(string(finding.ref)) ?? "")?.input_refs);
      if (!row || !strings(finding.input_refs).includes(string(row[0])) ||
          new Set(inputs).size !== cohort.size || !inputs.every(ref => cohort.has(ref))) return [];
      return [{org_code: string(row[1]), value_ref: row[0], rank_ref: finding.ref, rank: finding.rank}];
    }).sort((a, b) => a.rank - b.rank || a.org_code.localeCompare(b.org_code));
    if (!entries.length || new Set(entries.map(entry => entry.org_code)).size !== entries.length ||
        new Set(entries.map(entry => entry.rank)).size !== entries.length) continue;
    // 完整查询也可能存在正常缺数。有效样本榜须带样本范围，不可当作全体名次。
    const first = entries[0];
    if (first?.rank === 1) firstRanks.push({metric_code: code, date: table.date, position: "bottom",
      org_code: first.org_code, ref: first.rank_ref, valid_orgs: covered.size, queried_orgs: queriedOrgs.length});
    if (!rankCodes.has(code) || covered.size !== queriedOrgs.length) continue;
    entries.splice(rankSize);
    for (const entry of entries) focus.add(entry.org_code);
    rankings.push({
      metric_code: code,
      metric_name: table.metric_name,
      date: table.date,
      position: "bottom",
      valid_orgs: covered.size,
      scope: "仅显示同日全体有效值中已签发的后序排名，名次以 rank_ref 为准。",
      entries,
    });
  }
  if (!large) queriedOrgs.forEach((code) => focus.add(code));
  // 无可用排名值时也保留少量可用事实；缺数不能被伪装成空机构范围。
  if (large && !focus.size)
    for (const table of tables)
      numericRows(table)
        .slice(0, rankSize)
        .forEach((row) => { if (focus.size < rankSize) focus.add(row[1]!); });
  // 同一机构只计一次。同日的重复事实方向矛盾时，不计入可确认范围。
  const directionsByOrg = (table: Row) => {
    const result = new Map<string, number | null>();
    for (const row of numericRows(table)) {
      const org = row[1]!;
      const sign = compareDecimal(values.get(row[0]!)!, "0");
      result.set(org, !result.has(org) || result.get(org) === sign ? sign : null);
    }
    return result;
  };
  const globalPatterns: Row[] = [];
  for (const [leftCode, rightCode] of topic.compare_pairs) {
    for (const left of tables.filter(table => table.metric_code === leftCode)) {
      const period = changePeriod(left);
      if (!period || !left.date) continue;
      const right = tables.find(table => table.metric_code === rightCode && table.date === left.date && changePeriod(table) === period);
      if (!right) continue;
      const leftSigns = directionsByOrg(left), rightSigns = directionsByOrg(right);
      const covered = queriedOrgs.filter(org => leftSigns.get(org) != null && rightSigns.get(org) != null);
      if (!covered.length) continue;
      const matching = covered.filter(org => leftSigns.get(org) === -1 && rightSigns.get(org) === 1);
      globalPatterns.push({
        condition: `同日${string(left.metric_name)}为负且${string(right.metric_name)}为正`,
        date: left.date, period, left_metric_code: leftCode, right_metric_code: rightCode,
        covered_orgs: covered.length, matching_orgs: matching.length,
        complete_scope: covered.length === queriedOrgs.length,
        boundary: "仅统计两项均有同日变动值的机构；并行变化不能证明因果。精确数值引用正式事实。",
      });
    }
  }
  const projectedTables = tables
    .map((table): Row & { rows: string[][] } => {
      const change = table.reference_usage === "direction_only" || table.reference_usage === "change_or_value";
      return {
        ...table,
        columns: change ? [...strings(table.columns), "change_direction"] : table.columns,
        rows: numericRows(table)
          .filter((row) => focus.has(row[1]!))
          .map((row) =>
            change
              ? [
                  ...row,
                  { decrease: "减少", increase: "增加", unchanged: "不变" }[
                    changeDirection(values.get(row[0]!)!)
                  ],
                ]
              : row,
          ),
      };
    })
    .filter((table) => table.rows.length && metricCodes.has(string(table.metric_code)));
  const rankingRefs = new Set(
    rankings.flatMap((group) => records(group.entries).map((entry) => string(entry.rank_ref))),
  );
  const findings = records(view.findings).filter((f) => !large || rankingRefs.has(string(f.ref)));
  const compact = Object.fromEntries(
    Object.entries(view).filter(([key]) => !["plan", "followup_metrics"].includes(key)),
  );
  // 仅保留本页确实展示了父项的导航。可读的短引用不代表分项已有数值。
  const visible = new Set(projectedTables.map((table) => string(table.metric_code)));
  const followups = records(view.followup_metrics).filter((item) =>
    visible.has(string(item.navigation_parent_code ?? item.comparison_parent_code ?? item.base_metric_code)),
  ).map(({code, name, binding_ref, navigation_parent_code, usage, comparison_parent_code,
    base_metric_code, comparison_period, growth_period}) =>
    ({code, name, binding_ref, navigation_parent_code, usage, comparison_parent_code,
      base_metric_code, comparison_period, growth_period}));
  const profiles = [...focus].map((code) => {
    const periods = new Map<string, Row>();
    for (const table of projectedTables) {
      const date = string(table.date),
        facts = periods.get(date) ?? {};
      for (const row of table.rows.filter((row) => row[1] === code)) {
        const direction = row[3];
        const basis = string(table.basis);
        const period = ({mom: "较上月", yoy: "较同期", ytd: "较年初"} as Record<string, string>)[basis]
          ?? basis;
        facts[string(table.metric_code)] = {
          ref: row[0],
          value: row[2],
          ...(direction
            ? {
                direction,
                expression: table.reference_usage === "direction_only" ? `${period}{{${row[0]}|direction}}`
                  : `${period}{{${row[0]}|change}}`,
              }
            : {}),
        };
      }
      if (Object.keys(facts).length) periods.set(date, facts);
    }
    return {
      org_code: code,
      org_name: record(view.organizations)[code],
      periods: [...periods].map(([date, facts]) => ({ date, facts })),
    };
  });
  // 已绑定、同日、同单位的大小关系交给程序；不推导费用率、贡献或因果。
  const comparisons: Row[] = [];
  const compare = (
    left: string[],
    right: string[],
    leftTable: Row,
    rightTable: Row,
  ) => {
    const leftKey = string(leftTable.metric_code), rightKey = string(rightTable.metric_code);
    const order = compareDecimal(values.get(left[0]!)!, values.get(right[0]!)!);
    const relation = order < 0 ? "小于" : order > 0 ? "大于" : "等于";
    const absolute =
      leftTable.reference_usage === "change_or_value" && leftTable.comparison_role !== "rate"
        ? compareDecimal(
            values.get(left[0]!)!.replace(/^[+-]/u, ""),
            values.get(right[0]!)!.replace(/^[+-]/u, ""),
          )
        : undefined;
    comparisons.push({
      date: leftTable.date,
      left: { org_code: left[1], metric_key: leftKey, ref: left[0] },
      right: { org_code: right[1], metric_key: rightKey, ref: right[0] },
      relation,
      ...(absolute !== undefined
        ? { absolute_change_relation: absolute < 0 ? "小于" : absolute > 0 ? "大于" : "等于" }
        : {}),
      expression: `${left[1]}的${string(leftTable.metric_name)}{{${left[0]}}}${relation}${right[1]}的${string(rightTable.metric_name)}{{${right[0]}}}`,
      boundary: "仅同日同单位数值关系；绝对变化额不是变化比例，不证明效率或贡献。",
    });
  };
  if (queriedOrgs.length === 2)
    for (const table of projectedTables) {
      const rows = table.rows;
      if (rows.length === 2 && rows[0]![1] !== rows[1]![1])
        compare(rows[0]!, rows[1]!, table, table);
    }
  for (const [leftCode, rightCode] of topic.compare_pairs) {
    for (const table of projectedTables.filter((table) => table.metric_code === leftCode)) {
      const right = projectedTables.find(
        (other) =>
          other.metric_code === rightCode &&
          other.date === table.date &&
          !!table.unit && other.unit === table.unit &&
          other.comparison_role === table.comparison_role &&
          other.reference_usage !== "direction_only" && table.reference_usage !== "direction_only" &&
          other.value_policy === table.value_policy &&
          other.source_value_encoding === table.source_value_encoding &&
          other.value_encoding === table.value_encoding &&
          other.basis === table.basis,
      );
      if (!right) continue;
      for (const row of table.rows) {
        const other = right.rows.find((other) => other[1] === row[1]);
        if (other) compare(row, other, table, right);
      }
    }
  }
  const body = {
    ...compact,
    ...(followups.length ? {followup_metrics: followups} : {}),
    // 固定机构、日期后再列同名事实，避免模型跨表错配机构或把别的费用当成管理费。
    tables: [],
    metric_dictionary: Object.fromEntries(
      projectedTables.map((table) => [
        string(table.metric_code),
        {
          code: table.metric_code,
          name: table.metric_name,
          unit: table.unit,
          basis: table.basis,
          reference_usage: table.reference_usage,
          value_encoding: table.value_encoding,
          value_policy: table.value_policy,
          source_value_encoding: table.source_value_encoding,
          ...(table.interpretation ? {interpretation: table.interpretation} : {}),
          ...(table.source_unit_notice ? {source_unit_notice: table.source_unit_notice} : {}),
        },
      ]),
    ),
    profiles,
    comparisons: comparisons.slice(0, 48),
    comparison_coverage: {
      available: comparisons.length,
      displayed: Math.min(48, comparisons.length),
    },
    findings: large ? findings.map((finding) =>
      Object.fromEntries(Object.entries(finding).filter(([key]) => key !== "display")),
    ) : findings,
    organizations: Object.fromEntries(
      Object.entries(record(view.organizations)).filter(([code]) => focus.has(code)),
    ),
    topic: {
      id: topic.id,
      version: topic.version,
    },
    projection: {
      queried_orgs: queriedOrgs.length,
      displayed_orgs: focus.size,
      omitted_orgs: queriedOrgs.length - focus.size,
      full_source_available: complete,
      notice: !complete ? "本次仅有部分可核实结果，不能据此推断全体名次或总体分布。" :
        "仅按已签发的同日名次展示重点机构；未展示不表示无异常。仅省略明细可用analysis_read的focus指定机构编码和指标编码分页回读；已展示profiles直接引用，无focus读取不会得到新表体。",
    },
    rankings,
    first_ranks: firstRanks,
    distribution,
    global_patterns: globalPatterns,
    interpretation:
      "change_direction是程序用原始十进制值确认的方向，解释须沿用该方向。direction_only 只用 |direction 表示升降，change_or_value 可用 |change 表示方向和幅度。同比/环比金额不是增幅或下降比例，各项排名依据对应指标的同日数值。" +
      "回答需要增幅时，优先读取所问期间的正式增幅指标。需要计算时，使用同一机构、同一指标、同口径的本期与对应基期实际值，基期须为正。当前值和变化额不能作为两期实际值；增幅缺少依据时说明缺口。" +
      "不同日期不得合并归因，规模小不等于经营差；收入、费用或减值的并列变化只能作为解释线索，不能称已证明的唯一或主要原因。",
  };
  if (!execution) return body;
  const full = {...body, topic_execution: execution,
    execution_notice: "主题已按匹配的正式目录执行，完成标记不证明解释成立。required_metric_codes为必答项，unbound_metric_codes未绑定目录，pending_metric_codes已绑定但尚未完成。日期与机构以原事实为准；缺数、未知比例编码和未覆盖分析原因须披露。默认工具仅处理未完成部分或额外未覆盖目标，保留已有事实，勿整体重做。",
  };
  if (Buffer.byteLength(JSON.stringify(full)) <= 64_000) return full;

  // 排名来自整组正式回执；省略机构明细时，仍须让模型看到各指标的比较范围和结果。
  const bounded = {
    kind: source.kind, status: source.status, tables: [], run_ref: source.run_ref, evidence_ref: evidenceRef,
    topic_execution: execution, organizations: body.organizations, metric_dictionary: body.metric_dictionary,
    notice: "主题回执的模型展示超过预算；用analysis_read的focus按机构编码和至多4个指标编码分页读取该run_ref，不得重新查询。",
  };
  if (!large) return bounded;
  return {...bounded, projection: body.projection, distribution, first_ranks: firstRanks,
    global_patterns: globalPatterns,
    notice: !complete ? "主题查询仅部分完成，模型展示超过预算。可回读已核实的明细，不能推断全体名次。" : "主题查询已完成，模型展示超过预算。跨机构结论使用同日指标的正式排名和有效家数；仅已统计的组合条件可判断家数。展示的机构是部分明细。按排名中的机构编码，用analysis_read的focus回读所需指标。各项变化是解释线索，具体归因须有分项依据。",
  };
}
