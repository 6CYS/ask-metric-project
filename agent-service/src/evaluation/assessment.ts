import {
  EvaluationError,
  evaluationIdentity,
  evaluationRecord,
  evaluationText,
  executionMode,
} from "./store.js";
import type {
  EvaluationDataset,
  EvaluationReview,
  EvaluationScorecard,
  RunInput,
} from "./types.js";

function invalid(detail: string): never {
  throw new EvaluationError(400, "EVALUATION_INPUT_INVALID", detail);
}

export function runOptions(body: Record<string, unknown>): Partial<RunInput> {
  const options: Partial<RunInput> = {};
  if (body.source_run_id !== undefined)
    options.source_run_id = evaluationIdentity(body.source_run_id);
  if (body.turn_ids !== undefined) {
    if (!Array.isArray(body.turn_ids) || !body.turn_ids.length || body.turn_ids.length > 100)
      invalid("选题范围应为 1 到 100 轮");
    options.turn_ids = body.turn_ids.map(evaluationIdentity);
  }
  if (body.pricing !== undefined) {
    const price = evaluationRecord(body.pricing);
    const rate = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1e9
        ? v
        : invalid("请核对每百万 Token 的有效单价");
    options.pricing = {
      input: rate(price.input),
      output: rate(price.output),
      source: evaluationText(price.source, "计价依据", 160),
    };
  }
  return options;
}

// 服务端只接受题号，从当前账号的原始题集或冻结批次恢复题目和组内前文。
export function selectDataset(dataset: EvaluationDataset, ids?: string[]): EvaluationDataset {
  // 回放旧快照时可能没有显式用途。只按服务端的冻结内容判断，不接受发起请求覆盖。
  if (executionMode(dataset.execution_mode, dataset.name, dataset.description) === "offline")
    invalid("离线演练题不能发起真实问数");
  const remaining = ids ? new Set(ids) : undefined;
  const groups = dataset.groups.flatMap((group) => {
    let end = group.turns.length;
    if (remaining) {
      end = 0;
      for (const [index, turn] of group.turns.entries())
        if (remaining.delete(turn.id)) end = index + 1;
    }
    if (!end) return [];
    if (executionMode(group.execution_mode, group.name) === "offline")
      invalid("离线演练题不能发起真实问数");
    return [{ ...group, turns: group.turns.slice(0, end) }];
  });
  if (remaining?.size || !groups.length) invalid("选择的问题不属于该版本，请重新核对");
  return { ...dataset, groups };
}

const vetoes = new Set(["amount", "organization", "period", "permission", "unsupported"]);
export function reviewScorecard(
  raw: unknown,
  verdict: EvaluationReview["verdict"],
): Pick<EvaluationReview, "scorecard"> {
  // 历史结论只读兼容。新通过结论须完成评分，待复核可保存未评项。
  if (raw === undefined && verdict !== "passed") return {};
  if (raw === undefined) invalid("业务通过前请完成适用项评分");
  const body = evaluationRecord(raw);
  const points = evaluationRecord(body.scores);
  const quality = evaluationRecord(body.quality);
  const score = (key: string, max: number) => {
    const value = points[key];
    if (value === null || value === "na") return value;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max)
      return value;
    return invalid("维度得分超出范围或缺少评分项");
  };
  const check = (key: string): "yes" | "no" | "na" | null => {
    const value = quality[key];
    if (value === null || value === "yes" || value === "no" || value === "na") return value;
    return invalid("质量复核选项无效");
  };
  if (!Array.isArray(body.vetoes) || body.vetoes.length > vetoes.size) invalid("否决项无效");
  const card: EvaluationScorecard = {
    scores: {
      data: score("data", 30),
      definition: score("definition", 20),
      coverage: score("coverage", 15),
      analysis: score("analysis", 15),
      clarity: score("clarity", 10),
      chart: score("chart", 5),
      performance: score("performance", 5),
    },
    quality: {
      compared: check("compared"),
      explained: check("explained"),
      mechanical: check("mechanical"),
      unsupported: check("unsupported"),
      repeated: check("repeated"),
      residual: check("residual"),
      chartProvided: check("chartProvided"),
      chartPlacement: check("chartPlacement"),
      chartScope: check("chartScope"),
      noRequery: check("noRequery"),
      receipt: check("receipt"),
      revision: check("revision"),
      page: check("page"),
    },
    vetoes: body.vetoes.map((key: unknown) =>
      typeof key === "string" && vetoes.has(key) ? key : invalid("否决项无效"),
    ),
  };
  if (card.vetoes.length && verdict !== "failed") invalid("触发否决项必须判为业务未通过");
  if (verdict === "passed") {
    const scores = Object.values(card.scores);
    const q = card.quality;
    const core = [card.scores.data, card.scores.definition, card.scores.coverage];
    if (!core.some((v) => typeof v === "number") || core.includes(0) || q.receipt !== "yes")
      invalid("通过前请核对真实回执，至少评一项核心业务维度且适用核心项不得为零");
    if (
      q.mechanical === "yes" ||
      q.repeated === "yes" ||
      q.unsupported === "yes" ||
      [
        q.compared,
        q.explained,
        q.residual,
        q.chartProvided,
        q.chartPlacement,
        q.chartScope,
        q.noRequery,
        q.receipt,
        q.revision,
        q.page,
      ].includes("no")
    )
      invalid("存在未满足的复核项，请核实评分与结论");
    if (
      scores.includes(null) ||
      !scores.some((v) => typeof v === "number" && v > 0) ||
      Object.values(card.quality).includes(null)
    )
      invalid("业务通过前请完成适用项评分与质量复核");
  }
  return { scorecard: card };
}
