import { describe, expect, it, vi } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { BackendClient, BackendApiError } from "../src/backendClient.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";
import { receiptDelivery } from "../src/runtime/delivery.js";
import { createConversationReplyTool } from "../src/tools/turnContract.js";

async function clarify(question: string, args: Record<string, unknown>, failed?: string) {
  const backend = new BackendClient("https://unused.invalid", "unused", 1000);
  vi.spyOn(backend, "resolveBusinessField").mockImplementation((_entity, [expression], _options, _scope, _context, modelValue) => {
    expect(modelValue).toBeUndefined();
    if (expression === "某日") return Promise.resolve({
      status: "resolved", value: {start: "2026-03-01", end: "2026-03-01"},
      metadata: {resolution_source: "model"},
    });
    if (expression === "受限期间") throw new BackendApiError(403, "无权访问");
    const date =
      expression === "一月末" ? "2026-01-31" : expression === "二月末" ? "2026-02-28" : undefined;
    return Promise.resolve(
      date ? { status: "resolved", metadata: {resolution_source: "deterministic"}, value: { start: date, end: date } } : { status: "invalid" },
    );
  });
  const request = testRequestContext(backend, new MemoryCommandBridge(), {
    originalMessage: question,
  });
  if (failed) request.turnMessages = () => Promise.resolve([
    { role: "user", content: question, timestamp: 0 },
    { role: "toolResult", toolName: "metric_query", toolCallId: "date", isError: true, timestamp: 1,
      content: [], details: { code: "ANALYSIS_DATE_UNRESOLVED", resolution: {
        status: "invalid", metadata: { reason: "unsupported_expression" }, expression: failed,
      } } },
  ]);
  const tool = createConversationReplyTool();
  const params: unknown = validateToolArguments(tool, {
    type: "toolCall",
    id: "clarify",
    name: tool.name,
    arguments: { reply_type: "clarification", missing: ["period"], ...args },
  });
  const result: unknown = await runTool(tool, params, request);
  if (!result || typeof result !== "object" || !("details" in result))
    throw new Error("缺少澄清回执");
  return receiptDelivery(result);
}

describe("无业务取数的期间澄清", () => {
  it("日期冲突时只列用户原文对应的日历解析结果，不直接采用模型换算或自由正文", async () => {
    const result = await clarify("核对一月末，也就是二月末的存款", {
      period_choices: [
        { expression: "一月末", date: "2026-12-31" },
        { expression: "二月末", date: "2026-02-28" },
      ],
      answer: "余额100元",
    });
    expect(result).toContain("2026-01-31");
    expect(result).toContain("2026-02-28");
    expect(result).toContain("还是");
    expect(result).not.toMatch(/12-31|100元/);
  });

  it("把原因误填到自由正文时提示局部修正，正常缺期仍直接交付", async () => {
    expect(await clarify("确认要查的期间", { answer: "季度里没有这个月份" })).toBeFalsy();
    expect(await clarify("确认要查的期间", {})).toBe("请确认查询日期或期间。");
  });

  it.each([
    ["本季度第5个月", "一个季度只有三个月"], ["上半年内第七个月", "半年只有六个月"],
    ["今年第十三个月", "一年只有十二个月"], ["上周第八天", "一周只有七天"],
  ])("在已请求澄清且日历拒绝的情况下补全周期边界 %s", async (expression, explanation) => {
    expect(await clarify("核对" + expression + "的余额", {}, expression)).toContain(explanation);
    expect(await clarify("核对当前时间", {}, expression)).toBe("请确认查询日期或期间。");
    expect(await clarify(expression, {})).toBe("请确认查询日期或期间。");
  });

  it.each(["上一季度内第三个月", "本周第7天", "本季度第5天", "第八个月", "今年第五个月与第六个月"])(
    "不能把无歧义的日历序号或并列查询判为周期越界 %s", async expression => {
      expect(await clarify(expression, {}, expression)).toBe("请确认查询日期或期间。");
    },
  );

  it.each(["三月末", "某日", "一月末"])(
    "不能用虚构、无法解析或同一个时点构成冲突 %s",
    async (expression) => {
      const result = await clarify("一月末或某日", {
        period_choices: [{ expression: "一月末" }, { expression, date: "2026-03-01" }],
      });
      expect(result).toBe("请确认查询日期或期间。");
    },
  );

  it("期间解析被拒时保留原错误，不把权限失败当作候选缺失", async () => {
    await expect(
      clarify("一月末或受限期间", {
        period_choices: [{ expression: "一月末" }, { expression: "受限期间" }],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    ["quarter", "一个季度只有三个月"],
    ["half_year", "半年只有六个月"],
  ])("周期内序号无效时说明有效范围 %s", async (unit, explanation) => {
    const result = await clarify("确认周期内要查的月份", { period_limit: unit });
    expect(result).toContain(explanation);
    expect(result).toContain("请确认");
  });
});
