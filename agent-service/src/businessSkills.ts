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

const MAX_PLANNING_LENGTH = 480;
const readParameters = Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false });

/** 方法是本轮参考资料。长文只投影完整导言，没有短导言时用发布者的说明，不截断限定条件。 */
function methodGuide(skill: Skill): string {
  const intro = skill.content.trim().replace(/^#[ \t]+[^\r\n]*\r?\n/u, "").trimStart()
    .split(/^#{1,6}[ \t]+/mu, 1)[0]?.trim();
  if (intro && intro.length <= MAX_PLANNING_LENGTH) return intro;
  return skill.description.length <= MAX_PLANNING_LENGTH ? skill.description : "";
}

function currentRead(message: AgentMessage, skills: readonly Skill[], version?: string) {
  if (message.role !== "toolResult" || message.toolName !== "business_skill_read" || message.isError) return;
  const receipt = message.details as { status?: string; name?: string; version_id?: string } | undefined;
  if (receipt?.status !== "ok" || receipt.version_id !== version) return;
  return skills.find(skill => !skill.disableModelInvocation && skill.name === receipt.name &&
    message.content.length === 1 && message.content[0]?.type === "text" && message.content[0].text === skill.content);
}

export function visibleBusinessSkills(messages: readonly AgentMessage[], skills: readonly Skill[], version?: string) {
  const visible = new Set<string>();
  for (const message of messages) {
    const skill = currentRead(message, skills, version);
    if (skill) visible.add(skill.name);
  }
  return visible;
}

/** 从第一次规划起提供当轮方法。只把在发送副本里可见的全文记为已读，压缩后仍可补读。 */
export function inquirySkillContext(messages: readonly AgentMessage[], skills: readonly Skill[], version?: string) {
  const supplied = new Set<string>();
  const projected = messages.map(message => {
    if (message.role !== "toolResult" || message.toolName !== "business_skill_read" || message.isError) return message;
    const skill = currentRead(message, skills, version);
    if (skill && !supplied.has(skill.name)) {
      supplied.add(skill.name);
      return message;
    }
    const text = skill ? "方法全文见前面的同名回执。" : "旧版本正文已失效，以本轮可用方法为准。";
    return { ...message, content: [{ type: "text" as const, text }] };
  });
  const attached: string[] = [];
  let reference = "";
  for (const skill of inquiryBusinessSkills(skills)) {
    if (supplied.has(skill.name)) continue;
    const full = skill.content.length <= MAX_PLANNING_LENGTH;
    const content = full ? skill.content : methodGuide(skill);
    reference += "\n【本轮分析方法，仅供参考。工具协议和已核实的事实优先】" +
      JSON.stringify({ name: skill.name, version_id: version, ...(full ? { content } : { overview: content }) });
    if (full) {
      supplied.add(skill.name);
      attached.push(skill.name);
    }
  }
  return { messages: projected, reference, supplied, attached };
}

export function createBusinessSkillReadTool(skills: readonly Skill[]): AgentHarnessTool<AskMetricRequestContext, typeof readParameters> {
  return {
    name: "business_skill_read", label: "读取业务知识",
    description: "仅在已提供的方法概要不足时按 name 查阅全文。可直接查询指标，无需先读方法。",
    parameters: readParameters,
    execute: async (_id, params, _onUpdate, request) => {
      const skill = request.businessSkillUnavailable ? undefined :
        inquiryBusinessSkills(request.businessSkills ?? skills).find(item => item.name === params.name);
      const repeated = skill && visibleBusinessSkills(await request.turnMessages?.() ?? [], [skill], request.businessSkillVersion).has(skill.name);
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
