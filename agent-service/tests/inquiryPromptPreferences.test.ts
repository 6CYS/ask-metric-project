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
  const reader = { name: "business_skill_read" };
  const query = { name: "metric_query" };
  function plan(skill: Skill, messages: AgentMessage[] = []) {
    const skills = inquiryBusinessSkills([skill]);
    const projection = inquirySkillContext(messages, skills, "v2");
    const { tools } = inquiryPayload({ tools: [reader, query] }, messages, true, "native", {
      operationId: "op",
      businessSkills: skills,
      businessSkillsInContext: projection.supplied,
    });
    return { ...projection, tools };
  }
  it("首轮就提供已接入的简短方法，不靠额外读取；禁用或未接入的方法不可见", () => {
    expect(
      inquiryBusinessSkills([
        { ...method, disableModelInvocation: true },
        { ...method, name: "old" },
      ]),
    ).toEqual([]);
    const result = plan(method);
    expect(result.reference).toContain(method.content);
    expect(result.reference).toContain(method.name);
    expect(result.reference).toContain("v2");
    expect(result.tools).toEqual([query]);
    expect(plan({ ...method, disableModelInvocation: true }).reference).toBe("");
    expect(plan({ ...method, name: "old" }).reference).toBe("");
  });
  it("大方法的首段不截句，不将导言伪装为已读，仍可查阅详情", () => {
    const lead = "先区分信用成本与资金成本，再按同一统计期比较。";
    const detail = "具体分析和适用范围。".repeat(350);
    const long = { ...method, content: `# 分析\r\n\r\n${lead}\r\n\r\n## 详情\r\n${detail}` };
    const before = plan(long);
    expect(before.reference).toContain(lead);
    expect(before.reference).not.toContain("具体分析");
    expect(before.tools).toEqual([reader, query]);
    const continuous = plan({ ...long, content: detail });
    expect(continuous.reference).not.toContain("具体分析");
    expect(continuous.reference).toContain(method.description);
    expect(continuous.tools).toEqual([reader, query]);
    const receipt: AgentMessage = {
      role: "toolResult",
      timestamp: 0,
      toolName: "business_skill_read",
      toolCallId: "read",
      content: [{ type: "text", text: long.content }],
      isError: false,
      details: { name: method.name, status: "ok", version_id: "v2" },
    };
    const read = plan(long, [receipt]);
    expect(read.reference).toBe("");
    expect(read.tools).toEqual([query]);
    const changed = plan({ ...method, content: "新正文" }, [receipt]);
    expect(changed.reference).toContain("新正文");
    expect(JSON.stringify(changed.messages)).not.toContain(lead);
    const disabled = plan({ ...long, disableModelInvocation: true }, [receipt]);
    expect(JSON.stringify(disabled.messages)).not.toContain(lead);
    expect(disabled.tools).toEqual([query]);
    const stale = plan(long, [{ ...receipt, details: { name: method.name, status: "ok", version_id: "v1" } }]);
    expect(JSON.stringify(stale.messages)).not.toContain(lead);
    expect(stale.tools).toEqual([reader, query]);
  });
  it("执行方案不必再次装入整份方法，失败和其他轮次的回执也不能改变可见内容", () => {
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
    const long = { ...method, content: "# 分析\n\n首段方法\n\n## 补充\n" + "文".repeat(3600) };
    for (const result of [receipt, { ...receipt, isError: true }, { ...receipt, details: { execution_turn_id: "other" } }]) {
      const projection = plan(long, [result]);
      expect(projection.reference).toContain("首段方法");
      expect(projection.reference).not.toContain("文".repeat(100));
      expect(projection.tools).toContainEqual(reader);
    }
  });
});
