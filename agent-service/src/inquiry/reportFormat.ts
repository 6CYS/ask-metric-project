import { Type, type Static } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Check } from "typebox/value";
import { analysisEvidenceAliases, findingDependencies, type FindingAtom } from "../analysis/verifiedFindings.js";
import { NarrativeReferenceError, parseNarrativeReference } from "../analysis/narrative.js";
import { changeDirection } from "./topics/decimal.js";
import { currentTurnMessages } from "../tools/turnContract.js";

export const reportLayoutSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 200 }),
    sections: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1, maxLength: 64 }),
          title: Type.String({ minLength: 1, maxLength: 100 }),
          metric_codes: Type.Array(Type.String({ minLength: 1, maxLength: 150 }), {
            maxItems: 100,
            uniqueItems: true,
          }),
          table: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 12 },
    ),
  },
  { additionalProperties: false },
);

export type ReportLayout = Static<typeof reportLayoutSchema>;
export interface SelectedReportPlan {
  id: string;
  version: string;
  text: string;
  report_layout: ReportLayout;
  org_codes: string[];
}

export const structuredReportSchema = Type.Object(
  {
    plan_id: Type.String({ minLength: 1, maxLength: 128 }),
    overview: Type.String({ maxLength: 2000 }),
    sections: Type.Array(
      Type.Object(
        {
          section_id: Type.String({ minLength: 1, maxLength: 64 }),
          text: Type.String({ maxLength: 1500 }),
          recommendations: Type.Optional(
            Type.String({
              maxLength: 1500,
              description:
                "后续可采取的核查步骤。已发生的变化、原因和判断应由text中的事实引用给出。",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      { maxItems: 12 },
    ),
  },
  { additionalProperties: false },
);

type Row = Record<string, unknown>;
const record = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.map(record) : []);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const cell = (value: string) => value.replaceAll("|", "\\|").replace(/[\r\n]+/gu, " ");

export function validReportLayout(value: unknown): value is ReportLayout {
  return (
    Check(reportLayoutSchema, value) &&
    new Set(value.sections.map((section) => section.id)).size === value.sections.length &&
    new Set(value.sections.flatMap((section) => section.metric_codes)).size <= 100
  );
}

/** 只接受本轮实际执行回执中的快照，知识召回和上轮方案不决定本轮格式。 */
export function selectedReportPlan(
  messages: AgentMessage[],
  planId?: string,
): SelectedReportPlan | undefined {
  for (const message of [...currentTurnMessages(messages)].reverse()) {
    if (message.role !== "toolResult" || message.isError || message.toolName !== "topic_query")
      continue;
    const execution = record(record(message.details).topic_execution),
      plan = record(execution.report_plan);
    if (
      execution.completed !== true ||
      !validReportLayout(plan.report_layout) ||
      !text(plan.id) ||
      !text(plan.version) ||
      !text(plan.text) ||
      !strings(plan.org_codes).length ||
      (planId !== undefined && plan.id !== planId)
    )
      continue;
    return {
      id: text(plan.id),
      version: text(plan.version),
      text: text(plan.text),
      report_layout: plan.report_layout,
      org_codes: strings(plan.org_codes),
    };
  }
  return;
}

type ReportSource = { ref?: string; evidence: object };
type Budget = { cells: number; characters: number };
const TABLE_LIMIT_NOTICE = "为便于阅读，本节仅展示部分数据，其余见数据明细。";

type Fact = { atom: Row; metric: Row };

const comparisonPeriods = new Map([["较同期", "yoy"], ["较上月", "mom"], ["较年初", "ytd"]]);

/** 核对金额差额的正式期间、量纲和正负号；金额的精度和单位仍由后端统一渲染。 */
function amountChange({ atom, metric }: Fact, format: string | undefined) {
  const base = text(metric.base_name), basis = text(metric.value_basis);
  const period = comparisonPeriods.get(basis), hint = record(metric.analysis_hint);
  const declaredPeriod = atom.comparison || hint.comparison;
  const role = atom.comparison_role || hint.comparison_role;
  const raw = (atom.value_policy ?? metric.value_policy) === "source_raw_v1";
  const amount = raw ? !!text(metric.source_amount_base_code)
    : ["元", "万元", "亿元"].includes(text(atom.unit ?? metric.unit));
  if (!base || !period || !amount || (declaredPeriod && declaredPeriod !== period) ||
      (role && role !== "difference") || metric.source_value_encoding ||
      ["ratio", "ranking"].includes(text(metric.quantity_kind)) || (format && format !== "money")) return;
  let direction: ReturnType<typeof changeDirection>;
  try {
    direction = changeDirection(String(atom.value));
  } catch {
    return;
  }
  const field = raw || format === "money" ? "|format=money" : "";
  return {
    org: text(atom.org_code), date: text(atom.date), period, direction,
    clause: `${base}${basis}{{${text(atom.ref)}|change${field}}}`,
  };
}

/** 正文和表格接受同一组可展示事实，同一机构、日期、指标的冲突不取任一方。 */
function factCell(entries: Fact[]): { value: string; fact?: Fact } {
  if (!entries.length) return { value: "未取得" };
  const signatures = new Set(
    entries.map(({ atom, metric }) =>
      JSON.stringify([
        atom.value,
        atom.unit ?? metric.unit,
        atom.value_encoding ?? metric.value_encoding,
      ]),
    ),
  );
  if (signatures.size > 1) return { value: "来源待核对" };
  const fact = entries[0]!;
  const { atom, metric } = fact;
  const unit = text(atom.unit) || text(metric.unit);
  const raw = atom.value_policy === "source_raw_v1" || metric.value_policy === "source_raw_v1";
  if (
    !raw &&
    (!unit ||
      (unit === "%" &&
        !["ratio", "percent"].includes(text(atom.value_encoding ?? metric.value_encoding))))
  )
    return { value: "口径待确认" };
  if (atom.value === null || atom.value === undefined || atom.value === "")
    return { value: "未取得" };
  return { value: `{{${text(atom.ref)}}}`, fact };
}

/** 名次的主体是被排名的机构，比较样本仍由同一运行的完整排名回执核验。 */
function rankedSubjects(source: Row, atoms: Row[], subjects: string[]): Map<string, string> {
  const result = new Map<string, string>();
  const facts = new Map(atoms.filter(atom => atom.type === "fact").map(atom => [text(atom.ref), atom]));
  const observations = new Map(rows(source.observations)
    .filter(item => item.type === "ranking")
    .map(item => [text(item.ref), item]));
  const sourceOrgs = new Set(strings(source.org_codes));
  for (const atom of atoms) {
    if (atom.judgment_kind !== "ranking" || !subjects.includes(text(atom.org_code))) continue;
    const ref = text(atom.ref), observation = observations.get(ref);
    if (!observation || observation.org_code !== atom.org_code || observation.date !== atom.date ||
        typeof atom.rank !== "number" || !Number.isInteger(atom.rank) || atom.rank < 1 ||
        !["top", "bottom"].includes(text(atom.position)) || observation.rank !== atom.rank || observation.position !== atom.position) continue;
    const [subjectId, ...others] = strings(observation.fact_refs);
    const comparisonIds = new Set(strings(observation.comparison_fact_refs));
    const inputs = strings(atom.input_refs).map(input => facts.get(input));
    if (!subjectId || others.length || comparisonIds.size < atom.rank || comparisonIds.size !== inputs.length ||
        new Set(inputs.map(fact => fact?.fact_id)).size !== comparisonIds.size ||
        !inputs.every(fact => fact && comparisonIds.has(text(fact.fact_id)) &&
          fact.date === atom.date && fact.metric_code === observation.metric && sourceOrgs.has(text(fact.org_code)))) continue;
    const subject = inputs.find(fact => fact?.fact_id === subjectId && fact.org_code === atom.org_code);
    if (subject) result.set(ref, text(subject.ref));
  }
  return result;
}

function reportEvidence(plan: SelectedReportPlan, sources: ReportSource[]) {
  const scoped = sources
    .map((source): Row => ({ ...record(source.evidence), owner: source.ref }))
    .filter(
      (source) =>
        (source.kind === "analysis_evidence" || source.kind === "metric_calculate") &&
        source.status === "succeeded" &&
        source.inquiry_scope_role !== "reference",
    );
  const orgs = [...new Set(plan.org_codes)];
  const names = new Map<string, string>();
  const metrics = new Map<string, Row>();
  const facts = new Map<string, Array<{ atom: Row; metric: Row }>>();
  const datesByMetric = new Map<string, Set<string>>();
  const aliases = new Map<string, string>();
  const judgments: Row[] = [];
  const rankSubjects = new Map<string, string>();
  const gapRefs = new Set<string>();
  for (const source of scoped) {
    const atoms = rows(source.evidence_items).filter(
      (atom): atom is Row & FindingAtom => typeof atom.ref === "string" && !!atom.ref,
    );
    if (text(source.owner)) {
      for (const [alias, ref] of analysisEvidenceAliases(text(source.owner), atoms))
        aliases.set(alias, ref);
    }
    const sourceOrgs = strings(source.org_codes);
    if (orgs.length === sourceOrgs.length && sourceOrgs.every((org) => orgs.includes(org)))
      for (const atom of atoms) if (atom.type === "gap") gapRefs.add(atom.ref);
    for (const [ref, subject] of rankedSubjects(source, atoms, orgs)) rankSubjects.set(ref, subject);
    // 正式期间差额以同次运行的 fact_id 记录父事实，沿用报告提交时的依赖转换。
    const dependencies = findingDependencies(atoms);
    for (const atom of atoms) {
      if (atom.type === "calculation" || (atom.judgment_kind && orgs.includes(text(atom.org_code)) &&
          (atom.judgment_kind !== "ranking" || rankSubjects.has(atom.ref)))) {
        judgments.push({ ...atom, input_refs: dependencies.get(atom.ref)!.input_refs });
      }
    }
    const sourceNames = strings(source.org_names);
    strings(source.org_codes).forEach((code, index) => {
      const name = sourceNames[index];
      if (name && orgs.includes(code)) names.set(code, name);
    });
    const descriptors = new Map(
      rows(source.metric_descriptors).map((metric) => [text(metric.code), metric]),
    );
    for (const [code, metric] of descriptors) metrics.set(code, metric);
    for (const atom of atoms) {
      const code = text(atom.metric_code),
        org = text(atom.org_code),
        date = text(atom.date),
        metric = descriptors.get(code);
      if (atom.type !== "fact" || !orgs.includes(org) || !date || !text(atom.ref) || !metric)
        continue;
      if (text(atom.org_name)) names.set(org, text(atom.org_name));
      const dates = datesByMetric.get(code) ?? new Set<string>();
      dates.add(date);
      datesByMetric.set(code, dates);
      const key = JSON.stringify([code, date, org]);
      const entries = facts.get(key) ?? [];
      if (!entries.some((entry) => entry.atom.ref === atom.ref)) entries.push({ atom, metric });
      facts.set(key, entries);
    }
  }
  function table(section: ReportLayout["sections"][number], budget: Budget,
    selected: Map<string, ReturnType<typeof parseNarrativeReference>>, shownFacts: Set<string>): string {
    if (!section.table || !section.metric_codes.length) return "";
    const header = `| 指标 | 统计日期 | ${orgs.map((org) => cell(names.get(org) ?? org)).join(" | ")} |\n| --- | --- | ${orgs.map(() => "---").join(" | ")} |`;
    const lines: string[] = [];
    let omitted = false,
      missing = false,
      usedCells = 0;
    // 留出缺口说明，避免预算截断表行或影响后续模型结论。
    let usedCharacters = header.length + TABLE_LIMIT_NOTICE.length + 100;
    for (const code of section.metric_codes) {
      const metric = metrics.get(code);
      const dates = [...(datesByMetric.get(code) ?? [])].sort().reverse();
      if (!metric || !dates.length) {
        missing = true;
        continue;
      }
      for (const date of dates) {
        const rowRefs: string[] = [];
        const values = orgs.map((org) => {
          const entries = facts.get(JSON.stringify([code, date, org])) ?? [];
          const cell = factCell(entries);
          if (!cell.fact) return cell.value;
          const ref = text(cell.fact.atom.ref);
          rowRefs.push(ref);
          const format = selected.get(ref)?.format;
          return format ? `{{${ref}|format=${format.kind}${format.unit ? `|unit=${format.unit}` : ""}}}` : cell.value;
        });
        const line = `| ${cell(text(metric.name) || code)} | ${cell(date)} | ${values.join(" | ")} |`;
        if (
          usedCells + rowRefs.length > budget.cells ||
          usedCharacters + line.length + 1 > budget.characters
        ) {
          omitted = true;
          continue;
        }
        for (const ref of rowRefs) shownFacts.add(ref);
        usedCells += rowRefs.length;
        usedCharacters += line.length + 1;
        lines.push(line);
      }
    }
    const parts = lines.length ? [[header, ...lines].join("\n")] : [];
    if (omitted) parts.push(TABLE_LIMIT_NOTICE);
    if (missing)
      parts.push(
        lines.length
          ? "本节部分配置指标尚未取得，已展示实际可用数据。"
          : "本次尚未取得本节指标数据。",
      );
    budget.cells -= usedCells;
    const result = parts.join("\n\n");
    budget.characters = Math.max(0, budget.characters - result.length - 2);
    return result;
  }

  const factByRef = new Map<string, Fact>();
  for (const entries of facts.values()) {
    const { fact } = factCell(entries);
    if (fact) for (const entry of entries) factByRef.set(text(entry.atom.ref), entry);
  }
  const subjectInputs = (atom: Row) => {
    const subject = rankSubjects.get(text(atom.ref));
    return subject ? [subject] : strings(atom.input_refs);
  };
  const verified = judgments.filter((atom) => {
    const inputs = subjectInputs(atom);
    return (
      inputs.length &&
      inputs.every(
        (ref) =>
          factByRef.has(ref) &&
          (atom.type === "calculation" ||
            (factByRef.get(ref)?.atom.date === atom.date &&
              (factByRef.get(ref)?.atom.org_code === atom.org_code))),
      )
    );
  });

  const allCodes = [...metrics.keys()];
  function resolveReferences(draft: string, metricCodes: string[]) {
    const codes = new Set(metricCodes.length ? metricCodes : allCodes);
    const eligible = (ref: string) => codes.has(text(factByRef.get(ref)?.atom.metric_code));
    const matching = verified.filter((atom) => subjectInputs(atom).every(eligible));
    const selected = new Map<string, ReturnType<typeof parseNarrativeReference>>();
    for (const match of draft.matchAll(/\{\{([^{}]+)\}\}/gu)) {
      const selection = parseNarrativeReference(match[1]!);
      const ref = aliases.get(selection.ref) ?? selection.ref;
      const fact = factByRef.get(ref)?.atom;
      if (
        selection.binding &&
        (!fact ||
          selection.binding.org_code !== fact.org_code ||
          selection.binding.metric_code !== fact.metric_code ||
          selection.binding.date !== fact.date)
      )
        throw new NarrativeReferenceError("报告所选事实与引用的机构、指标或统计日不一致。");
      if (!eligible(ref) && !matching.some((atom) => atom.ref === ref) && !gapRefs.has(ref))
        throw new NarrativeReferenceError(
          `报告引用 ${selection.ref} 未在该章的机构、期间和正式指标范围内核验，请按本轮结果调整或说明缺口。`,
        );
      selected.set(ref, selection);
    }
    return { codes, eligible, matching, selected };
  }

  // 摘要和各节由模型选择重点，机构、期间、正式取值和比较判断来自重新核验的原子。
  function observations(references: ReturnType<typeof resolveReferences>, maxLength: number,
    overview = false, shownFacts: ReadonlySet<string> = new Set()): string {
    const { codes, eligible, matching, selected } = references;
    const candidates = [...factByRef.values()].filter(({ atom }) => codes.has(text(atom.metric_code)));
    candidates.sort((a, b) => text(b.atom.date).localeCompare(text(a.atom.date)));
    const selectedFacts = [
      ...new Set([...selected.keys()].filter(eligible).map((ref) => factByRef.get(ref)!)),
    ];
    const selectedJudgments = matching.filter(
      (atom) =>
        selected.has(text(atom.ref)) ||
        (atom.judgment_kind === "comparison_direction" &&
          strings(atom.input_refs).every((ref) => selected.has(ref))),
    );
    const explicit = selected.size > 0;
    const statements: string[] = [];
    let length = 0,
      abbreviated = false;
    function append(statement: string): boolean {
      if ((!explicit && statements.length >= 3) || length + statement.length + 2 > maxLength - 40) {
        abbreviated = true;
        return false;
      }
      statements.push(statement);
      length += statement.length + 2;
      return true;
    }
    for (const ref of selected.keys()) if (gapRefs.has(ref)) append(`来源覆盖说明：{{${ref}}}`);
    const covered = new Set<string>();
    const availableJudgments = matching.filter((item) => item.judgment_kind && item.judgment_kind !== "ranking");
    // 无显式引用的摘要按本次方案栏目选重点，避免原子登记顺序把摘要全部留给同一个栏目。
    const representatives = overview && !explicit ? plan.report_layout.sections.flatMap(section => {
      const match = availableJudgments.find(atom => subjectInputs(atom).every(ref =>
        section.metric_codes.includes(text(factByRef.get(ref)?.atom.metric_code))));
      return match ? [match] : [];
    }) : [];
    const judgmentsToShow = explicit ? selectedJudgments
      : [...new Set([...representatives, ...availableJudgments])].slice(0, 3);

    // 已签发的单口径差额可同时表达对象、方向和幅度；方向和金额仍由后端用同一引用渲染。
    const comparisons = new Map<string, NonNullable<ReturnType<typeof amountChange>>>();
    for (const judgment of judgmentsToShow) {
      const inputs = subjectInputs(judgment);
      if (judgment.judgment_kind !== "comparison_direction" || inputs.length !== 1) continue;
      const ref = inputs[0]!;
      const change = amountChange(factByRef.get(ref)!, selected.get(ref)?.format?.kind);
      if (change) comparisons.set(ref, change);
    }
    // 已选择且绑定正式金额基项的差额也可直接核验，无需依赖限量展示的判断列表。
    for (const fact of selectedFacts) {
      const ref = text(fact.atom.ref);
      if (comparisons.has(ref) || !text(fact.metric.source_amount_base_code)) continue;
      const change = amountChange(fact, selected.get(ref)?.format?.kind);
      if (change) comparisons.set(ref, change);
    }
    const quantified = new Set<string>();
    const orderedRefs = [...new Set([...selected.keys(), ...comparisons.keys()])];
    const changes = orderedRefs.flatMap(ref => {
      const item = comparisons.get(ref);
      return item ? [{ref, item}] : [];
    });
    // 同一机构、期间和方向的变动若已逐项列表，正文只举首个选中的指标。异向、异期仍分别说明。
    const tableComparisons = new Set<string>();
    const highlights = changes.filter(({ ref, item }) => {
      if (!shownFacts.has(ref)) return true;
      const group = JSON.stringify([item.org, item.date, item.period, item.direction]);
      if (!tableComparisons.has(group)) {
        tableComparisons.add(group);
        return true;
      }
      quantified.add(ref);
      return false;
    });
    for (const {ref, item: change} of highlights) {
      if (quantified.has(ref)) continue;
      const group = highlights.filter(({ref: id, item}) => !quantified.has(id) && item.org === change.org &&
        item.date === change.date).slice(0, 3);
      const scope = `截至${change.date}，${names.get(change.org) ?? change.org}的`;
      if (!append(scope + group.map(({item}) => item.clause).join("，") + "。")) break;
      for (const {ref: id} of group) quantified.add(id);
    }
    for (const atom of judgmentsToShow) {
      const inputs = subjectInputs(atom);
      if (atom.judgment_kind === "comparison_direction" && inputs.length === 1 && quantified.has(inputs[0]!)) continue;
      if (!selected.has(text(atom.ref)) && inputs.every((ref) => covered.has(ref))) continue;
      const dependencies = inputs.map((ref) => factByRef.get(ref)!.atom);
      const label =
        atom.type === "calculation"
          ? `${dependencies.map((fact) => `${text(fact.date)} ${names.get(text(fact.org_code)) ?? text(fact.org_code)}${text(fact.metric_name) || text(fact.metric_code)}`).join("、")}的${text(atom.label) || text(atom.name)}`
          : atom.judgment_kind === "ranking"
            ? `${text(atom.date)}，${names.get(text(atom.org_code)) ?? text(atom.org_code)}的${text(factByRef.get(inputs[0]!)?.metric.name)}在本次比较机构中的排名`
            : (names.get(text(atom.org_code)) ?? text(atom.org_code));
      if (!append(`${label}：{{${text(atom.ref)}}}`)) break;
      inputs.forEach((ref) => covered.add(ref));
    }
    if (!explicit && quantified.size + covered.size >= 3) return statements.join("\n\n");
    const seen = new Set<string>();
    for (const { atom, metric } of explicit ? selectedFacts : candidates) {
      const ref = text(atom.ref),
        key = JSON.stringify([atom.org_code, atom.metric_code]);
      if (shownFacts.has(ref) || quantified.has(ref) || (!selected.has(ref) && covered.has(ref)) || (!explicit && seen.has(key))) continue;
      seen.add(key);
      const format = selected.get(ref)?.format;
      const field = format
        ? `|format=${format.kind}${format.unit ? `|unit=${format.unit}` : ""}`
        : "";
      const name = names.get(text(atom.org_code)) ?? text(atom.org_code);
      if (
        !append(
          `${text(atom.date)}，${name}的${text(metric.name) || text(atom.metric_code)}为{{${ref}|signed${field}}}。`,
        )
      )
        break;
    }
    if (explicit && abbreviated) statements.push("其余已核验取值详见数据明细。");
    return statements.join("\n\n");
  }

  return { table, observations, resolveReferences };
}

// 已发布的两个建议章节标识用于兼容原方案；新方案可在任意章节显式填写 recommendations。
function recommendationsSection(id: string): boolean {
  return id === "recommendations" || id === "advice";
}

function legacyReport(body: string, layout: ReportLayout, ended: boolean): Row {
  const overview: string[] = [];
  const sections: Array<{ section_id: string; text: string }> = [];
  let current: (typeof sections)[number] | undefined;
  for (const line of body.split("\n")) {
    const heading = /^## ([^#].*)$/u.exec(line);
    if (heading) {
      const title = heading[1]!.trim();
      if (title === "经营摘要") {
        current = undefined;
        continue;
      }
      const section = layout.sections.find((item) => item.title === title);
      if (!section) {
        if (!ended) break;
        throw new NarrativeReferenceError(
          "带报告方案的正文请沿用方案章节，或用 report 提交原分析的事实引用及后续建议。",
        );
      }
      current = { section_id: section.id, text: "" };
      sections.push(current);
    } else if (current) current.text += line + "\n";
    else overview.push(line);
  }
  return { overview: overview.join("\n"), sections };
}

/** 增量 JSON 会临时补齐结尾。只有下一字段或下一节到达，上一段才真正写完。 */
export function completedReportDraft(value: unknown) {
  const report = record(value);
  const openField = Object.keys(report).at(-1);
  if (typeof report.plan_id !== "string" || typeof report.overview !== "string" ||
      openField === "overview" || openField === "plan_id") return;
  const sections = rows(report.sections);
  return {
    plan_id: report.plan_id,
    overview: report.overview,
    sections: openField === "sections" ? sections.slice(0, -1) : sections,
  };
}

/** 模板只组织正文和正式事实引用；数值、单位及来源仍由原报告接口统一核验。 */
export function compileReportBody(
  input: { body?: string; report?: unknown },
  plan: SelectedReportPlan | undefined,
  sources: ReportSource[],
  ended = true,
): string {
  if (input.report === undefined && !plan) return input.body ?? "";
  if (!plan)
    throw new NarrativeReferenceError("本轮尚未执行该报告方案，请使用本轮已执行方案或body回答。");
  const layout = plan.report_layout;
  const layoutOverhead =
    cell(layout.title).length +
    40 +
    layout.sections.reduce((size, section) => size + cell(section.title).length + 180, 0);
  const legacy = input.report === undefined;
  const report = legacy ? legacyReport(input.body ?? "", layout, ended)
    : ended ? record(input.report) : completedReportDraft(input.report);
  if (!report) return "";
  const { table, observations, resolveReferences } = reportEvidence(plan, sources);
  const items = rows(report.sections);
  if (!legacy && (report.plan_id !== plan.id || (ended && !Check(structuredReportSchema, report))))
    throw new NarrativeReferenceError(
      "报告须引用本轮已执行的plan_id，并使用overview与sections提交分析正文。",
    );
  const ids = items.map((item) => text(item.section_id));
  if (
    new Set(ids).size !== ids.length ||
    ids.some((id) => id && !plan.report_layout.sections.some((section) => section.id === id))
  )
    throw new NarrativeReferenceError("报告章节须使用该方案中的唯一section_id。");
  // 固定预算让后续段落到达时不会挤掉已经流出的表格；正文有独立字段长度边界。
  const budget = {
    cells: 200,
    characters: Math.max(0, 32000 - 2000 - layout.sections.length * 1500 - layoutOverhead),
  };
  const overview = observations(resolveReferences(text(report.overview), []), 2000, true);
  const parts = [
    `# ${cell(layout.title)}`,
    "## 经营摘要",
    overview || "本轮尚未取得可用于经营摘要的指标值。",
  ];
  for (const section of plan.report_layout.sections) {
    const index = items.findIndex((item) => item.section_id === section.id);
    if (!ended && index < 0) break;
    const item = items[index];
    const draft = text(item?.text).trim();
    const adviceOnly = recommendationsSection(section.id);
    const advice = text(item?.recommendations).trim();
    if (advice.includes("{{")) resolveReferences(advice, section.metric_codes);
    if (advice && adviceOnly && draft.length + advice.length > 1500)
      throw new NarrativeReferenceError(
        "同一建议章节的正文和后续建议合计最多1500字，请保留优先核查事项。",
      );
    const references = resolveReferences(draft, section.metric_codes);
    const shownFacts = new Set<string>();
    const evidence = table(section, budget, references.selected, shownFacts);
    const analysis = !adviceOnly && (section.metric_codes.length || draft)
      ? observations(references, 1500 - advice.length, false, shownFacts)
      : "";
    const narrative = [adviceOnly ? draft : analysis, advice ? `后续核查建议：${advice}` : ""]
      .filter(Boolean)
      .join("\n\n");
    const stable = !legacy || ended || index < items.length - 1;
    parts.push(`## ${cell(section.title)}`);
    if (narrative) parts.push(narrative);
    if (stable && evidence) parts.push(evidence);
    if (stable && !narrative && !evidence) parts.push("本次未形成该项分析。");
    if (!stable) break;
  }
  return parts.filter(Boolean).join("\n\n");
}
