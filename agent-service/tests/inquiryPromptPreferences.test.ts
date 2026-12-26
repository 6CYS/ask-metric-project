import type { AgentMessage, Skill } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { inquiryBusinessSkills, inquirySkillContext } from "../src/businessSkills.js";
import { preferenceInstructions, validateInquiryPrompt } from "../src/inquiry/promptPreferences.js";
import { inquiryPayload } from "../src/inquiry/runtime.js";

describe("问数快照和方法正文", () => {
  const method: Skill = {
    name: "inquiry-analysis",
    description: "适用分析",
    filePath: "database:test",
    content: "分析正文",
    disableModelInvocation: false,
  };
  const version = {
    version_id: "old",
    version_number: 2,
    document: { behavior: "今天{calendar_date}", style: "清晰" },
  };
  it("仅展开支持的变量，拒绝换版、未知模板或替换核心字段", () => {
    const prompt = validateInquiryPrompt(version, "old");
    expect(preferenceInstructions(prompt, "2026-12-13")).toContain("今天2026-12-13");
    expect(() => validateInquiryPrompt(version, "another")).toThrow();
    for (const change of [
      { style: "{session}" },
      { style: "{{calendar_date}}" },
      { system: "替换" },
    ])
      expect(() =>
        validateInquiryPrompt(
          {
            ...version,
            document: { ...version.document, ...change },
          },
          "current",
        ),
      ).toThrow();
  });
  it("只有方法正文仍在本次发送上下文时，才省去重复读取入口", () => {
    const tools = [
      { name: "business_skill_read", parameters: { properties: { name: { type: "string" } } } },
      { name: "metric_query" },
    ];
    const payload = (attribution: boolean) =>
      inquiryPayload({ tools }, [], true, "native", {
        operationId: "op",
        businessSkills: [method],
        businessSkillsInContext: inquirySkillContext([], [method], attribution, "op").supplied,
      }).tools;
    expect(payload(false)).toMatchObject([
      { parameters: { properties: { name: { enum: [method.name] } } } },
      { name: "metric_query" },
    ]);
    expect(payload(true)).toEqual([{ name: "metric_query" }]);
  });
  it("简单取值只给目录，禁用或未接入的方法不可见", () => {
    expect(
      inquiryBusinessSkills([
        { ...method, disableModelInvocation: true },
        { ...method, name: "old" },
      ]),
    ).toEqual([]);
    const result = inquirySkillContext([], [method], false, "op");
    expect(result.instructions).toContain(method.description);
    expect(result.instructions).not.toContain(method.content);
    expect(result.attached).toEqual([]);
    const long = inquirySkillContext([], [{ ...method, content: "文".repeat(8001) }], true, "op");
    expect(long.attached).toEqual([]);
    expect(long.instructions).toContain(method.description);
  });
  it("归因按当轮版本自动提供，工具已读正文不重复注入", () => {
    const result = inquirySkillContext([], [method], true, "op");
    expect(result.instructions).not.toContain(method.content);
    expect(result.reference).toContain(method.content);
    expect(result.supplied.has(method.name)).toBe(true);
    const receipt: AgentMessage = {
      role: "toolResult",
      timestamp: 0,
      toolName: "business_skill_read",
      toolCallId: "read",
      content: [{ type: "text", text: method.content }],
      isError: false,
      details: { name: method.name, status: "ok" },
    };
    const read = inquirySkillContext([receipt], [method], true, "op");
    expect(read.instructions).toBe("");
    expect(read.reference).toBe("");
    expect(read.attached).toEqual([]);
    expect(read.supplied.has(method.name)).toBe(true);
    const changed = inquirySkillContext([receipt], [{ ...method, content: "新正文" }], true, "op");
    expect(changed.reference).toContain("新正文");
    expect(JSON.stringify(changed.messages)).not.toContain(method.content);
  });
  it("查询方案仅在本轮成功取得有效数据后自动提供", () => {
    const receipt: AgentMessage = {
      role: "toolResult",
      timestamp: 0,
      toolName: "topic_query",
      toolCallId: "plan",
      content: [],
      isError: false,
      details: {
        kind: "analysis_evidence",
        status: "succeeded",
        execution_turn_id: "op",
        topic_execution: { completed: true, data_status: "available_or_partial" },
      },
    };
    expect(inquirySkillContext([receipt], [method], false, "op").attached).toEqual([method.name]);
    expect(inquirySkillContext([receipt], [method], false, "other").attached).toEqual([]);
    expect(
      inquirySkillContext([{ ...receipt, isError: true }], [method], false, "op").attached,
    ).toEqual([]);
  });
});
