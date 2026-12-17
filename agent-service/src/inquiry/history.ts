import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { businessEvidences } from "../answerEvidence.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { safeWorkingHistory } from "../semantic-task/contextMemory.js";
import { preparePreviousAnswerReferences } from "./comparisonConclusions.js";
import { sourceConditions } from "./sourceConditions.js";
import { inquiryCatalogView } from "./view.js";
import { inquiryTargetFromMessage } from "./target.js";
import { inquiryPermissionDenied } from "./authorization.js";
import { authenticationFailure } from "../runtime/authentication.js";
import { clarificationFields, type ClarificationField } from "./clarification.js";
import { CONVERSATION_REPLY } from "../tools/turnContract.js";
import { normalizeInputEvidence, organizationInputMembers } from "../business-context/inputEvidence.js";
import type { OrgCatalog } from "../business-context/orgCatalog.js";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const MAX_HISTORY_TURNS = 3;
const MAX_EARLIER_QUESTIONS = 8;
const MAX_QUESTION_LENGTH = 240;
const MAX_ORGANIZATIONS_PER_QUESTION = 8;
const MAX_SOURCES_PER_TURN = 16;
const MAX_ANSWER_LENGTH = 6000;
const MAX_RELATED_RELATIONS = 8;
const MAX_RELATED_METRICS = 24;
const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(record) : []);
function turns(messages: readonly AgentMessage[]): AgentMessage[][] {
  const output: AgentMessage[][] = [];
  for (const message of messages) {
    if (message.role === "user") output.push([]);
    output.at(-1)?.push(message);
  }
  return output;
}

type UserMessage = Extract<AgentMessage, { role: "user" }>;

function userQuestionText(user: UserMessage) {
  return typeof user.content === "string"
    ? user.content
    : user.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

export function userQuestionPreview(user: UserMessage, prefix = "") {
  const chars = [...(prefix + userQuestionText(user))];
  return {
    preview: chars.slice(0, MAX_QUESTION_LENGTH).join(""),
    truncated: chars.length > MAX_QUESTION_LENGTH,
  };
}

/** 只定位移出窗口的原问。保留首问和最近移出的几问，轮次按原分支编号。 */
export function earlierInquiryQuestions(
  messages: readonly AgentMessage[],
  visiblePriorTurns = MAX_HISTORY_TURNS,
  catalog?: OrgCatalog,
) {
  const users = messages.filter((message) => message.role === "user");
  const prior = users.length - 1;
  if (prior <= MAX_HISTORY_TURNS) return undefined;
  const count = prior - visiblePriorTurns;
  if (count <= 0) return undefined;
  const questions = users.slice(0, count).flatMap((user, index) =>
    index === 0 || index >= count - MAX_EARLIER_QUESTIONS + 1
      ? [{ turn: index + 1, ...userQuestionPreview(user) }]
      : [],
  );
  const scopes: { turn: number; names: string[] }[] = [];
  if (catalog?.items.length) {
    const authorized = new Map(catalog.items.map((item) => [item.code, item.name]));
    const grouped = turns(messages);
    // 按同一条分支的真实轮次排列原问与后续声明。窗口中的第一条可能已经是改口。
    const indexed = questions.map(({ turn }) => turn);
    for (let turn = count + 1; turn <= prior; turn++) indexed.push(turn);
    for (const turn of indexed) {
      const records = grouped[turn - 1] ?? [];
      const user = users[turn - 1];
      if (!user) continue;
      const receipts = records.filter((message) => message.role === "toolResult");
      if (
        receipts.some(
          (item) => authenticationFailure(item.details) || inquiryPermissionDenied(item.details),
        )
      )
        continue;
      // 仅提示对应原问已声明的机构。历史快照中的名称、别名及部分名单均不能代替当前授权目录。
      const receipt = receipts
        .reverse()
        .find(
          (item) =>
            !item.isError &&
            record(item.details) &&
            item.details.inquiry_target_snapshot &&
            item.details.inquiry_scope_role !== "reference" &&
            ["metric_query", "topic_query"].includes(item.toolName),
        );
      const snapshot = receipt && inquiryTargetFromMessage(receipt);
      if (!snapshot || snapshot.sourceQuestion !== userQuestionText(user)) continue;
      const { codes, scope, unresolved_names } = snapshot.organizations;
      if (
        scope ||
        unresolved_names?.length ||
        !codes.length ||
        codes.length > MAX_ORGANIZATIONS_PER_QUESTION
      )
        continue;
      const names = codes.map((code) => authorized.get(code));
      if (names.every((name): name is string => !!name)) scopes.push({ turn, names });
    }
  }
  return {
    prior_turns: prior,
    omitted: count - questions.length,
    questions,
    ...(scopes.length ? { scopes } : {}),
  };
}

/** 名单用于恢复目标条件。最近来源即使日期、指标相同，也可能已经换过机构。 */
export function organizationHistory(index: ReturnType<typeof earlierInquiryQuestions>) {
  if (!index?.scopes?.length) return "";
  const initial = index.scopes.find(({ turn }) => turn === 1);
  const later = index.scopes.filter(({ turn }) => turn > 1);
  const latest = later.at(-1);
  const added = latest?.names.filter(name => !initial?.names.includes(name)) ?? [];
  const removed = initial?.names.filter(name => !latest?.names.includes(name)) ?? [];
  // 只有授权名单确实变过，才把恢复动作与最近一次查询区分开。由模型判断用户所指轮次。
  const difference = initial && latest && (added.length || removed.length)
    ? "\n从首轮到第" + latest.turn + "轮的机构变化：" + JSON.stringify({added, removed}) +
      "。仅当恢复首轮机构时，使用 metric_query，target_change.mode=update，organizations=" +
      JSON.stringify({mode: "replace", scope: "named", names: initial.names}) +
      "。第" + latest.turn + "轮声明的是变更后名单，不能用 analysis_read 代替恢复。"
    : "";
  return (
    (initial ? "\n【首轮原始机构名单】" + JSON.stringify(initial) : "") +
    (later.length ? "\n【后续各轮声明的机构】" + JSON.stringify(later) : "") +
    "\n仅在用户要求恢复历史机构时使用。按所指轮次替换名单，保留未改变的指标和期间。" +
    (difference || "机构变更后用 metric_query 重新取数。")
  );
}

/** 只承接紧邻一轮已获授权并已交付的缺项。旧回执用同一调用的结构化参数，不反解析正文。 */
export function pendingClarification(previous: readonly AgentMessage[]): ClarificationField[] {
  const receipt = [...previous].reverse().find((message) => message.role === "toolResult");
  if (!receipt || receipt.isError || receipt.toolName !== CONVERSATION_REPLY ||
      !record(receipt.details) || receipt.details.kind !== "conversation_reply" ||
      receipt.details.status !== "answered") return [];
  const call = previous.flatMap((message) => message.role === "assistant" ? message.content : [])
    .find((block) => block.type === "toolCall" && block.id === receipt.toolCallId &&
      block.name === receipt.toolName);
  const params = receipt.details.reply_type === undefined && call?.type === "toolCall"
    ? call.arguments : receipt.details;
  const missing: unknown = params.missing;
  if (params.reply_type !== "clarification" || !Array.isArray(missing) || missing.length > 4 ||
      !missing.every((field): field is ClarificationField =>
        typeof field === "string" && Object.hasOwn(clarificationFields, field))) return [];
  return [...new Set(missing)];
}

/** 只有整条输入是目录内的机构清单才消费一个缺项。包含日期、改口或新任务的输入继续按本轮语义处理。 */
export function remainingClarification(
  missing: ClarificationField[],
  input: string,
  catalog: OrgCatalog | undefined,
): ClarificationField[] {
  if (!missing.includes("organization") || missing.length < 2 || !catalog?.items.length) return [];
  const members = organizationInputMembers(normalizeInputEvidence(input).replace(/[。.!?]+$/u, ""));
  let ambiguous = false;
  for (const member of members) {
    if (!member) return [];
    const matches = catalog.items.filter((item) =>
      [item.name, ...item.aliases].some((term) => normalizeInputEvidence(term) === member));
    if (!matches.length) return [];
    ambiguous ||= matches.length > 1;
  }
  return ambiguous ? missing : missing.filter((field) => field !== "organization");
}

function historicalAnswer(messages: AgentMessage[]): string {
  if (
    messages.some(
      (message) =>
        message.role === "toolResult" &&
        message.details === undefined &&
        message.content.some(
          (block) => block.type === "text" && block.text === "历史来源当前不可访问。",
        ),
    )
  )
    return "此轮历史证据当前不可访问，不能据此复述数值或继承条件。";
  for (const message of [...messages].reverse()) {
    if (message.role === "toolResult" && !message.isError && record(message.details)) {
      const details = message.details;
      if (
        details.kind === "conversation_reply" &&
        details.status === "answered" &&
        text(details.answer)
      )
        return text(details.answer);
      if (
        details.kind === "runtime_delivery" &&
        details.status === "delivered" &&
        text(details.public_answer)
      )
        return text(details.public_answer);
      const answers = businessEvidences(details).filter(
        (source) => source.status === "succeeded" && text(source.public_answer),
      );
      if (answers.length) return answers.map((source) => source.public_answer).join("\n\n");
    }
  }
  return "上一轮未完成可交付的回答。";
}

/** 只投影同轮已查询对象的目录邻居；原引用由执行入口从授权原生回执恢复。 */
function relatedCatalog(messages: AgentMessage[], sources: Row[]): unknown {
  const queried = new Set(
    sources.flatMap((source) => rows(source.metrics).map((metric) => text(metric.code))),
  );
  if (!queried.size) return undefined;
  const metrics = new Map<string, Row>(),
    relations = new Map<string, Row>();
  let hasMore = false;
  for (const message of [...messages].reverse()) {
    if (
      message.role !== "toolResult" ||
      message.isError ||
      !record(message.details) ||
      message.details.kind !== "analysis_catalog" ||
      message.details.status !== "succeeded"
    )
      continue;
    const bindings = record(message.details.binding_map) ? message.details.binding_map : {};
    const registered = new Map(
      rows(message.details.candidate_map)
        .filter((item) => item.match_type !== "semantic")
        .map((item) => [text(item.code), text(item.binding_ref)]),
    );
    for (const block of message.content) {
      if (block.type !== "text") continue;
      let payload: unknown;
      try {
        payload = JSON.parse(block.text);
      } catch {
        continue;
      }
      const view = inquiryCatalogView(payload);
      if (!record(view)) continue;
      const pages = Array.isArray(view.results) ? rows(view.results) : [view];
      // 正文描述已通过目录视图筛选；内部 candidate_map 仅校验原引用，不直接发送。
      const candidates = new Map(
        [...rows(view.items), ...pages.flatMap((page) => rows(page.related_metrics))]
          .filter((item) => {
            const code = text(item.code),
              ref = text(item.binding_ref),
              signed = text(bindings[ref]);
            return (
              item.match_type !== "semantic" &&
              registered.get(code) === ref &&
              signed &&
              signed === bindings[`code:${code}`]
            );
          })
          .map((item) => [text(item.code), item]),
      );
      for (const page of pages) {
        for (const relation of rows(page.relations)) {
          if (!text(relation.id) || !Array.isArray(relation.children)) continue;
          const members = [text(relation.parent), ...relation.children.map(text)];
          if (
            !members.some((code) => queried.has(code)) ||
            members.some((code) => !code || !candidates.has(code))
          )
            continue;
          hasMore ||= page.has_more_relations === true;
          if (relations.has(text(relation.id))) continue;
          const additional = members.filter((code) => !metrics.has(code));
          if (
            relations.size >= MAX_RELATED_RELATIONS ||
            metrics.size + additional.length > MAX_RELATED_METRICS
          ) {
            hasMore = true;
            continue;
          }
          relations.set(text(relation.id), relation);
          for (const code of members) {
            const descriptor = candidates.get(code);
            // 短引用只在原轮次有效。正式编码已核对原签名，由当前轮按编码解析。
            if (descriptor) metrics.set(code, {...descriptor, binding_ref: code});
          }
        }
      }
    }
  }
  if (!relations.size) return undefined;
  return inquiryCatalogView({
    items: [...metrics.values()],
    relations: [...relations.values()],
    has_more_relations: hasMore,
    notice:
      "以下仅为已查询指标的一跳目录导航，不是已查询事实或完整组成证明；按本轮目标选择引用取数。",
  });
}

function currentInquiryTargetForHistory(messages: AgentMessage[]) {
  for (const message of [...messages].reverse()) {
    const accepted = inquiryTargetFromMessage(message);
    if (accepted) return accepted;
  }
  return undefined;
}

function compactTurn(messages: AgentMessage[]): { messages: AgentMessage[]; reference?: Row } {
  const user = messages[0],
    assistant = [...messages].reverse().find((message) => message.role === "assistant");
  if (!user || !assistant || assistant.role !== "assistant")
    return { messages: user ? [user] : [] };
  const seen = new Set<string>();
  const sources = messages
    .flatMap((message) =>
      message.role === "toolResult" && !message.isError
        ? businessEvidences(message.details).map((source) => ({ source, message }))
        : [],
    )
    .filter(({ source }) => source.status === "succeeded")
    .flatMap(({ source, message }) => {
      if (source.kind === "business_report") return [];
      const context = sourceConditions(source, message)?.reference;
      if (!context) return [];
      const id = String(context.run_ref ?? context.task_id);
      if (seen.has(id)) return [];
      seen.add(id);
      return [context];
    });
  const details = messages.flatMap(message =>
    message.role === "toolResult" && record(message.details) ? [message.details] : []);
  const accepted = currentInquiryTargetForHistory(messages);
  const report = [...details].reverse().find(item => item.kind === "business_report" && item.status === "succeeded");
  const coverage = report && record(report.report) ? rows(report.report.requirement_coverage) : [];
  const gap = [...details].reverse().find(item => item.error_code === "INQUIRY_TARGET_INCOMPLETE");
  const missing = !report && record(gap?.target_coverage) ? rows(gap.target_coverage.missing_queries) : [];
  const body = historicalAnswer(messages);
  const content =
    body.length > MAX_ANSWER_LENGTH
      ? `${body.slice(0, MAX_ANSWER_LENGTH)}\n（历史正文后续部分省略。）`
      : body;
  const question = user.role === "user" ? userQuestionText(user) : "";
  const visibleSources = sources.slice(0, MAX_SOURCES_PER_TURN);
  const catalog = relatedCatalog(messages, visibleSources);
  // 来源条件与目录导航独立交给参考资料入口，不能伪装成已查询事实或助手正文。
  return {
    messages: [
      user,
      { ...assistant, content: [{ type: "text", text: content }], stopReason: "stop" },
    ],
    ...(sources.length || accepted
      ? {
          reference: {
            question,
            ...(accepted ? {accepted_target: {ref: accepted.ref, topic: accepted.topic,
              time: accepted.time, required_metrics: accepted.required_metrics?.slice(0, 24)}} : {}),
            ...(report ? {delivery: {status: report.result_completeness ?? "unknown",
              outstanding: coverage.filter(item => item.status !== "covered").slice(0, 8)
                .map(item => ({id: item.id, status: item.status}))}} : {}),
            ...(missing.length ? {outstanding_queries: missing.slice(0, 8)} : {}),
            sources: visibleSources,
            ...(catalog ? { related_catalog: catalog } : {}),
            ...(sources.length > MAX_SOURCES_PER_TURN ? { sources_truncated: true } : {}),
          },
        }
      : {}),
  };
}

/** 先核验最近回合的原始来源，再压缩已完成轮；本轮完整保留，历史目录大小不再决定是否失忆。 */
export async function prepareInquiryHistory(
  request: AskMetricRequestContext,
  messages: readonly AgentMessage[],
  compacted = false,
) {
  const grouped = turns(messages),
    current = grouped.pop() ?? [];
  const selected = [...grouped.slice(-MAX_HISTORY_TURNS).flat(), ...current];
  const authorizedMessages = await safeWorkingHistory(request, selected);
  const checked = turns(authorizedMessages),
    active = checked.pop() ?? [];
  const history = checked.map(compactTurn);
  const previous = checked.at(-1) ?? [];
  // 压缩可裁掉紧邻轮。只从已重新鉴权的原生分支取缺项，不能依靠摘要推断或恢复已裁掉的正文。
  const priorForClarification = compacted && !checked.length && request.turnMessages
    ? turns(await request.turnMessages()).at(-2) ?? []
    : previous;
  const comparisonHistory: Array<({ turn: number } | { turns_back: number }) & { periods: string[] }> = [];
  for (const [index, {reference}] of history.entries()) {
    if (!reference && index !== history.length - 1) continue;
    const turn = checked[index]!;
    const {comparisonPeriods, ...answerReferences} = preparePreviousAnswerReferences(
      index === history.length - 1 ? request : undefined, turn, historicalAnswer(turn), rows(reference?.sources),
    );
    // 来源列表可能跳过澄清轮。用原问序号定位比较期，压缩丢掉前缀时只记录相对位置。
    if (comparisonPeriods.length) {
      const offset = history.length - index;
      const position = compacted ? {turns_back: offset} : {turn: grouped.length - offset + 1};
      comparisonHistory.push({...position, periods: comparisonPeriods});
    }
    if (reference) Object.assign(reference, answerReferences);
  }
  if (!history.length) preparePreviousAnswerReferences(request, [], "", []);
  return {
    authorizedMessages,
    pending: pendingClarification(priorForClarification),
    hasEarlierTurns: grouped.length > MAX_HISTORY_TURNS,
    messages: [...history.flatMap((turn) => turn.messages), ...active],
    comparisonHistory,
    referenceContext: history.flatMap((turn) => (turn.reference ? [turn.reference] : [])),
  };
}
