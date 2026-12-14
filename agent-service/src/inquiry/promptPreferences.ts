import { Type, type Static } from "@earendil-works/pi-ai";
import { Check } from "typebox/value";
import { BackendApiError } from "../backendClient.js";

export const BUILTIN_PROMPT = "builtin-1";
const preference = Type.String({ maxLength: 1200 });
const schema = Type.Object(
  {
    version_id: Type.String({ minLength: 1, maxLength: 36 }),
    version_number: Type.Integer({ minimum: 0 }),
    document: Type.Object(
      { behavior: preference, style: preference },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export type InquiryPrompt = Static<typeof schema>;

export function validateInquiryPrompt(value: unknown, version: string): InquiryPrompt {
  if (
    !Check(schema, value) ||
    (version !== "current" && value.version_id !== version) ||
    Object.values(value.document).some((text) =>
      /[{}]/u.test(text.replaceAll("{calendar_date}", "")),
    )
  ) {
    throw new BackendApiError(503, "问数提示词版本或变量无效", "INQUIRY_PROMPT_INVALID");
  }
  return value;
}

/** 仅替换明确支持的变量，不解析表达式，也不将用户输入拼入系统指令。 */
export function preferenceInstructions(snapshot: InquiryPrompt | undefined, date: string): string {
  if (!snapshot) return "";
  const { behavior, style } = snapshot.document;
  const lines = [
    behavior && "通用行为：" + behavior.replaceAll("{calendar_date}", date),
    style && "回答风格：" + style.replaceAll("{calendar_date}", date),
  ].filter(Boolean);
  if (!lines.length) return "";
  return (
    "\n【可选表达偏好】以下偏好仅在符合用户目标和固定规范时适用，不改变权限、工具协议、事实和计算要求。\n" +
    lines.join("\n")
  );
}
