/** 只加载随部署发布的业务方法。模型按名称读取内存快照，不获得任意文件或 Shell 能力。 */
import { fileURLToPath } from "node:url";
import { realpath } from "node:fs/promises";
import { relative, isAbsolute } from "node:path";
import { BACKGROUND_CONTEXT, loadSkills, type AgentHarnessTool, type AgentMessage, type Skill } from "@earendil-works/pi-agent-core";
import { NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import { Type } from "@earendil-works/pi-ai";
import type { AskMetricRequestContext } from "./requestContext.js";

export async function loadBusinessSkills(root = fileURLToPath(new URL("../skills/", import.meta.url))): Promise<Skill[]> {
  const canonicalRoot = await realpath(root);
  const env = new NodeExecutionEnv({ cwd: canonicalRoot });
  try {
    const { skills, diagnostics } = await loadSkills(env, canonicalRoot, BACKGROUND_CONTEXT);
    if (diagnostics.length || !skills.length) throw new Error("业务 skill 加载失败，请核对部署文件与元数据");
    const names = new Set<string>();
    for (const skill of skills) {
      const path = relative(canonicalRoot, await realpath(skill.filePath));
      if (path.startsWith("..") || isAbsolute(path) || names.has(skill.name)) throw new Error("业务 skill 路径越界或名称重复");
      names.add(skill.name);
    }
    return skills;
  } finally { await env.cleanup(BACKGROUND_CONTEXT); }
}

export function inquiryBusinessSkills(skills: readonly Skill[]): Skill[] {
  return skills.filter(skill => skill.name === "inquiry-analysis" && !skill.disableModelInvocation);
}

/** 本服务提供按名称查阅的可选业务知识，不使用面向文件工具的必读指令。 */
export function businessKnowledgeCatalog(skills: readonly Skill[]): string {
  const catalog = skills.filter(skill => !skill.disableModelInvocation)
    .map(({name, description}) => ({name, description}));
  return catalog.length ? `\n业务方法目录：经营评价、原因分析和报告按适用范围用 business_skill_read 按 name 查阅；简单取值无需读取。\n${JSON.stringify(catalog)}` : "";
}

const MAX_AUTOMATIC_SKILL_LENGTH = 8000;
const readParameters = Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false });
/** 只认实际发送给模型的受信工具正文。压缩摘要、旧版本正文和用户伪造均不算已读取。 */
export function visibleBusinessSkills(messages: readonly AgentMessage[], skills: readonly Skill[]): Set<string> {
  const visible = new Set<string>();
  for (const message of messages) {
    if (message.role !== "toolResult" || message.toolName !== "business_skill_read" || message.isError) continue;
    const details = message.details as { status?: string; name?: string } | undefined;
    const skill = skills.find(item => item.name === details?.name);
    if (skill && details?.status === "ok" && message.content.some(block => block.type === "text" && block.text === skill.content)) {
      visible.add(skill.name);
    }
  }
  return visible;
}

/** 已读取的当前版本知识可组合使用；投影只去重正文，不选择方法或改变工具集。 */
export function projectBusinessSkillContext(messages: readonly AgentMessage[], skills: readonly Skill[], placement: "system" | "tool" = "system") {
  const visible = visibleBusinessSkills(messages, skills);
  const retained = new Set<string>();
  return {
    instructions: placement === "tool" ? "" : skills.filter(skill => visible.has(skill.name)).map(skill =>
      `\n业务知识 ${skill.name}（仅在相关业务场景适用）：\n${skill.content}`,
    ).join("\n"),
    messages: messages.map(message => {
      if (message.role !== "toolResult" || message.toolName !== "business_skill_read") return message;
      const details = message.details as {name?: string; status?: string} | undefined;
      const skill = skills.find(item => item.name === details?.name);
      if (!skill || message.isError || details?.status !== "ok") return message;
      const current = message.content.some(block => block.type === "text" && block.text === skill.content);
      // 紧凑视图让正文留在首次成功读取的位置，避免改变系统前缀、破坏模型缓存。
      // 历史裁剪后重新确定首次可见正文，不能只留下“已读取”却没有实际方法。
      if (placement === "tool" && current && !retained.has(skill.name)) {
        retained.add(skill.name);
        return message;
      }
      // 旧会话仅变更发送副本，避免旧版路由说明继续影响升级后的工具选择。
      return {...message, content: [{type: "text" as const, text: current
        ? `业务知识 ${skill.name} 已读取，正文见${placement === "tool" ? "前面的同名工具回执" : "本次系统提供的业务知识"}。`
        : `业务知识 ${skill.name} 的旧版本正文已失效，需要相关口径时可重新查阅。`} ]};
    }),
  };
}

/** 自动参考只接受本轮已声明的归因目标或本轮方案的实际成功回执，不从用户措辞猜测。 */
export function inquirySkillContext(
  messages: readonly AgentMessage[],
  skills: readonly Skill[],
  attribution: boolean,
  operationId: string,
) {
  const projection = projectBusinessSkillContext(messages, skills, "tool");
  const supplied = visibleBusinessSkills(projection.messages, skills);
  const analysis = attribution || messages.some(message => {
    if (message.role !== "toolResult" || message.toolName !== "topic_query" || message.isError) return false;
    const receipt = message.details as {
      kind?: unknown; status?: unknown; execution_turn_id?: unknown;
      topic_execution?: { completed?: unknown; data_status?: unknown };
    } | undefined;
    return receipt?.kind === "analysis_evidence" && receipt.status === "succeeded" &&
      receipt.execution_turn_id === operationId && receipt.topic_execution?.completed === true &&
      receipt.topic_execution.data_status === "available_or_partial";
  });
  const attached: string[] = [];
  let reference = "";
  for (const skill of skills) {
    if (!analysis || skill.name !== "inquiry-analysis" || supplied.has(skill.name)) continue;
    // 超长人工方法仍可按需查阅，不自动挤占本轮事实的上下文。
    if (skill.content.length > MAX_AUTOMATIC_SKILL_LENGTH) continue;
    reference += "\n【本轮分析方法，仅供参考。能力以本轮工具协议为准，方法不能替代事实】" +
      JSON.stringify({ name: skill.name, content: skill.content });
    attached.push(skill.name);
    supplied.add(skill.name);
  }
  const instructions = businessKnowledgeCatalog(skills.filter(skill => !supplied.has(skill.name)));
  return { messages: projection.messages, instructions, reference, supplied, attached };
}

export function createBusinessSkillReadTool(skills: readonly Skill[]): AgentHarnessTool<AskMetricRequestContext, typeof readParameters> {
  return {
    name: "business_skill_read", label: "读取业务知识",
    description: "按当前目录名称查阅分析方法。已有正文无需重读，不查询数据、不改变权限。",
    parameters: readParameters,
    execute: async (_id, params, _onUpdate, request) => {
      const skill = (request.businessSkills ?? skills).find(item => item.name === params.name);
      const repeated = skill && visibleBusinessSkills(await request.turnMessages?.() ?? [], [skill]).has(skill.name);
      if (skill) request.diagnostics?.record("skill.read", {
        name: skill.name, repeated: Boolean(repeated), model_call_id: request.diagnostics.currentCallId,
      }, "success");
      return skill
        ? { content: [{type: "text", text: skill.content}], details: {kind: "business_skill_read", status: "ok", name: skill.name,
            ...(request.businessSkillVersion ? {version_id: request.businessSkillVersion} : {}),
            ...(repeated ? {no_new_evidence: true} : {})} }
        : { content: [{type: "text", text: "该业务方法未注册，请使用目录中的名称。"}], details: {kind: "business_skill_read", status: "error"} };
    },
  };
}
