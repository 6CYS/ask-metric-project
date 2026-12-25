import { BackendApiError } from "../backendClient.js";
import type { AgentServiceConfig } from "../config.js";
import type { ProjectedMessage } from "../sessionProjection.js";
import type {
  EvaluationJudgment,
  EvaluationRun,
  EvaluationTurn,
  SessionEvaluationClient,
} from "./types.js";

export type TurnJudge = (input: {
  config: AgentServiceConfig;
  turn: EvaluationTurn;
  messages: ProjectedMessage[];
  history: { question: string; messages: ProjectedMessage[]; started_at?: string | null }[];
  signal: AbortSignal;
}) => Promise<EvaluationJudgment>;

// 列表、停止与复核回执只提供统计信息。具体理由随当前令牌重新授权的会话详情返回。
export function scoreSummary(turn: EvaluationTurn): EvaluationTurn {
  if (!turn.ai_score) return turn;
  return { ...turn, ai_score: { ...turn.ai_score, reason: "" } };
}

export function runSummary(run: EvaluationRun): EvaluationRun {
  return { ...run, turns: run.turns.map(scoreSummary) };
}

// 历史接口可能成功返回已脱敏的占位消息。前文任一轮受限，就不能重发模型或展示旧评语。
export async function readScoringContext(
  client: SessionEvaluationClient,
  token: string,
  run: EvaluationRun,
  turn: EvaluationTurn,
  signal: AbortSignal,
) {
  const prefix = run.turns
    .slice(0, run.turns.indexOf(turn) + 1)
    .filter((row) => row.group_id === turn.group_id);
  const ids = prefix.flatMap((row) =>
    row.status === "completed" && row.session_id === turn.session_id && row.result?.user_entry_id
      ? [row.result.user_entry_id]
      : [],
  );
  if (
    !client.readTurns ||
    !turn.session_id ||
    ids.length !== prefix.length ||
    new Set(ids).size !== ids.length
  )
    return;
  const rounds = await client.readTurns(token, turn.session_id, ids, signal);
  if (
    rounds.length !== prefix.length ||
    rounds.some((messages, i) => messages[0]?.role !== "user" || messages[0].entry_id !== ids[i])
  )
    return;
  // 失效引用和真实撤权都要隐藏旧评语。只有明确的范围失效可以继续后续独立题组。
  const redactions = rounds.flat().flatMap((message) => {
    if (message.role !== "tool") return [];
    const details = message.details;
    if (
      !details ||
      typeof details !== "object" ||
      !("history_redacted" in details) ||
      details.history_redacted !== true
    )
      return [];
    return ["error_code" in details ? details.error_code : undefined];
  });
  const denied = redactions.some((code) => code !== "HISTORY_SCOPE_UNAVAILABLE");
  const authorized =
    redactions.length === 0 &&
    rounds.every((round) => {
      const final = round.at(-1);
      const receipts = round.filter((message) => message.role === "tool");
      const last = receipts.at(-1);
      if (
        final?.role !== "assistant" ||
        final.error ||
        !final.text.trim() ||
        !last ||
        last.is_error ||
        !last.details ||
        typeof last.details !== "object" ||
        !("kind" in last.details) ||
        !["business_report", "conversation_reply"].includes(String(last.details.kind))
      )
        return false;
      return true;
    });
  const messages = rounds.at(-1);
  if (!messages) return;
  const history = prefix.slice(0, -1).map((row, i) => ({
    question: row.question,
    started_at: row.started_at,
    messages: rounds[i] ?? [],
  }));
  return { authorized, denied, messages, history };
}

export async function scoreTurn(
  client: SessionEvaluationClient,
  judge: TurnJudge,
  config: AgentServiceConfig,
  token: string,
  run: EvaluationRun,
  turn: EvaluationTurn,
  cancel: AbortSignal,
): Promise<EvaluationJudgment> {
  const pending = (reason: string): EvaluationJudgment => ({
    score: null,
    reason,
    updated_at: new Date().toISOString(),
    model: config.evaluationJudgeModel || config.model.name,
  });
  if (!turn.expected.trim() && !turn.criteria?.trim())
    return pending("未设置预期结果或评分标准，请人工复核。");
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(45_000)]);
  try {
    signal.throwIfAborted();
    const context = await readScoringContext(client, token, run, turn, signal);
    if (!context) return pending("缺少完整会话依据，请人工复核。");
    if (context.denied)
      throw new BackendApiError(403, "当前无权使用完整测评依据", "HISTORY_PERMISSION_DENIED");
    if (!context.authorized) return pending("缺少完整交付依据，请人工复核。");
    const { messages, history } = context;
    signal.throwIfAborted();
    return await judge({ config, turn, messages, history, signal });
  } catch (error) {
    if (error instanceof BackendApiError && (error.status === 401 || error.status === 403))
      throw error;
    return pending(
      signal.aborted ? "评分已停止或超时，可单独重评。" : "评分暂不可用，可单独重评。",
    );
  }
}
