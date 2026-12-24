import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { businessEvidences } from "../answerEvidence.js";
import { normalizeInputEvidence } from "../business-context/inputEvidence.js";
import { orgCatalog, organizationValues } from "../business-context/orgCatalog.js";
import type { AskMetricRequestContext } from "../requestContext.js";
import { safeWorkingHistory } from "../semantic-task/contextMemory.js";
import { clarificationFields, CONVERSATION_REPLY, organizationSets, previousOrganizationScope, previousPartialSelection } from "../tools/turnContract.js";
import { preparePreviousAnswerReferences } from "./comparisonConclusions.js";
import { sourceConditions } from "./sourceConditions.js";
import { inquiryCatalogView } from "./view.js";

type Row = Record<string, unknown>;
const record = (value: unknown): value is Row =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const MAX_HISTORY_TURNS = 3;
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
            if (descriptor) metrics.set(code, descriptor);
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
  const body = historicalAnswer(messages);
  const content =
    body.length > MAX_ANSWER_LENGTH
      ? `${body.slice(0, MAX_ANSWER_LENGTH)}\n（历史正文后续部分省略。）`
      : body;
  const question =
    user.role === "user"
      ? typeof user.content === "string"
        ? user.content
        : user.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n")
      : "";
  const visibleSources = sources.slice(0, MAX_SOURCES_PER_TURN);
  const catalog = relatedCatalog(messages, visibleSources);
  // 来源条件与目录导航独立交给参考资料入口，不能伪装成已查询事实或助手正文。
  return {
    messages: [
      user,
      { ...assistant, content: [{ type: "text", text: content }], stopReason: "stop" },
    ],
    ...(sources.length
      ? {
          reference: {
            question,
            sources: visibleSources,
            ...(catalog ? { related_catalog: catalog } : {}),
            ...(sources.length > MAX_SOURCES_PER_TURN ? { sources_truncated: true } : {}),
          },
        }
      : {}),
  };
}

type ClarificationField = keyof typeof clarificationFields;

/** 只消费上轮已交付的缺项。整条输入须为授权目录中的机构清单，带有其他条件或改口时交由模型判断。 */
async function continueClarification(request: AskMetricRequestContext, previous: AgentMessage[]) {
  delete request.pendingInquiryFields;
  if (!request.inquiryTargetContext || request.inquiryAdmission || request.timeOverride || request.trustedAnswers?.length) return;
  const reply = [...previous].reverse().find(message => message.role === "toolResult");
  if (!reply || reply.isError || reply.toolName !== CONVERSATION_REPLY || !record(reply.details)) return;
  const {kind, status, reply_type, missing} = reply.details;
  if (kind !== "conversation_reply" || status !== "answered" || reply_type !== "clarification" ||
      !Array.isArray(missing) || !missing.includes("organization") || !missing.includes("period") ||
      !missing.every((field): field is ClarificationField => typeof field === "string" && Object.hasOwn(clarificationFields, field))) return;
  if (!request.orgCatalog && typeof request.backend.orgCatalog !== "function") return;
  const catalog = await orgCatalog(request);
  if (!catalog.items.length) return;
  const members = await organizationValues(request, request.originalMessage.trim().replace(/[。.!?！？]+$/u, ""));
  if (!members.length) return;
  let ambiguous = false;
  for (const member of members) {
    const normalized = normalizeInputEvidence(member);
    const matches = catalog.items.filter(item =>
      [item.code, item.name, ...item.aliases].some(term => normalizeInputEvidence(term) === normalized));
    if (!matches.length) return;
    if (matches.length > 1) ambiguous = true;
  }
  request.pendingInquiryFields = ambiguous ? missing : missing.filter(field => field !== "organization");
}

/** 先核验最近回合的原始来源，再压缩已完成轮；本轮完整保留，历史目录大小不再决定是否失忆。 */
export async function prepareInquiryHistory(
  request: AskMetricRequestContext,
  messages: readonly AgentMessage[],
) {
  const grouped = turns(messages),
    current = grouped.pop() ?? [];
  const selected = [...grouped.slice(-MAX_HISTORY_TURNS).flat(), ...current];
  const authorizedMessages = await safeWorkingHistory(request, selected);
  const checked = turns(authorizedMessages),
    active = checked.pop() ?? [];
  const history = checked.map(compactTurn);
  const previous = checked.at(-1) ?? [];
  await continueClarification(request, previous);
  const reference = history.at(-1)?.reference;
  const sets = organizationSets(checked);
  const answerReferences = preparePreviousAnswerReferences(request, previous, historicalAnswer(previous), rows(reference?.sources), sets);
  if (reference) Object.assign(reference, answerReferences);
  const scope = previousOrganizationScope(previous);
  const partial = previousPartialSelection(previous);
  const referenceContext = history.flatMap((turn) => (turn.reference ? [turn.reference] : []));
  referenceContext.push(...organizationReferences(sets,scope,partial));
  return {
    authorizedMessages,
    messages: [...history.flatMap((turn) => turn.messages), ...active],
    referenceContext,
  };
}

// 用核实过的集合给出操作数与调用方式。历史只提供选择，具体运算始终按本轮授权重算。
export function organizationReferences(sets: ReadonlyMap<string,string[]>,
  scope: ReturnType<typeof previousOrganizationScope>, partial: ReturnType<typeof previousPartialSelection>) {
  const context: Row[] = [];
  if (sets.size) context.push({
    organization_sets: [...sets].map(([ref,codes])=>({ref,count:codes.length})),
    instruction: "h1 是上一轮，h2 是上上轮。result 为完整结果，confirmed 仅指已确认部分，base 为当时基数，excluded 为累计排除项。明确问历史集合的实际指标值才用非空 ref 作为 group_ref。",
    permission_operations: [...sets.keys()].filter(ref=>ref.startsWith("h1.")).map(ref=>({
      ref, 从账号全部中扣除此集合:{operator:"difference",left:"authorized",right:ref},
      此集合是否包含点名对象:{operator:"contains",left:ref,right:"named"},
    })),
  });
  if (scope) context.push({previous_organization_scope: {org_scope:"previous",count:scope.codes.length}});
  if (partial) context.push({previous_partial_scope: {
    confirmed_codes:partial.codes,pending:partial.pending,metric_request:partial.metric_request,
    instruction:"未确认原称只作上下文，不是本轮点名。用户转问账号可查清单时用 scope_operation 的 select 和 authorized，不再传旧原称；要特定子集须选择对应的已核实集合。仅排除上轮已确认部分时，直接调用organization_scope并传scope_operation，不要先查全量或自行做减法。排除所有提及对象且有未决项时先澄清。补唯一缺项用complete_previous和原称。"
  }});
  return context;
}
