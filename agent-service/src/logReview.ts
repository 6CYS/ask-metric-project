import type { Entry } from "@earendil-works/pi-agent-core";
import { diagnosticTextSafe } from "./diagnosticEvidence.js";
import { internalChannel, publicTextProblem, toolProtocol } from "./runtime/delivery.js";
import type { ProjectedMessage } from "./sessionProjection.js";
import type { LogSession } from "./queryLogs.js";
import {
  EvaluationError,
  evaluationHash,
  evaluationRecord,
  evaluationText,
} from "./evaluation/store.js";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 原问和人工录入可以描述用户自己的计划，只检查内部通道、工具协议和敏感内容。
// 旧日志沿用原有改写片段脱敏规则，不能用它拦截本轮的公开回答。
export function safeFragment(
  raw: unknown,
  limit: number,
  source: "revision" | "regression",
  verifiedAmount?: (source: string, offset: number, digits: string) => boolean,
): string | undefined {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.length > limit ||
    (source === "revision"
      ? publicTextProblem(raw) || /(?:让我|我(?:应该|需要)(?:先)?)(?:构造|调用|规划|提交|回答待确认|重新考虑)/u.test(raw)
      : internalChannel.test(raw) || toolProtocol.test(raw)) ||
    /(?:系统提示词|思维链|隐式推理|隐藏思考|内部推理|system[_ ]?prompt|chain.of.thought|reasoning_content|<\/?thinking|密钥|口令|私钥|密码|令牌|(?:cookie|token|api[_-]?key|password|passwd|secret|authorization)["']?\s*(?:[=:：]|是|为|\s+)|-----BEGIN)/iu.test(
      raw,
    )
  )
    return;
  return diagnosticTextSafe(raw.trim())
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu, "〔邮箱〕")
    .replace(/(?:\d[ -]?){10,}\d[Xx]?/gu, (digits: string, offset: number, text: string) =>
      verifiedAmount?.(text, offset, digits) ? digits : "〔号码〕",
    )
    .replace(
      /(?:姓名|客户名|联系人|身份证号?|卡号|手机号|账号)\s*[:：=]?\s*[^\s，；。]+/gu,
      "〔个人信息〕",
    );
}

export type RevisionNote = { before: string; after: string; reason: string };
// 只从已授权的终稿回执，按原生条目和调用双重身份回查。绝不读取助手消息的草稿、推理或工具入参。
export function deliveryRevisions(raw: Entry[], visible: ProjectedMessage[]): RevisionNote[] {
  const reversed = [...visible].reverse();
  const final = reversed.find((m) => m.role === "assistant" && !!m.text.trim());
  const tool = reversed.find((m) => m.role === "tool");
  if (
    final?.role !== "assistant" ||
    final.error ||
    tool?.role !== "tool" ||
    tool.is_error ||
    !tool.tool_call_id ||
    !object(tool.details) ||
    tool.details.kind !== "business_report" ||
    tool.details.status !== "succeeded" ||
    tool.details.answer_policy !== "verified_report_v1" ||
    tool.details.public_answer !== final.text ||
    !object(tool.details.report)
  )
    return [];
  const entry = raw.find((e) => e.id === tool.entry_id);
  if (
    entry?.type !== "message" ||
    entry.message.role !== "toolResult" ||
    entry.message.isError ||
    entry.message.toolCallId !== tool.tool_call_id ||
    entry.message.toolName !== tool.tool
  )
    return [];
  const data: unknown = entry.message.details;
  if (
    !object(data) ||
    data.kind !== "business_report" ||
    data.status !== "succeeded" ||
    data.public_answer !== final.text ||
    !object(data.report) ||
    !Array.isArray(data.report.revision_notes)
  )
    return [];
  return data.report.revision_notes.slice(0, 8).flatMap((row: unknown) => {
    if (!object(row)) return [];
    const before = safeFragment(row.before, 160, "revision"),
      after = safeFragment(row.after, 160, "revision"),
      reason = safeFragment(row.reason, 240, "revision");
    return before && after && reason ? [{ before, after, reason }] : [];
  });
}

export function regressionPreview(session: LogSession, roundId: string) {
  const end = session.rounds.findIndex((r) => r.id === roundId);
  if (session.legacy || end < 0 || end >= 100)
    throw new EvaluationError(400, "REGRESSION_CONTEXT_INVALID", "仅支持原生会话前 100 轮");
  const questions = session.rounds.slice(0, end + 1).map((round) => {
    const question = safeFragment(round.question, 4000, "regression");
    if (round.structured_input)
      throw new EvaluationError(
        409,
        "REGRESSION_STRUCTURED_INPUT",
        "包含选项点击，纯文本无法还原，请在测评中心手工整理问题",
      );
    if (
      !question ||
      round.access_restricted ||
      !["success", "failed", "waiting_user"].includes(round.status)
    )
      throw new EvaluationError(
        409,
        "REGRESSION_UNAVAILABLE",
        "存在受限、未完成或无法脱敏的前文，不能加入回归集",
      );
    return question;
  });
  return { questions, fingerprint: evaluationHash(questions) };
}
export function regressionName(input: unknown) {
  const name = evaluationText(input, "回归集名称", 120);
  if (safeFragment(name, 120, "regression") !== name)
    throw new EvaluationError(400, "REGRESSION_NAME_INVALID", "请移除名称中的敏感内容");
  return name;
}
export function regressionGroup(preview: ReturnType<typeof regressionPreview>, raw: unknown) {
  const body = evaluationRecord(raw);
  if (body.fingerprint !== preview.fingerprint)
    throw new EvaluationError(409, "REGRESSION_CHANGED", "日志已变化，请重新检查脱敏题目");
  const start = body.start;
  if (
    typeof start !== "number" ||
    !Number.isInteger(start) ||
    start < 0 ||
    start >= preview.questions.length
  )
    throw new EvaluationError(400, "REGRESSION_RANGE_INVALID", "请选择连续前文的起始轮次");
  const questions = preview.questions.slice(start);
  const id = "log-" + evaluationHash(questions).slice(0, 24);
  const expected = evaluationText(body.expected, "期望", 8000, true);
  if (expected && safeFragment(expected, 8000, "regression") !== expected)
    throw new EvaluationError(400, "REGRESSION_EXPECTED_INVALID", "请移除期望中的敏感内容");
  return {
    id,
    name: "日志回归｜未分级｜" + (questions.length > 1 ? "多轮追问" : "单轮问题"),
    turns: questions.map((question, i) => ({
      id: id + "-" + (i + 1),
      question,
      expected: i === questions.length - 1 ? expected : "",
    })),
  };
}
