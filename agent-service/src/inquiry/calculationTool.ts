import {Type} from "@earendil-works/pi-ai";
import type {AgentHarnessTool} from "@earendil-works/pi-agent-core";
import type {AskMetricRequestContext} from "../requestContext.js";
import type {BusinessEvidence} from "../answerEvidence.js";
import type {AnalysisEvidence} from "../analysis/tools.js";
import {analysisEvidenceAliases} from "../analysis/verifiedFindings.js";
import {BackendApiError} from "../backendClient.js";
import {commandKey} from "../harnessHost.js";
import {currentTurnMessages} from "../tools/turnContract.js";
import {compareDecimal} from "./topics/decimal.js";

export interface InquiryCalculation extends BusinessEvidence {
  kind: "metric_calculate";
  calculation_ref: {task_id: string; calculation_id: string};
  calculation_key?: string;
  run_refs: string[];
  evidence_items: Array<{ref: string; type: "calculation"; name: string; value: string; unit: string | null;
    display: string; input_refs: string[]; formula?: string}>;
  inputs: Record<string, Record<string, unknown>>;
  limitations: string[];
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export function isInquiryCalculation(value: unknown): value is InquiryCalculation {
  if (!record(value) || value.kind !== "metric_calculate" || value.status !== "succeeded"
    || !record(value.calculation_ref) || typeof value.calculation_ref.task_id !== "string"
    || typeof value.calculation_ref.calculation_id !== "string" || !record(value.inputs)
    || !record(value.inputs.current) || !record(value.inputs.base)
    || !Object.values(value.inputs).every(fact => record(fact)
      && typeof fact.task_id === "string" && typeof fact.fact_id === "string")
    || !Array.isArray(value.run_refs) || !value.run_refs.every(ref => typeof ref === "string")
    || !Array.isArray(value.limitations) || !value.limitations.every(item => typeof item === "string")
    || !Array.isArray(value.evidence_items) || !value.evidence_items.length) return false;
  return value.evidence_items.every(item => record(item) && item.type === "calculation"
    && [item.ref, item.name, item.value, item.display].every(field => typeof field === "string")
    && (typeof item.unit === "string" || item.unit === null && item.value_policy === "source_raw_v1")
    && Array.isArray(item.input_refs) && item.input_refs.every(ref => typeof ref === "string"));
}

const parameters = Type.Object({
  operation: Type.Optional(Type.Union([
    Type.Literal("compare"), Type.Literal("amount_difference"),
    Type.Literal("amount_ratio"), Type.Literal("reconcile"),
  ])),
  current_ref: Type.String({minLength: 1, maxLength: 200, description: "原始事实引用，如e1.v1。"}),
  base_ref: Type.String({minLength: 1, maxLength: 200, description: "相减的减数或相除的分母。"}),
  check_ref: Type.Optional(Type.String({minLength: 1, maxLength: 200, description: "仅对账时提供的第三项事实。"})),
}, {additionalProperties: false});

/** 跨指标回执须与本次已授权来源和运算顺序一致，核对项也必须有独立的事实身份。 */
function matchesAmountRequest(result: InquiryCalculation, operation: string, refs: string[], runs: string[]) {
  const roles = operation === "reconcile" ? ["current", "base", "check"] : ["current", "base"];
  const [atom] = result.evidence_items;
  return result.evidence_items.length === 1 && atom?.name === operation
    && result.run_refs.length === runs.length && runs.every(run => result.run_refs.includes(run))
    && roles.length === refs.length && Object.keys(result.inputs).length === roles.length
    && atom.input_refs.length === refs.length
    && roles.every((role, index) => result.inputs[role]?.ref === refs[index] && atom.input_refs[index] === refs[index]);
}

function factConditions(value: unknown): Record<string, string> {
  if (!record(value)) return {};
  return Object.fromEntries(["metric_name", "org_name", "date"].flatMap(key =>
    typeof value[key] === "string" ? [[key, value[key]]] : []));
}

function calculationUsage(atom: InquiryCalculation["evidence_items"][number], ref: string | undefined) {
  if (atom.name === "reconcile") {
    // 两笔结果的展示值可能相同，是否对平只看已签发的未舍入差额。
    const zero = compareDecimal(atom.value, "0") === 0;
    const finding = zero
      ? "原值差额严格为零，仅说明本次所选输入按此公式相符。"
      : "原值差额非零。保留差额符号，不能因显示舍入而称完全一致或推断差异原因。";
    return {
      raw_is_zero: zero,
      usage: ref ? finding + `对账结论直接引用{{${ref}}}。归因分析列出本轮三项输入时会保留核对结果。` : finding,
    };
  }
  if (atom.name === "change_rate")
    return {usage: "只表示相对基数增减的百分比。只问差额时用 difference 即可，不能把增减百分比写成倍数或占比。"};
  return {};
}

export function createInquiryCalculationTool(): AgentHarnessTool<AskMetricRequestContext, typeof parameters> {
  return {name: "analysis_calculate", label: "计算已有结果", parameters,
    description: "复用已查询或已鉴权读取的原始事实。默认compare仅比较同指标同口径，同日跨机构或同机构跨期，返回差额及支持的相对变化（change_rate为差额除以基数，不能当作两值之比）。不同指标限同机构同日、同单位同取值口径的正式金额：amount_difference算current-base，amount_ratio算current/base（正分母），reconcile核对current-base-check。计算均按未舍入原值；跨指标结果标明测算，不替代正式指标，也不证明组成或原因。原值口径source_raw_v1不推断比例编码，不转百分点。",
    execute: async (_id, input, _update, request, _invocation, context) => {
      let calculationKey: string | undefined;
      let inputs: Record<string, Record<string, string>> = {};
      try {
        const evidence = await request.answerEvidence?.() ?? [];
        const sources = evidence.filter((item): item is {ref: string; evidence: AnalysisEvidence} =>
          item.evidence.kind === "analysis_evidence" && item.evidence.status === "succeeded");
        const aliases = new Map(sources.flatMap(item => [...analysisEvidenceAliases(item.ref, item.evidence.evidence_items ?? [])]));
        const currentRef = aliases.get(input.current_ref) ?? input.current_ref;
        const baseRef = aliases.get(input.base_ref) ?? input.base_ref;
        const checkRef = input.check_ref && (aliases.get(input.check_ref) ?? input.check_ref);
        const requested = checkRef ? [currentRef, baseRef, checkRef] : [currentRef, baseRef];
        const selected = requested.flatMap(ref => {
          const source = sources.find(item => item.evidence.evidence_items?.some(atom => atom.ref === ref));
          return source ? [source] : [];
        });
        const conversationId = await request.commands.getConversationId();
        const atoms = sources.flatMap(item => item.evidence.evidence_items ?? []);
        inputs = {
          current: factConditions(atoms.find(atom => atom.ref === currentRef)),
          base: factConditions(atoms.find(atom => atom.ref === baseRef)),
          ...(checkRef ? {check: factConditions(atoms.find(atom => atom.ref === checkRef))} : {}),
        };
        const payload = {conversation_id: conversationId, run_refs: [...new Set(selected.map(item => item.evidence.run_ref))],
          current_ref: currentRef, base_ref: baseRef,
          ...(input.operation && input.operation !== "compare" ? {operation: input.operation} : {}),
          ...(checkRef ? {check_ref: checkRef} : {}),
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
        if (!conversationId || selected.length !== requested.length)
          throw new BackendApiError(422, "计算只接受本轮已查或回读的原值引用，不附加展示格式。已有的排名统计直接在 body 使用对应排名行给出的引用，未签发的统计量不能自行填入。", "ANALYSIS_CALCULATION_SOURCE");
        // 同轮相同有序输入只保留一个签发结果。复用提示不生成新证据，正式报告仍会重验来源。
        const previousSuccess = evidence.find((item): item is {ref: string; evidence: InquiryCalculation} =>
          isInquiryCalculation(item.evidence) && item.evidence.execution_turn_id === request.operationId &&
          item.evidence.calculation_key === calculationKey);
        const result = previousSuccess?.evidence ?? await request.backend.analysisCalculate(
          {...payload, conversation_id: conversationId}, calculationKey, {signal: context.abortSignal});
        if (!isInquiryCalculation(result) || (input.operation && input.operation !== "compare"
          && !matchesAmountRequest(result, input.operation, requested, payload.run_refs)))
          throw new Error("INVALID_CALCULATION_RECEIPT");
        const evidenceRef = previousSuccess?.ref ?? `e${evidence.length + 1}`;
        const outputRefs = new Map([...analysisEvidenceAliases(evidenceRef, result.evidence_items)].map(([alias, ref]) => [ref, alias]));
        const view = {status: result.status, inputs: Object.fromEntries(Object.entries(result.inputs).map(([name, fact]) =>
          [name, Object.fromEntries(["metric_name", "org_name", "date", "value", "unit", "display"].map(field => [field, fact[field]]))])),
        calculations: result.evidence_items.map(atom => {
          const ref = outputRefs.get(atom.ref);
          return {ref, name: atom.name, display: atom.display, formula: atom.formula, ...calculationUsage(atom, ref)};
        }), limitations: result.limitations,
        ...(previousSuccess ? {reused: true, notice: "本轮相同运算已有结果，直接引用；不同结论请核对运算和输入顺序。"} : {})};
        return {content: [{type: "text", text: JSON.stringify(view)}],
          details: previousSuccess
            ? {kind: "inquiry_calculation_reuse", status: "succeeded", no_new_evidence: true,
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
