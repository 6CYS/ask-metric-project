import {Type} from "@earendil-works/pi-ai";
import {analysisEvidenceAliases} from "./verifiedFindings.js";
import {buildCompositionPieChart, type BusinessPieChart} from "./overviewCharts.js";

export const reportSeriesChartSchema = Type.Object({
  type: Type.Union([Type.Literal("bar"), Type.Literal("line")]),
  evidence_refs: Type.Array(Type.String({minLength: 1}), {minItems: 2, maxItems: 24, uniqueItems: true,
    description: "图中每个点的真实数值原子引用。通用报告用e1.v1等，专项用personal.mom.difference等；不提交手写数值。柱图选择同日同单位同基期的可比数据，折线只选同机构同指标不同真实日期。"}),
}, {additionalProperties: false});

export const reportChartSchema = Type.Union([reportSeriesChartSchema, Type.Object({
  type: Type.Literal("grouped_bar"),
  evidence_refs: Type.Array(Type.String({minLength: 1}), {minItems: 4, maxItems: 24, uniqueItems: true,
    description: "分组柱图选择同日、同单位、同基期至少两个指标与两个机构的完整组合；每个机构须包含全部指标，不补零。只提交已有真实数值原子引用。"}),
}, {additionalProperties: false}), Type.Object({
  type: Type.Literal("pie"),
  evidence_refs: Type.Array(Type.String({minLength: 1}), {minItems: 3, maxItems: 21, uniqueItems: true,
    description: "结构饼图选择同机构、同日、同单位的总量及完整互斥分项余额/数量引用（例如总存款、个人存款、对公存款）。总量只作分母，不画为扇区；程序计算占比。不要选占比、增幅或同比环比差额，不提交手写数值。"}),
}, {additionalProperties: false})]);

export interface ReportChartSelection {type: "bar" | "line" | "pie" | "grouped_bar"; evidence_refs: string[]}
const chartNames = {bar: "柱状图", line: "折线图", pie: "饼图", grouped_bar: "分组柱状图"};
export interface BusinessSeriesChart {
  type: "bar" | "line";
  category_kind?: "organization" | "metric" | "time";
  title: string;
  dates: string[];
  unit: string;
  source_refs: string[];
  points: Array<{name: string; value: string; display: string}>;
}
export interface BusinessGroupedChart {
  type: "grouped_bar";
  title: string;
  dates: string[];
  unit: string;
  source_refs: string[];
  categories: string[];
  series: Array<{name: string; points: Array<{value: string; display: string}>}>;
}
export type BusinessReportChart = BusinessPieChart | BusinessSeriesChart | BusinessGroupedChart;

function hasChartValue(format: Row): format is Row & {value: string; display: string; unit: string} {
  return typeof format.value === "string" && numeric.test(format.value) && Number.isFinite(Number(format.value))
    && typeof format.display === "string" && !!format.display && typeof format.unit === "string" && !!format.unit;
}

/** 来源和可比性核验后才应用展示；来源顺序与分组矩阵保持一致。 */
export function presentReportCharts(charts: BusinessReportChart[], presentations: unknown): BusinessReportChart[] {
  const formats = record(presentations);
  return charts.map(chart => {
    const refs = chart.type === "pie" ? chart.source_refs.slice(1) : chart.source_refs;
    const values = refs.map(ref => record(formats[ref]));
    const points = chart.type === "grouped_bar" ? chart.series.flatMap(series => series.points) : chart.points;
    if (values.length !== points.length || !values.length || values.some(value =>
      !hasChartValue(value) || value.unit !== values[0]?.unit)) return chart;
    const formatted = <T extends {value: string; display: string}>(point: T, index: number): T => ({
      ...point, value: String(values[index]!.value), display: String(values[index]!.display),
    });
    if (chart.type === "grouped_bar") {
      let offset = 0;
      return {...chart, unit: String(values[0]!.unit), series: chart.series.map(series => {
        const updated = {...series, points: series.points.map((point, index) => formatted(point, offset + index))};
        offset += series.points.length;
        return updated;
      })};
    }
    return chart.type === "pie"
      ? {...chart, unit: String(values[0]!.unit), points: chart.points.map(formatted)}
      : {...chart, unit: String(values[0]!.unit), points: chart.points.map(formatted)};
  });
}
type Source = {ref: string; evidence: object};
type Row = Record<string, unknown>;
type Point = {ref: string; name: string; metric: string; org: string; orgName: string; date: string;
  unit: string; value: string; display: string; period: string; group: string;
  metricId: string; valueBasis: string; currentFact: boolean; raw: boolean};
const record = (value: unknown): Row => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(record) : [];
const text = (value: unknown) => typeof value === "string" ? value : "";
const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
const numeric = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/** 百分比只按回执明确的编码转换；十进制移位不引入浮点舍入。 */
function percentage(value: string, encoding: unknown): string | undefined {
  if (encoding === "percent") return value;
  if (encoding !== "ratio") return undefined;
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(value);
  if (!match) return undefined;
  const digits = match[2]! + (match[3] ?? ""), position = match[2]!.length + Number(match[4] ?? 0) + 2;
  if (Math.abs(position) > 220) return undefined;
  return (match[1] + (position <= 0 ? `0.${"0".repeat(-position)}${digits}`
    : position >= digits.length ? digits + "0".repeat(position - digits.length)
    : `${digits.slice(0, position)}.${digits.slice(position)}`)).replace(/^([+-]?)0+(?=\d)/u, "$1");
}

function point(source: Row, atom: Row): Point | undefined {
  const overview = source.kind === "business_overview";
  const ref = text(atom.ref), parts = overview ? ref.split(".") : [];
  const descriptor = rows(source.metric_descriptors).find(item => item.code === atom.metric_code) ?? {};
  const hint = record(descriptor.analysis_hint);
  const orgs = Array.isArray(source.org_codes) ? source.org_codes : [];
  const org = text(atom.org_code) || (overview && orgs.length === 1 ? text(orgs[0]) : "");
  const orgName = text(atom.org_name) || (overview && orgs.length === 1 ? text(source.org_name) : "");
  const baseLabel = overview ? text(rows(source.evidence_items).find(item => item.ref === `${parts[0]}.current`)?.label) : "";
  const comparisonLabel = ({mom: "较上月", yoy: "较同期", ytd: "较年初"} as Record<string, string>)[parts[1] ?? ""];
  const name = baseLabel && comparisonLabel ? `${baseLabel}${comparisonLabel}${parts[2] === "rate" ? "增幅" : "增减额"}`
    : text(atom.metric_name) || text(atom.label) || text(descriptor.name);
  const metric = text(atom.metric_code) || (overview ? parts[0] ?? "" : "");
  const unit = text(atom.unit), raw = text(atom.value), date = text(atom.date), display = text(atom.display);
  const period = overview ? parts.slice(1).join(".") : JSON.stringify([
    atom.comparison ?? hint.comparison ?? descriptor.value_basis ?? "current",
    atom.comparison_role ?? hint.comparison_role ?? atom.name ?? "value",
  ]);
  const value = unit === "%" ? percentage(raw, atom.value_encoding ?? descriptor.value_encoding) : raw;
  const rawValue = atom.value_policy === "source_raw_v1" || descriptor.value_policy === "source_raw_v1";
  const chartUnit = unit === "%" && (atom.comparison_role ?? hint.comparison_role) === "difference"
    ? "个百分点" : unit;
  if (!ref || !metric || !name || !org || !orgName || !datePattern.test(date) || (!unit && !rawValue) || !display
    || !value || value.length > 220 || !numeric.test(value) || !Number.isFinite(Number(value))) return undefined;
  return {ref, name, metric, org, orgName, date, unit: chartUnit, value, display, period,
    group: overview ? text(source.topic) : text(hint.topic), metricId: text(hint.metric_id),
    valueBasis: text(descriptor.value_basis), raw: rawValue,
    currentFact: atom.type === "fact" && !hint.comparison && !atom.comparison};
}

function candidates(sources: Source[]) {
  const byRef = new Map<string, Point | null | undefined>(), points: Array<Point | undefined> = [];
  const aliases = new Map<string, string>();
  for (const source of sources) {
    const evidence = record(source.evidence), atoms = rows(evidence.evidence_items);
    if (evidence.status !== "succeeded") return;
    const sourceAliases = evidence.kind === "analysis_evidence" ? analysisEvidenceAliases(source.ref,
      atoms.map(atom => ({ref: text(atom.ref), type: text(atom.type), judgment_kind: text(atom.judgment_kind)}))) : new Map<string, string>();
    for (const [alias, ref] of sourceAliases) aliases.set(alias, ref);
    for (const atom of atoms) {
      const numericAtom = evidence.kind === "analysis_evidence" ? ["fact", "calculation"].includes(text(atom.type))
        : evidence.kind === "business_overview" && /(?:\.current|\.(?:mom|yoy|ytd)\.(?:difference|rate))$/u.test(text(atom.ref));
      if (!numericAtom && atom.type !== "observation" && !text(atom.judgment_kind)) continue;
      // null只表示已存在的非数值依据；缺值或无效数值仍为undefined，不能静默略过。
      const value = numericAtom ? point(evidence, atom) : null, ref = text(atom.ref);
      const previous = byRef.get(ref);
      if (byRef.has(ref)) {
        const same = previous && value ? distinctPoints([previous, value])?.length === 1 : previous === value;
        if (!same) {byRef.set(ref, undefined); points.push(undefined);}
      } else {byRef.set(ref, value); if (value !== null) points.push(value);}
    }
  }
  // 所有来源读完后再绑定短引用，避免先前别名保留后来已发现冲突的值。
  for (const [alias, ref] of aliases) byRef.set(alias, byRef.get(ref));
  return {byRef, points};
}

const unique = <K extends keyof Point>(points: Point[], field: K) => new Set(points.map(item => item[field]));

/** 正文须涉及图中的指标与统计口径，但无需逐项复述图中各机构数值。 */
export function reportChartHasNarrativeEvidence(sources: Source[], selection: ReportChartSelection, narrativeRefs: readonly string[]): boolean {
  const available = candidates(sources);
  if (!available) return false;
  const selected = selection.evidence_refs.map(ref => available.byRef.get(ref));
  if (!selected.length || selected.some(item => !item)) return false;
  const narrative = narrativeRefs.map(ref => available.byRef.get(ref));
  const dates = new Set(selected.map(item => item?.date));
  // 结构图的组成由正式关系另行核对；正文涉及其中的总量或分项即可，不强迫复述每个扇区。
  if (selection.type === "pie") return selected.some(item => item && narrative.some(context => context
    && item.metric === context.metric && item.org === context.org && item.date === context.date
    && item.unit === context.unit && item.period === context.period));
  return selected.every(item => item && narrative.some(context => context
    && item.metric === context.metric && item.unit === context.unit && item.period === context.period
    && (selection.type === "line" ? item.org === context.org && dates.has(context.date) : item.date === context.date)));
}

/** 同值重复只比较十进制文本，不将金额转为浮点数；输出仍保留首次引用的原值。 */
function decimalKey(value: string): string {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(value);
  if (!match) return value;
  const fraction = match[3] ?? "", digits = (match[2]! + fraction).replace(/^0+/u, "");
  if (!digits) return "0";
  const significant = digits.replace(/0+$/u, "");
  const exponent = BigInt(match[4] ?? "0") - BigInt(fraction.length) + BigInt(digits.length - significant.length);
  return `${match[1] === "-" ? "-" : ""}${significant}e${exponent}`;
}

function distinctPoints(points: Point[]): Point[] | undefined {
  const result = new Map<string, Point>();
  for (const item of points) {
    const key = JSON.stringify([item.metric, item.org, item.date, item.period, item.unit]), previous = result.get(key);
    if (previous && decimalKey(previous.value) !== decimalKey(item.value)) return;
    if (!previous) result.set(key, item);
  }
  return [...result.values()];
}

function automaticPoints(available: NonNullable<ReturnType<typeof candidates>>, narrativeRefs?: readonly string[]): Point[] | undefined {
  if (narrativeRefs?.some(ref => !available.byRef.has(ref))) return;
  const refs = narrativeRefs ?? available.points.flatMap(item => item ? [item.ref] : []);
  return refs.map(ref => available.byRef.get(ref)).filter((item): item is Point => !!item);
}

type RankingComparison = {participants: Set<string>; ranks: Map<string, number>};

/** 排名回执的 fact_refs 指向上榜机构，comparison_fact_refs 是参与排名的全部事实。 */
function rankingComparisons(sources: Source[]): RankingComparison[] {
  return sources.flatMap(({evidence}) => {
    const source = record(evidence);
    if (source.inquiry_scope_role === "reference") return [];
    const observations = rows(source.observations).filter(item => item.type === "ranking");
    if (!observations.length) return [];
    const steps = rows(record(source.plan).steps);
    // 与筛选报告一致：排名仅给同一子问提供候选机构时，以筛选结果决定展示。
    const scopeOnlySteps = new Set(steps.filter(step => {
      const children = steps.filter(child => child.ranking_scope_step === step.id);
      return children.length && Array.isArray(step.answers) && step.answers.every(answer =>
        children.some(child => Array.isArray(child.answers) && child.answers.includes(answer)));
    }).map(step => step.id));
    const facts = new Map(rows(source.evidence_items).filter(atom => atom.type === "fact" && atom.fact_id)
      .map(atom => [atom.fact_id, atom]));
    const boards = new Map<string, RankingComparison>();
    for (const item of observations) {
      if (scopeOnlySteps.has(item.step_id)) continue;
      const ids = item.fact_refs, members = item.comparison_fact_refs;
      if (!Array.isArray(ids) || ids.length !== 1 || !Array.isArray(members) || !members.includes(ids[0])) continue;
      const fact = facts.get(ids[0]);
      if (!fact || fact.metric_code !== item.metric || fact.org_code !== item.org_code || fact.date !== item.date
        || typeof item.rank !== "number" || !Number.isInteger(item.rank) || item.rank < 1) continue;
      const key = JSON.stringify([item.step_id, item.metric, item.date, item.position]);
      let board = boards.get(key);
      if (!board) {
        board = {participants: new Set(members.map(id => text(facts.get(id)?.ref))), ranks: new Map()};
        boards.set(key, board);
      }
      board.ranks.set(text(fact.ref), item.rank);
    }
    return [...boards.values()];
  });
}

function organizationComparisons(points: Point[], boards: RankingComparison[]): Point[][] {
  const matching = boards.filter(board => points.some(point => board.participants.has(point.ref)));
  if (!matching.length) return [points];
  // 只重排正文已引用的榜内事实。补充说明和其他榜单均不能向本榜增添机构。
  const ranked = matching.map(({ranks}) => points.filter(point => ranks.has(point.ref))
    .sort((left, right) => ranks.get(left.ref)! - ranks.get(right.ref)!));
  const independent = points.filter(point => !matching.some(board => board.participants.has(point.ref)));
  return independent.length ? [...ranked, independent] : ranked;
}

function compositionGroups(values: Point[]): Point[][] {
  const groups = new Map<string, Point[]>();
  for (const item of values) {
    if (!item.currentFact || !item.group || !item.metricId) continue;
    const key = JSON.stringify([item.group, item.org, item.date, item.unit, item.period]);
    const group = groups.get(key) ?? [];
    group.push(item); groups.set(key, group);
  }
  return [...groups.values()].flatMap(group => {
    const distinct = distinctPoints(group);
    return distinct && unique(distinct, "metricId").size >= 3 ? [distinct] : [];
  });
}

/** 候选只包含正文已有的事实，不因引用总量而补入未被引用的分项。 */
export function reportChartCompositionSelections(sources: Source[], narrativeRefs?: readonly string[]):
  Array<{topic: string; selection: {type: "pie"; evidence_refs: string[]}}> {
  const available = candidates(sources);
  const values = available && automaticPoints(available, narrativeRefs);
  return values ? compositionGroups(values).map(group => ({topic: group[0]!.group,
    selection: {type: "pie", evidence_refs: group.map(item => item.ref)}})) : [];
}

function seriesChart(values: Point[], selection?: ReportChartSelection): BusinessSeriesChart | undefined {
  if (selection?.type === "pie" || selection?.type === "grouped_bar") return;
  if (values.length < 2 || values.length > 24
    || unique(values, "unit").size !== 1 || unique(values, "period").size !== 1) return;
  const first = values[0]!;
  const sameMetric = unique(values, "metric").size === 1, sameOrg = unique(values, "org").size === 1;
  if (values.some(item => item.raw) && (!sameMetric || values.some(item => !item.raw))) return;
  const dates = [...unique(values, "date")].sort();
  const line = sameMetric && sameOrg && dates.length === values.length;
  const orgComparison = sameMetric && dates.length === 1 && unique(values, "org").size === values.length;
  // 多指标柱图显式选点，并按机构、日期、单位与基期保持可比。
  const metricComparison = !!selection && sameOrg && dates.length === 1 && unique(values, "metric").size === values.length;
  const type = selection?.type ?? (line ? "line" : "bar");
  if (type === "line" ? !line : !(orgComparison || metricComparison)) return;
  const ordered = type === "line" ? [...values].sort((left, right) => left.date.localeCompare(right.date)) : values;
  const chartPoints = ordered.map(item => ({name: type === "line" ? item.date : orgComparison ? item.orgName : item.name,
    value: item.value, display: item.display}));
  if (new Set(chartPoints.map(item => item.name)).size !== chartPoints.length) return;
  return {type, category_kind: type === "line" ? "time" : orgComparison ? "organization" : "metric",
    title: sameMetric ? first.name : "指标比较", dates, unit: first.unit,
    source_refs: ordered.map(item => item.ref), points: chartPoints};
}

/** 分组必须覆盖指标与机构的完整矩形，缺失单元格不能靠零值或错位展示补齐。 */
function groupedChart(values: Point[]): BusinessGroupedChart | undefined {
  const first = values[0];
  if (!first || values.length < 4 || values.length > 24
    || values.some(item => item.raw)
    || (["date", "unit", "period"] as const).some(field => unique(values, field).size !== 1)) return;
  const metrics = new Map<string, string>(), organizations = new Map<string, string>();
  const cells = new Map<string, Point>();
  for (const item of values) {
    if (metrics.has(item.metric) && metrics.get(item.metric) !== item.name
      || organizations.has(item.org) && organizations.get(item.org) !== item.orgName) return;
    metrics.set(item.metric, item.name);
    organizations.set(item.org, item.orgName);
    const key = JSON.stringify([item.org, item.metric]), previous = cells.get(key);
    if (previous && decimalKey(previous.value) !== decimalKey(item.value)) return;
    if (!previous) cells.set(key, item);
  }
  if (metrics.size < 2 || organizations.size < 2 || cells.size !== metrics.size * organizations.size
    || new Set(metrics.values()).size !== metrics.size
    || new Set(organizations.values()).size !== organizations.size) return;
  const sourceRefs: string[] = [], series: BusinessGroupedChart["series"] = [];
  for (const [org, name] of organizations) {
    const points: BusinessGroupedChart["series"][number]["points"] = [];
    for (const metric of metrics.keys()) {
      const cell = cells.get(JSON.stringify([org, metric]));
      if (!cell) return;
      sourceRefs.push(cell.ref);
      points.push({value: cell.value, display: cell.display});
    }
    series.push({name, points});
  }
  return {type: "grouped_bar", title: "机构指标对比", dates: [first.date], unit: first.unit,
    source_refs: sourceRefs, categories: [...metrics.values()], series};
}

/** 按报告章节组合可比指标；单机构比较指标，多机构继续核对完整矩形。 */
export function reportChartSectionCharts(sources: Source[],
  sections: readonly {title: string; metric_codes: readonly string[]}[], orgCodes: readonly string[],
  narrativeRefs?: readonly string[], presentations?: unknown): Array<BusinessSeriesChart | BusinessGroupedChart> {
  const available = candidates(sources);
  const values = available && automaticPoints(available, narrativeRefs);
  if (!values) return [];
  const primaryRefs = new Set(sources.filter(source => record(source.evidence).inquiry_scope_role !== "reference")
    .flatMap(source => rows(record(source.evidence).evidence_items).map(atom => text(atom.ref))));
  // 以已选报告范围判定，不能把多机构缺数当成单机构报告。
  const singleOrganization = new Set(orgCodes).size === 1;
  const formats = record(presentations), converted = new Set<string>();
  const scoped = values.filter(item => orgCodes.includes(item.org) && primaryRefs.has(item.ref)).map(item => {
    if (!singleOrganization || !item.raw) return item;
    const format = record(formats[item.ref]);
    // 金额类别由服务端依据正式指标确认。绘图使用未舍入的换算值，标签使用报告展示文本。
    if (format.verified_amount !== true || format.kind !== "money" || !hasChartValue(format)) return item;
    converted.add(item.ref);
    return {...item, raw: false, unit: format.unit, value: format.value, display: format.display};
  });
  return sections.flatMap(section => {
    const groups = new Map<string, Point[]>();
    for (const code of section.metric_codes) {
      for (const item of scoped.filter(item => item.metric === code)) {
        const key = JSON.stringify([item.date, item.unit, item.period]);
        const group = groups.get(key) ?? [];
        group.push(item); groups.set(key, group);
      }
    }
    const amountCharts: Array<{chart: BusinessSeriesChart | BusinessGroupedChart; change: boolean}> = [];
    const charts = [...groups.values()].flatMap(group => {
      const distinct = distinctPoints(group);
      const chart = distinct && (singleOrganization
        ? seriesChart(distinct, {type: "bar", evidence_refs: distinct.map(item => item.ref)})
        : groupedChart(distinct));
      const basis = distinct && unique(distinct, "valueBasis").size === 1 ? distinct[0]?.valueBasis : "";
      if (!chart) return [];
      const comparison = basis === "较同期" ? "同比变化" : basis === "较上月" ? "环比变化" : "";
      const titled = {...chart, title: `${section.title}${comparison ? ` · ${comparison}` : ""}`};
      if (!chart.source_refs.some(ref => converted.has(ref))) return [titled];
      amountCharts.push({chart: titled, change: !!comparison});
      return [];
    });
    // 明细表已列出各期金额；新增的单机构金额比较每节保留一张，优先变化、其次较新时点。
    const preferred = amountCharts.sort((a, b) => Number(b.change) - Number(a.change)
      || b.chart.dates[0]!.localeCompare(a.chart.dates[0]!))[0];
    return preferred ? [...charts, preferred.chart] : charts;
  });
}

/** 主题来自正式指标描述，不按用户问句或指标名猜测组成关系。 */
export function reportChartTopic(sources: Source[], selection: ReportChartSelection): string | undefined {
  const available = candidates(sources);
  const values = selection.evidence_refs.map(ref => available?.byRef.get(ref));
  if (!values.length || values.some(item => !item)) return;
  const groups = new Set(values.map(item => item?.group));
  return groups.size === 1 ? values[0]?.group || undefined : undefined;
}

function compositionChart(values: Point[], topic?: Row): {charts: BusinessPieChart[]; notice?: string} {
  const unavailable = {charts: [], notice: "饼图需要同机构、同日、同单位的总量和完整分项，且分项属于已确认的组成关系。请补齐对应余额或数量；占比和增减幅不能直接混作组成。"};
  const first = values[0];
  if (!first || !topic || values.length < 3 || values.length > 21
    || (["org", "date", "unit", "period", "group"] as const).some(field => unique(values, field).size !== 1)
    || !first.group || first.unit === "%" || values.some(item => !item.currentFact || !item.metricId)
    || unique(values, "metricId").size !== values.length) return unavailable;
  const definitions = rows(topic.metrics);
  for (const relation of rows(topic.relationships)) {
    const children = relation.children;
    if (relation.pie_chart !== true || typeof relation.parent !== "string" || !Array.isArray(children)
      || children.length + 1 !== values.length || !children.every((child): child is string => typeof child === "string" && child !== relation.parent)
      || new Set(children).size !== children.length) continue;
    const ids = [relation.parent, ...children];
    const ordered = ids.map(id => values.find(item => item.metricId === id));
    if (ordered.some(item => !item || !definitions.some(definition => definition.id === item.metricId
      && text(definition.value_basis) === item.valueBasis && !!item.valueBasis
      && (!definition.code || definition.code === item.metric)))) continue;
    const total = ordered[0];
    if (!total) continue;
    const parts = ordered.slice(1).flatMap(item => item ? [{ref: item.ref,
      name: text(definitions.find(definition => definition.id === item.metricId)?.label) || item.name,
      value: item.value, display: item.display}] : []);
    return buildCompositionPieChart({title: `${text(definitions.find(item => item.id === relation.parent)?.label) || total.name}结构`,
      date: first.date, unit: first.unit, total: {ref: total.ref, value: total.value}, parts,
      sourceRaw: ordered.every(item => item?.raw),
      tolerance: first.raw ? "0" : text(relation.pie_tolerance) || "0",
      toleranceUnit: first.raw ? "" : text(relation.pie_tolerance_unit) || first.unit});
  }
  return unavailable;
}

function automaticCompositionCharts(values: Point[], topic: Row): BusinessPieChart[] {
  const charts: BusinessPieChart[] = [];
  for (const group of compositionGroups(values)) {
    for (const relation of rows(topic.relationships)) {
      if (relation.pie_chart !== true) continue;
      const ids = new Set([relation.parent, ...(Array.isArray(relation.children) ? relation.children : [])]);
      const related = group.filter(item => ids.has(item.metricId));
      charts.push(...compositionChart(related, {...topic, relationships: [relation]}).charts
        .map(chart => ({...chart, title: `${group[0]!.orgName} · ${chart.title}`})));
    }
  }
  return charts;
}

/** 调用方先核验回执归属、权限与事实；此处只从这些回执选点，不接收模型数值。 */
export function buildReportChart(sources: Source[], selection?: ReportChartSelection, narrativeRefs?: readonly string[], topic?: Row):
  {charts: BusinessReportChart[]; notice?: string} {
  const fail = () => ({charts: [], ...(selection ? {
    notice: `所选数据的机构、日期、单位或比较口径不一致，暂未绘制${chartNames[selection.type]}。`,
  } : {})});
  const available = candidates(sources);
  if (!available) return fail();
  const {byRef} = available;
  const selected = selection ? selection.evidence_refs.map(ref => byRef.get(ref))
    : automaticPoints(available, narrativeRefs);
  if (!selected || selection && (new Set(selection.evidence_refs).size !== selection.evidence_refs.length
    || selected.some(item => !item))) return fail();
  if (selection?.type === "grouped_bar") {
    const chart = groupedChart(selected as Point[]);
    return chart ? {charts: [chart]} : fail();
  }
  const values = selection ? distinctPoints(selected as Point[]) : selected as Point[];
  if (!values) return fail();
  if (selection?.type === "pie") return compositionChart(values, topic);
  if (!selection) {
    const rankings = rankingComparisons(sources);
    const groups = new Map<string, Point[]>();
    for (const item of values) {
      const key = JSON.stringify([item.metric, item.unit, item.period]), group = groups.get(key) ?? [];
      group.push(item); groups.set(key, group);
    }
    const charts: BusinessReportChart[] = [];
    for (const items of groups.values()) {
      const group = distinctPoints(items);
      if (!group) continue;
      const dates = new Map<string, Point[]>(), organizations = new Map<string, Point[]>();
      // 两次查询可以返回同一机构的同值事实；先区分榜单来源，再在各图内去重。
      for (const item of items) {
        const dateValues = dates.get(item.date) ?? [];
        dateValues.push(item); dates.set(item.date, dateValues);
      }
      for (const item of group) {
        const orgValues = organizations.get(item.org) ?? [];
        orgValues.push(item); organizations.set(item.org, orgValues);
      }
      // 同日机构比较和单机构时序分别成图，不能把不同日期的机构值拼在一根分类轴上。
      for (const points of [...dates.values()].flatMap(day => organizationComparisons(day, rankings))) {
        const chart = seriesChart(distinctPoints(points) ?? []);
        if (chart?.type === "bar") {
          if (narrativeRefs !== undefined) chart.title += "（文中机构）";
          charts.push(chart);
        }
      }
      for (const points of organizations.values()) {
        const chart = seriesChart(points);
        if (chart?.type === "line") {
          if (organizations.size > 1 && points[0]) chart.title = `${points[0].orgName} · ${chart.title}`;
          charts.push(chart);
        }
      }
    }
    if (topic) charts.push(...automaticCompositionCharts(values, topic));
    return {charts};
  }
  const chart = seriesChart(values, selection);
  if (chart) return {charts: [chart]};
  if (selection?.type === "bar" && values.length <= 24 && unique(values, "metric").size > 1
    && unique(values, "org").size > 1 && unique(values, "date").size === 1
    && unique(values, "unit").size === 1 && unique(values, "period").size === 1) {
    const groups = [...unique(values, "metric")].map(metric => seriesChart(values.filter(item => item.metric === metric), selection));
    // 每组独立成图；任何组不可比时整体拒绝，不能静默丢掉用户选中的指标。
    if (groups.every(group => group !== undefined)) {
      return {charts: groups};
    }
  }
  return fail();
}
