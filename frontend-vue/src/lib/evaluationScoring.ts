import type {
  EvaluationReview,
  EvaluationRun,
  EvaluationScorecard,
  EvaluationTurn,
} from "../types/evaluation"

export const dimensions = [
  ["data", "数据及计算准确性", 30],
  ["definition", "业务口径", 20],
  ["coverage", "需求答全", 15],
  ["analysis", "分析深度与证据", 15],
  ["clarity", "表达可读性", 10],
  ["chart", "图表合理性", 5],
  ["performance", "性能与交互", 5],
] as const
export const checks = [
  [
    "回答质量",
    [
      ["compared", "真正比较对象"],
      ["explained", "解释变化"],
      ["residual", "交代归因差额"],
      ["mechanical", "机械罗列"],
      ["repeated", "重复说明"],
      ["unsupported", "存在无依据结论"],
    ],
  ],
  [
    "图表",
    [
      ["chartProvided", "分析场景主动配图"],
      ["chartPlacement", "图随相关段落"],
      ["chartScope", "同源、同单位、同口径"],
      ["noRequery", "未重复查数"],
    ],
  ],
  [
    "交付过程",
    [
      ["receipt", "核对真实回执"],
      ["revision", "核对草稿、改写和原因"],
      ["page", "核对页面终稿"],
    ],
  ],
] as const
export const vetoes = [
  ["amount", "错金额"],
  ["organization", "错机构"],
  ["period", "错期间"],
  ["permission", "越权"],
  ["unsupported", "重大结论无依据"],
] as const

export function blankCard(): EvaluationScorecard {
  return {
    scores: {
      data: null,
      definition: null,
      coverage: null,
      analysis: null,
      clarity: null,
      chart: null,
      performance: null,
    },
    quality: {
      compared: null,
      explained: null,
      residual: null,
      mechanical: null,
      repeated: null,
      unsupported: null,
      chartProvided: null,
      chartPlacement: null,
      chartScope: null,
      noRequery: null,
      receipt: null,
      revision: null,
      page: null,
    },
    vetoes: [],
  }
}

export function isScorecard(value: unknown): value is EvaluationScorecard {
  if (
    !value ||
    typeof value !== "object" ||
    !("scores" in value) ||
    !("quality" in value) ||
    !("vetoes" in value) ||
    !Array.isArray(value.vetoes)
  )
    return false
  const { scores, quality } = value
  if (!scores || typeof scores !== "object" || !quality || typeof quality !== "object") return false
  return (
    dimensions.every(([key, , max]) => {
      const v: unknown = Reflect.get(scores, key)
      return (
        v === null ||
        v === "na" ||
        (typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max)
      )
    }) &&
    checks.every(([, items]) =>
      items.every(([key]) => {
        const v: unknown = Reflect.get(quality, key)
        return v === null || v === "yes" || v === "no" || v === "na"
      }),
    ) &&
    value.vetoes.every((v: unknown) => vetoes.some(([id]) => id === v))
  )
}

export function sameCard(a?: EvaluationScorecard, b?: EvaluationScorecard) {
  if (!a || !b) return a === b
  return (
    dimensions.every(([key]) => a.scores[key] === b.scores[key]) &&
    checks.every(([, items]) => items.every(([key]) => a.quality[key] === b.quality[key])) &&
    vetoes.every(([id]) => a.vetoes.includes(id) === b.vetoes.includes(id))
  )
}
export function scored(card: EvaluationScorecard) {
  let sum = 0,
    weight = 0
  for (const [key, , max] of dimensions) {
    const points = card.scores[key]
    if (points === "na") continue
    if (points === null || !Number.isInteger(points) || points < 0 || points > max) return null
    sum += points
    weight += max
  }
  return weight && !Object.values(card.quality).includes(null)
    ? Math.round((1000 * sum) / weight) / 10
    : null
}
export function canPassReview(card: EvaluationScorecard) {
  const q = card.quality
  const core = [card.scores.data, card.scores.definition, card.scores.coverage]
  return (
    core.some((v) => typeof v === "number") &&
    !core.includes(0) &&
    q.receipt === "yes" &&
    !card.vetoes.length &&
    (scored(card) ?? 0) > 0 &&
    q.mechanical !== "yes" &&
    q.repeated !== "yes" &&
    q.unsupported !== "yes" &&
    ![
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
}
export function reviewVerdict(turn?: EvaluationTurn | null) {
  if (!turn || turn.status !== "completed" || !turn.review) return
  const { verdict, scorecard } = turn.review
  if (!scorecard) return verdict
  if (scorecard.vetoes.length) return "failed"
  return verdict === "passed" && !canPassReview(scorecard) ? "needs_review" : verdict
}
export function confirmedScore(turn?: EvaluationTurn | null) {
  const verdict = reviewVerdict(turn)
  const card = turn?.review?.scorecard
  return card && (verdict === "passed" || verdict === "failed") ? scored(card) : null
}
// 人工选择待复核同样是有效决定，不能回落到之前的自动评分。
export function effectiveScore(turn: EvaluationTurn): 0 | 0.5 | 1 | null {
  if (turn.status !== "completed") return null
  if (!turn.review) return turn.ai_score?.score ?? null
  switch (reviewVerdict(turn)) {
    case "passed":
      return 1
    case "partial":
      return 0.5
    case "failed":
      return 0
    default:
      return null
  }
}

export function scoreText(turn?: EvaluationTurn | null) {
  if (!turn || turn.status !== "completed") return "—"
  const score = effectiveScore(turn)
  if (score === null) return turn.review ? "人工待复核" : "未评分 · 待复核"
  return (turn.review ? "人工" : "AI") + " · " + score + " 分"
}

export function rateText(rate: number | null) {
  return rate === null ? "—" : Number((rate * 100).toFixed(1)) + "%"
}

export function scoreDetails(review: EvaluationReview) {
  const card = review.scorecard
  if (!card) return review.simple ? [] : ["历史复核未记录分项评分"]
  return [
    dimensions
      .map(
        ([key, name, max]) =>
          name +
          " " +
          (card.scores[key] === "na"
            ? "不适用"
            : card.scores[key] === null
              ? "未评"
              : card.scores[key] + "/" + max),
      )
      .join(" · "),
    ...checks.map(
      ([name, items]) =>
        name +
        " · " +
        items
          .map(
            ([key, label]) =>
              label +
              " " +
              ({ yes: "是", no: "否", na: "不适用", "": "未评" }[card.quality[key] ?? ""] ??
                "未评"),
          )
          .join("，"),
    ),
    ...vetoes.filter(([key]) => card.vetoes.includes(key)).map(([, name]) => "否决 · " + name),
  ]
}

export function runConsumption(run: EvaluationRun, only?: EvaluationTurn) {
  const turns = only ? [only] : run.turns
  let input = 0,
    output = 0,
    count = 0,
    total = 0,
    elapsed = 0,
    timed = 0
  for (const turn of turns) {
    const result = turn.result
    const usage = result?.status !== "running" ? result?.usage : undefined
    if (
      usage &&
      !usage.usage_unknown_calls &&
      usage.input_tokens !== null &&
      usage.output_tokens !== null &&
      usage.total_tokens !== null
    ) {
      input += usage.input_tokens
      output += usage.output_tokens
      total += usage.total_tokens
      count++
    }
    if (turn.started_at && turn.finished_at) {
      const ms = Date.parse(turn.finished_at) - Date.parse(turn.started_at)
      if (ms >= 0) {
        elapsed += ms
        timed++
      }
    }
  }
  const ids = only ? [only.id] : run.dataset.groups.flatMap((g) => g.turns.map((t) => t.id))
  const expected = ids.length
  const actual = new Set(turns.map((t) => t.id))
  const aligned =
    expected === turns.length && actual.size === expected && ids.every((id) => actual.has(id))
  const full = aligned && count === expected && count > 0
  const p = run.pricing
  const cost = full && p ? (input * p.input + output * p.output) / 1e6 : null
  return {
    tokens: !aligned
      ? "未知（轮次不匹配）"
      : count
        ? total.toLocaleString("zh-CN") + (full ? "" : "（仅 " + count + "/" + expected + " 轮）")
        : "未记录",
    duration: !aligned
      ? "未知（轮次不匹配）"
      : timed
        ? (elapsed / 1000).toFixed(1) +
          " 秒" +
          (timed === expected ? "" : "（仅 " + timed + " 轮）")
        : "未记录",
    cost:
      cost === null
        ? !p
          ? "未知（无计价依据）"
          : "未知（用量不完整）"
        : "约 ¥" + cost.toLocaleString("zh-CN", { maximumSignificantDigits: 6 }),
  }
}
