import { afterEach, describe, expect, it, vi } from "vitest";
import { BackendClient } from "../src/backendClient.js";
import { inquiryToolAdmission } from "../src/inquiry/runtime.js";
import { observeRoundExecution, RoundExecution } from "../src/roundExecution.js";

const ids = { request_id: "q", operation_id: "op" };

describe("调查、模型和交付共享整轮截止时间", () => {
  afterEach(() => vi.restoreAllMocks());

  it("工具被选中后预算耗尽也不能再调查，最后的时间留给报告和复核", async () => {
    let elapsed = 0;
    const round = new RoundExecution(ids, 0, undefined, () => elapsed, false, 100);
    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() => Promise.resolve(Response.json({})));
    const client = new BackendClient("https://unused.invalid", "", 1000);
    await observeRoundExecution(round, async () => {
      expect(round.remainingMs("model")).toBe(90);
      elapsed = 85;
      expect(round.remainingMs("model")).toBe(5);
      for (const tool of [
        "metric_query",
        "topic_query",
        "business_knowledge_search",
        "analysis_read",
        "metric_availability",
      ])
        expect(inquiryToolAdmission([], tool, {})).toHaveProperty("block");
      for (const attempt of [
        () => client.analysisCatalog("", 1, 5),
        () => client.searchBusinessKnowledge("条件", []),
        () => client.knowledgeAnalysisPlan("id"),
        () => client.analysisReport({ preview: true }),
      ])
        await expect(attempt()).rejects.toMatchObject({ status: 504 });
      expect(fetcher).not.toHaveBeenCalled();
      elapsed = 92;
      expect(round.remainingMs("model")).toBe(0);
      await client.analysisReport({});
      await client.getTask("t");
      elapsed = 101;
      await expect(client.analysisReport({})).rejects.toMatchObject({ status: 504 });
      expect(fetcher).toHaveBeenCalledTimes(2);
    });
    const recovery = new RoundExecution(ids, elapsed, round.snapshot(), () => elapsed, true, 100);
    expect(recovery.remainingMs()).toBe(0);
    await client.getTask("t");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
