import {Type} from "@earendil-works/pi-ai";
import type {AgentHarnessTool} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import type {BusinessEvidence} from "../answerEvidence.js";
import type {AnalysisEvidence} from "../analysis/tools.js";
import {analysisEvidenceAliases} from "../analysis/verifiedFindings.js";
import {BackendApiError} from "../backendClient.js";
import {commandKey} from "../harnessHost.js";
import {currentTurnMessages} from "../tools/turnContract.js";

export interface InquiryCalculation extends BusinessEvidence {
  kind: "metric_calculate";
  calculation_key?: string;
  calculation_ref: {task_id: string; calculation_id: string};
  run_refs: string[];
  evidence_items: Array<{ref: string; type: "calculation"; name: string; value: string; unit: string | null;
    display: string; input_refs: string[]; formula?: string; bindings?: Record<string, string>; is_zero?: boolean}>;
  inputs: Record<string, Record<string, unknown>>;
  limitations: string[];
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export function isInquiryCalculation(value: unknown): value is InquiryCalculation {
  if (!record(value) || value.kind !== "metric_calculate" || value.status !== "succeeded"
    || !record(value.calculation_ref) || typeof value.calculation_ref.task_id !== "string"
    || typeof value.calculation_ref.calculation_id !== "string" || !record(value.inputs)
    || Object.keys(value.inputs).length < 2 || !Object.values(value.inputs).every(fact => record(fact)
      && typeof fact.task_id === "string" && typeof fact.fact_id === "string")
    || !Array.isArray(value.run_refs) || !value.run_refs.every(ref => typeof ref === "string")
    || !Array.isArray(value.limitations) || !value.limitations.every(item => typeof item === "string")
    || !Array.isArray(value.evidence_items) || !value.evidence_items.length) return false;
  return value.evidence_items.every(item => record(item) && item.type === "calculation"
    && [item.ref, item.name, item.value, item.display].every(field => typeof field === "string")
    && (item.is_zero === undefined || typeof item.is_zero === "boolean")
    && (typeof item.unit === "string" || item.unit === null && item.value_policy === "source_raw_v1")
    && Array.isArray(item.input_refs) && item.input_refs.every(ref => typeof ref === "string"));
}

const parameters = Type.Object({
  current_ref: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: "同指标比较的被比较事实引用。"})),
  base_ref: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: "同指标比较的基准事实引用。"})),
  bindings: Type.Optional(Type.Record(Type.String({pattern: "^[A-Za-z][A-Za-z0-9_]{0,31}$"}),
    Type.String({minLength: 1, maxLength: 200}), {minProperties: 2, maxProperties: 20, additionalProperties: false,
      description: '原始事实或本轮金额测算的引用，如 {"a":"e1.v1","b":"e1.v2"}。一次最多绑定20个原始事实，续算也按展开后的原始事实计数。分批小计不能代表全组合计。情景测算绑定正式总项和变化分项，分项之和不能代替实绩。'})),
  formulas: Type.Optional(Type.Array(Type.Object({
    expression: Type.String({minLength: 1, maxLength: 512, description: "只用绑定变量、括号、四则、abs/sum/avg/min/max，不填数字。只改变一项时用 actual-original+assumed，原贡献变为零时用 actual-original。实绩直接引用，不另算。"}),
    display: Type.Union([Type.Literal("percent"), Type.Literal("decimal")], {description: "比值用percent，金额用decimal。"}),
  }, {additionalProperties: false}), {minItems: 1, maxItems: 10})),
}, {additionalProperties: false});

function factConditions(value: unknown): Record<string, string> {
  if (!record(value)) return {};
  return Object.fromEntries(["metric_name", "org_name", "date"].flatMap(key =>
    typeof value[key] === "string" ? [[key, value[key]]] : []));
}

const identifier = /[A-Za-z_][A-Za-z0-9_]*/gu;

/** 续算只展开本轮签发的金额公式。变量分别改名，避免两次计算同名异义；
 * 展开后仍逐项绑定授权原值，由后端按原限额、口径和精度核算。 */
function expandMeasurements(
  bindings: Record<string, string>, formulas: Array<{expression: string; display: string}>,
  calculations: InquiryCalculation["evidence_items"],
) {
  const reserved = new Set([...Object.keys(bindings), ...formulas.flatMap(f => f.expression.match(identifier) ?? [])]);
  const substitutions = new Map<string, string>();
  const originals = new Map<string, string>();
  let index = 0;
  for (const [name, ref] of Object.entries(bindings)) {
    const atom = calculations.find(item => item.ref === ref);
    if (!atom?.formula || !record(atom.bindings)) {
      originals.set(name, ref);
      continue;
    }
    const renamed = new Map<string, string>();
    for (const [variable, source] of Object.entries(atom.bindings)) {
      if (typeof source !== "string" || !atom.input_refs.includes(source))
        throw new BackendApiError(422, "测算来源不完整，请直接使用原始事实。", "ANALYSIS_CALCULATION_SOURCE");
      let key = `v${++index}`;
      while (reserved.has(key)) key = `v${++index}`;
      renamed.set(variable, key);
      originals.set(key, source);
    }
    substitutions.set(name, "(" + atom.formula.replace(identifier, word => renamed.get(word) ?? word) + ")");
  }
  return {
    bindings: Object.fromEntries(originals),
    formulas: formulas.map(f => ({...f, expression: f.expression.replace(identifier, word => substitutions.get(word) ?? word)})),
  };
}

export function createInquiryCalculationTool(): AgentHarnessTool<AskMetricRequestContext, typeof parameters> {
  return {name: "analysis_calculate", label: "计算已有结果", parameters,
    description: "优先用正式指标。仅用本轮已查或鉴权回读的事实。跨指标金额用bindings和formulas，同日同单位可批算多期增量，每条公式内口径一致。已有正式增减额可解释方向与量级，无需重算。需要核对合计时按正式关系计算分项净额及总项减净额，保留各项符号。只有对应差额is_zero=true才相等，展示值相同不能证明对平。比例用a/b（正分母，percent自带百分换算）。可续用本轮测算引用。current_ref和base_ref只比较同一指标同口径的跨期或同日跨机构差额与相对变化，source_raw_v1不换算百分数或百分点。测算注明假设，不能代替正式指标或证明因果、实际节约。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      let calculationKey: string | undefined;
      const inputs: Record<string, Record<string, string>> = {};
      try {
        const evidence = await request.answerEvidence?.() ?? [];
        const sources = evidence.filter((item): item is {ref: string; evidence: AnalysisEvidence} =>
          item.evidence.kind === "analysis_evidence" && item.evidence.status === "succeeded");
        const aliases = new Map(sources.flatMap(item => [...analysisEvidenceAliases(item.ref, item.evidence.evidence_items ?? [])]));
        const {bindings, current_ref: current, base_ref: base} = input;
        const formulasInput = input.formulas?.map(item => ({...item, expression: item.expression.trim()}));
        const originalRef = (ref: string) => aliases.get(ref) ?? ref;
        let resolved: Record<string, string>;
        let formulas: Array<{expression: string; display: string}> | undefined;
        if (bindings && formulasInput && current === undefined && base === undefined) {
          const calculations: InquiryCalculation["evidence_items"] = [];
          for (const item of evidence) {
            if (!isInquiryCalculation(item.evidence) || item.evidence.execution_turn_id !== request.operationId) continue;
            calculations.push(...item.evidence.evidence_items);
            for (const [key, ref] of analysisEvidenceAliases(item.ref, item.evidence.evidence_items)) aliases.set(key, ref);
          }
          const expanded = expandMeasurements(
            Object.fromEntries(Object.entries(bindings).map(([name, ref]) => [name, originalRef(ref)])),
            formulasInput, calculations);
          resolved = expanded.bindings;
          formulas = expanded.formulas;
        } else if (current && base && bindings === undefined && formulasInput === undefined) {
          resolved = {current: originalRef(current), base: originalRef(base)};
        } else {
          throw new BackendApiError(422, "成对提交current_ref和base_ref，或成对提交bindings和formulas。", "ANALYSIS_CALCULATION_SOURCE");
        }
        const used = formulas && new Set(formulas.flatMap(f => f.expression.match(identifier) ?? []));
        const selected: string[] = [];
        for (const [name, ref] of Object.entries(resolved)) {
          const source = sources.find(item => item.evidence.evidence_items?.some(atom => atom.ref === ref && atom.type === "fact"));
          if (!source) throw new BackendApiError(422, "请使用本轮查询或鉴权回读的原始事实引用。", "ANALYSIS_CALCULATION_SOURCE");
          // 每个声明先核对本轮来源，未参与任何公式的候选不作为计算依据。
          if (used && !used.has(name)) {
            delete resolved[name];
            continue;
          }
          inputs[name] = factConditions(source.evidence.evidence_items?.find(atom => atom.ref === ref));
          selected.push(source.evidence.run_ref);
        }
        const requested = Object.entries(resolved);
        const conversationId = await request.commands.getConversationId();
        if (!conversationId)
          throw new BackendApiError(422, "请先查询或读取所需事实，再使用本轮回执的引用计算。", "ANALYSIS_CALCULATION_SOURCE");
        // 逐项核验来源后，再分辨引用与测算。同批其他算式不能让原值变成新测算。
        if (formulas?.some(formula => Object.hasOwn(resolved, formula.expression)))
          throw new BackendApiError(422,
            "有公式仅重复原值。请移除该式，展示原值时直接引用原回执。假设测算从正式实绩中扣除原影响、加入假设影响，保留未解释差额，不以单个分项替代总量。",
            "ANALYSIS_CALCULATION_IDENTITY");
        if (selected.length < 2) {
          throw new BackendApiError(422,
            "公式实际使用的已绑定输入不足两项。请核对变量名与表达式，无需重复查询已取得的事实。",
            "ANALYSIS_CALCULATION_FORMULA");
        }
        const payload = {conversation_id: conversationId, run_refs: [...new Set(selected)],
          ...(formulas ? {bindings: resolved, formulas} : {current_ref: resolved.current, base_ref: resolved.base}),
          calculation_context: {scope_id: request.operationId, user_question: request.originalMessage}};
        calculationKey = commandKey({owner: request.actor.id, session: request.sessionId, request: request.requestId,
          action: "inquiry-comparison", payload});
        // 同一轮的不可变事实未改变时，复用明确不可重试的失败；不新增独立重试计数或缓存。
        const messages = currentTurnMessages(await request.turnMessages?.() ?? []);
        const previous = [...messages].reverse().find(message => message.role === "toolResult" && message.toolName === "analysis_calculate"
          && record(message.details) && message.details.status === "error" && message.details.retryable === false
          && message.details.execution_turn_id === request.operationId && message.details.calculation_key === calculationKey);
        if (previous?.role === "toolResult" && record(previous.details)) {
          const failure = {...previous.details, inputs, repeated_failure: true};
          return {isError: true, content: [{type: "text", text: JSON.stringify(failure)}], details: failure};
        }
        // 沿用本轮已签发的短引用，避免重复计算改变后续引用编号。
        const reused = evidence.find(item => isInquiryCalculation(item.evidence) &&
          item.evidence.execution_turn_id === request.operationId && item.evidence.calculation_key === calculationKey);
        const result = reused?.evidence ?? await request.backend.analysisCalculate(payload, calculationKey, {signal: context.abortSignal});
        if (!isInquiryCalculation(result) || (formulas && (
          result.run_refs.length !== payload.run_refs.length || !payload.run_refs.every(ref => result.run_refs.includes(ref)) ||
          Object.keys(result.inputs).length !== requested.length || requested.some(([name, ref]) => result.inputs[name]?.ref !== ref) ||
          result.evidence_items.length !== formulas.length || result.evidence_items.some((atom, i) =>
            atom.formula !== formulas[i]?.expression || atom.name !== `formula_${i + 1}` ||
            !atom.input_refs.length || atom.input_refs.some(ref => !Object.values(resolved).includes(ref)))
        ))) throw new Error("INVALID_CALCULATION_RECEIPT");
        const evidenceRef = reused?.ref ?? `e${evidence.length + 1}`;
        const outputRefs = new Map([...analysisEvidenceAliases(evidenceRef, result.evidence_items)].map(([alias, ref]) => [ref, alias]));
        // 只说明后端核实的原值状态。是否为对账差额由模型结合所选公式判断。
        const nonzero = result.evidence_items.filter(atom => atom.formula && atom.is_zero === false)
          .map(atom => outputRefs.get(atom.ref)).filter(Boolean);
        const view = {status: result.status, inputs: Object.fromEntries(Object.entries(result.inputs).map(([name, fact]) =>
          [name, Object.fromEntries(["metric_name", "org_name", "date", "display"].map(field => [field, fact[field]]))])),
        calculations: result.evidence_items.map(atom => ({ref: outputRefs.get(atom.ref), name: atom.name,
          display: atom.display, formula: atom.formula, is_zero: atom.is_zero})),
        limitations: nonzero.length ? [...result.limitations,
          `${nonzero.join("、")} 的原值非零。引用会展开完整显示值和精度范围。核差以 is_zero 为准，不能据展示精度推断原因。`] : result.limitations};
        return {content: [{type: "text", text: JSON.stringify(view)}],
          details: reused ? {kind: "inquiry_calculation_reuse", status: "succeeded", no_new_evidence: true,
            evidence_ref: evidenceRef, execution_turn_id: request.operationId}
            : {...result, calculation_key: calculationKey, execution_turn_id: request.operationId}};
      } catch (error) {
        if (context.abortSignal?.aborted || error instanceof BackendApiError && [401, 403].includes(error.status)) throw error;
        // 参数或口径错误需要改变输入，重复执行不会恢复；重试语义同时提供给模型和宿主。
        const retryable = error instanceof BackendApiError ? (error.status === 429 || error.status >= 500) : undefined;
        const failure = {status: "error", ...(retryable !== undefined ? {retryable} : {}), inputs,
          message: error instanceof BackendApiError ? error.message : "计算未完成，当前结果不可用于回答。",
          ...(error instanceof BackendApiError ? {error_code: error.code} : {}),
          recovery: retryable === undefined ? "计算服务或返回结果异常；保留已有查询结果，说明尚未完成的计算。"
            : retryable ? "服务暂不可用，可在本轮预算内重试。" : "不要重复执行同一输入；仅在纠正引用或计算条件后重新计算，否则说明尚不能计算的部分。"};
        return {isError: true, content: [{type: "text", text: JSON.stringify(failure)}],
          details: {kind: "metric_calculate", ...failure, execution_turn_id: request.operationId,
            ...(calculationKey ? {calculation_key: calculationKey} : {})}};
      }
    }};
}
