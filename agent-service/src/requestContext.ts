/**
 * 请求上下文：通过原生 Context 传递当次请求的身份、后端客户端与标识。
 * 承载本轮可信输入以及原生业务 Frame/结果存储桥接；模型消息和压缩仍由 Pi 管理。
 */
import { createContextKey, withContextValue, type Context, type Skill } from "@earendil-works/pi-agent-core";
import type { BackendClient, BackendUser } from "./backendClient.js";
import type { EvidenceReference } from "./answerEvidence.js";
import type { RoundDiagnostics } from "./inquiryDiagnostics.js";

/** 一次独立业务写意图的登记：同一 operation 最多一个；重复相同命令返回原任务 */
export interface WriteCommandRecord {
  commandKey: string;
  action: "new" | "clarify" | "followup";
  /** rejected 仅表示后端明确未写入的独立问题澄清拒绝，允许同轮纠正为 new。 */
  status: "pending" | "completed" | "conflict" | "rejected";
  taskId?: string;
  resultId?: string;
  /** clarify 受控版本刷新：同一 operation 最多一次 */
  refreshed?: boolean;
}

/** 工具可见的会话级持久桥接：写命令登记与业务 conversation 映射（宿主实现） */
export interface CommandBridge {
  getWriteCommand(): Promise<WriteCommandRecord | undefined>;
  setWriteCommand(record: WriteCommandRecord): Promise<void>;
  getConversationId(): Promise<string | null>;
  setConversationId(conversationId: string): Promise<void>;
}

export interface HistoryEntrySummary {
  entry_id: string;
  seq: number;
  type: string;
  preview: string;
}

/** 历史正文的服务端来源摘要；回读回执持久化它，后续轮次重新核验权限。 */
export interface HistoryReadSources {
  tasks: Array<{ task_id: string; result_id?: string }>;
  organizationScopes: string[][];
}

/**
 * 原生分支历史的受控只读访问（宿主实现，落在当前 lane 的 findEntries/findEntry）。
 * 只读当前分支祖先；不暴露隐藏思考、凭据、SQL/debug。
 */
export interface HistoryBridge {
  /** 仅定位当前分支中已成功的分析来源并复核原回合权限，不返回旧数值。 */
  analysisSource?(
    runRef: string,
  ): Promise<({ run_ref: string; scope_id: string; execution_turn_id?: string } &
    import("./inquiry/target.js").InquirySourceContext) | null>;
  /** 按当前分支的已授权原生目标链证明延续，不受模型历史窗口限制。 */
  inquiryTargetAncestor?(
    target: import("./inquiry/target.js").InquiryTargetSnapshot,
    ancestorRef: string,
  ): Promise<boolean>;
  list(
    beforeSeq?: number,
    limit?: number,
  ): Promise<{
    entries: HistoryEntrySummary[];
    questions?: Array<{ entry_id: string; seq: number; preview: string; truncated: boolean }>;
    next_before_seq: number | null;
    has_more: boolean;
    sources?: HistoryReadSources;
  }>;
  read(
    entryId: string,
    offset?: number,
    length?: number,
  ): Promise<{
    entry_id: string;
    seq: number;
    type: string;
    text: string;
    next_offset: number | null;
    sources?: HistoryReadSources;
  } | null>;
}

/** 单次用户请求的可信绑定，由宿主在接纳前装配，模型与工具参数不得改写 */
export interface AskMetricRequestContext {
  contextFailure?: "CONTEXT_ACCESS_CHANGED" | "HISTORY_SCOPE_UNAVAILABLE" | "HISTORY_AUTHORIZATION_UNAVAILABLE";
  execution?: import("./roundExecution.js").RoundExecution;
  reportExecution?: (snapshot: import("./roundExecution.js").RoundExecutionSnapshot) => void;
  diagnostics?: RoundDiagnostics;
  agentRuntime?: import("./databaseAgentRuntime.js").AgentRuntimeDocument;
  agentRuntimeVersion?: string;
  inquiryPrompt?: import("./inquiry/promptPreferences.js").InquiryPrompt;
  businessSkillsInContext?: ReadonlySet<string>;
  /** 当前认证用户（后端 /auth/me 校验结果） */
  actor: BackendUser;
  /** 按当次请求 Bearer 创建的后端客户端 */
  backend: BackendClient;
  /** 本轮原始用户输入原文 */
  originalMessage: string;
  /** 接纳本轮时固定的方法版本；配置发布只影响后续轮次。 */
  businessSkills?: readonly Skill[];
  businessSkillVersion?: string;
  businessSkillUnavailable?: boolean;
  /** 当前请求的有权机构清单；临时失败不缓存，本轮降级为原文名称解析。 */
  orgCatalog?: Promise<import("./business-context/orgCatalog.js").OrgCatalog>;
  /** 仅本轮复用权限检查，下一轮必须重新校验，不能成为会话授权票。 */
  semanticScopeChecks?: Map<string, Promise<boolean>>;
  /** 本轮历史任务复核得到的正式结果 ID，包含进行中的复核。 */
  historyTaskChecks?: Map<string, Promise<import("./backendClient.js").TaskCommandResult["result"]>>;
  /** 本次模型实际看到的正式历史来源；普通回答复述也随回执保存权限来源。 */
  replyHistorySources?: HistoryReadSources;
  /** after_response 为本轮生成的分流纠正或收尾，执行后消耗。模型参数不能创建。 */
  conversationReplyRecovery?: import("./tools/turnContract.js").ConversationRecovery;
  /** 完整 PromptInput 的确定性指纹（宿主计算） */
  promptFingerprint: string;
  sessionId: string;
  requestId: string;
  operationId: string;
  /** 新请求统一使用 inquiry，历史执行身份保存在原请求关联。 */
  executionFlow?: "inquiry_v1";
  /** 用户显式回复某张澄清卡片时的目标（发送时快照） */
  clarificationTarget?: { task_id: string; version: number; clarification_id: string };
  /** 结构化澄清的显式选择（前端 composer 已校验输出） */
  selectedAnswers?: Record<string, unknown>;
  /** 用户点选待确认清单的选项；仅对同一待确认 Frame 生效，由系统而非模型应用。 */
  clarificationSelection?: { frame_id: string; option_ids: string[] };
  /** 宿主从已鉴权 HTTP 输入绑定的可信点击；模型工具参数不能创建或覆盖。 */
  trustedAnswers?: import("./semantic-task/questions.js").ClickAnswerInput[];
  /** 读取本轮之前的原生最终工具回执，证明指定问题版本确已发布；缺失时核心不得受理新 Answer。 */
  questionPublicationProof?: (
    question: import("./semantic-task/questions.js").PendingQuestion,
  ) => Promise<boolean>;
  /** 宿主绑定的口径切换时间（前端 time_override，已经路由层校验）；等同用户明确指定，模型参数不得创建或改写。 */
  timeOverride?: { start: string; end: string };
  /** 宿主从已发布澄清和可信选择绑定的本轮条件；模型参数不能创建或覆盖。 */
  inquiryAdmission?: import("./inquiry/admission.js").InquiryAdmission;
  /** 普通问数声明的入场基线；与可信点击分开冻结，旧请求缺省不自动升级。 */
  inquiryTargetContext?: import("./inquiry/target.js").InquiryTargetContext;
  frames?: import("./business-context/types.js").FrameStore;
  businessResults?: Pick<
    import("./business-context/store.js").NativeBusinessResultStore,
    "get" | "save" | "linkExecution" | "executionLink"
  >;
  semanticTasks?: import("./semantic-task/store.js").NativeSemanticTaskStore;
  commands: CommandBridge;
  /** 原生历史受控回读；供 read 历史分支及旧工具恢复使用 */
  history: HistoryBridge;
  /** 当前原生回合的证据只读投影；用于 pi 选择最终交付内容。 */
  answerEvidence?: () => Promise<EvidenceReference[]>;
  /** 宿主绑定的当前原生回合，仅供内部交付和运行控制读取；模型不能传入另一轮记录。 */
  turnMessages?: () => Promise<import("@earendil-works/pi-agent-core").AgentMessage[]>;
  /** 原生模型步骤，仅用于诊断及隔离摘要请求，不保存业务状态。 */
  modelCall?: {
    model: string;
    step: "assistant" | "deferred" | "compaction" | "branch_summary";
    attempt: number;
    startedAt: number;
    payloadBytes?: number;
    finalPayloadBytes?: number;
  };
  /** 仅本次驱动的诊断耗时，不承载业务状态或模型记忆。 */
  timings?: {
    startedAt: number;
    receivedAt?: number;
    reportAtSnapshot?: boolean;
    firstVisibleAt?: number;
    modelStartedAt?: number;
    modelFirstTokenRecorded?: boolean;
    modelFirstTokenMs: number[];
    toolStartedAt?: Record<string, number>;
    model_ms: number[];
    tool_ms: number[];
    toolCallMs?: Record<string, number>;
  };
  /** 只用于本次观察，不写入业务状态或模型上下文；每次模型尝试（含重试）使用新的 callSeq。 */
  answerStream?: { callSeq: number; mode: "none" | "text" | "reply" };
  modelWait?: import("./models.js").ModelWaitPhase | null;
  reportModelWait?: (phase: import("./models.js").ModelWaitPhase | null) => void;
  /**
   * 仅向本次浏览器观察播报“理解问题”阶段的进度；由路由在驱动前绑定，未绑定（恢复执行等）时不播报。
   * 播报内容只用于页面展示，不写入会话、不进入模型上下文。
   */
  reportActivity?: (activity: AgentActivity) => void;
  activityState?: { contextReported?: boolean; modelRunning?: boolean };
}

/** 执行过程中的非工具步骤；同一 activity_id 的后续播报覆盖前一次状态。 */
export interface AgentActivity {
  activity_id: string;
  label: string;
  status: "running" | "done" | "error" | "interrupted";
  note?: string;
  conditions?: Array<{ label: string; value: string }>;
}

const REQUEST_KEY = createContextKey<AskMetricRequestContext>("askmetric.request");

/** 将本次请求绑定到派生 Context；父 Context 不被修改 */
export function withRequestContext(request: AskMetricRequestContext, parent: Context): Context {
  return withContextValue(REQUEST_KEY, request, parent);
}

/** 读取请求绑定；缺失说明调用链绕过了宿主装配，直接报错而不是放行 */
export function requireRequestContext(context: Context): AskMetricRequestContext {
  const request = context.value(REQUEST_KEY);
  if (!request) {
    throw new Error("缺少当前请求上下文：业务工具只能在宿主接纳的请求中执行");
  }
  return request;
}
