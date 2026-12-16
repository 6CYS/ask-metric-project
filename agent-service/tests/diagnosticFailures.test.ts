import { afterEach, describe, expect, it, vi } from "vitest";
import { BackendClient } from "../src/backendClient.js";
import { diagnosticAssessment } from "../src/diagnosticPresentation.js";
import { diagnosticExplanation } from "../src/diagnosticEvidence.js";
import {
  withDiagnostic,
  withDiagnosticTool,
  type DiagnosticEvent,
  type InquiryDiagnostic,
  type RoundDiagnostics,
} from "../src/inquiryDiagnostics.js";

afterEach(() => vi.unstubAllGlobals());

function diagnostic(events: DiagnosticEvent[]) {
  return {
    events,
    capture_status: "finalized",
    outcome: "completed",
    capture_level: "detailed",
    capture_warnings: [],
    dropped_event_count: 0,
    captured_event_count: events.length,
  } as unknown as InquiryDiagnostic;
}
function captured() {
  const events: DiagnosticEvent[] = [];
  const recorder = {
    record(
      event_type: string,
      fields: DiagnosticEvent["fields"],
      outcome: DiagnosticEvent["outcome"],
    ) {
      const event_seq = events.length + 1;
      events.push({
        event_type,
        fields,
        outcome,
        event_id: String(event_seq),
        event_seq,
        node_id: "node",
        occurred_at: 1,
        execution_segment_id: "s",
      });
    },
  };
  return { events, recorder, scope: recorder as unknown as RoundDiagnostics };
}
describe("诊断错误回执", () => {
  it("保留并发工具归属，按具体错误统计，不复制接口正文和查询参数", async () => {
    const { events, scope } = captured();
    const client = new BackendClient("http://localhost", "unused", 1000);
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json(
          { code: "SEMANTIC_CONFIG_MISSING", message: "PRIVATE_MESSAGE" },
          { status: 503, headers: { "X-Request-ID": "12345678-1234-4321-8000-123456789abc" } },
        ),
      ),
    );
    await withDiagnostic(scope, () =>
      Promise.all(
        ["a", "b", "a"].map((id) =>
          withDiagnosticTool(id, async () => {
            await expect(client.analysisCatalog("PRIVATE_QUERY", 1, 2)).rejects.toMatchObject({
              status: 503,
              code: "SEMANTIC_CONFIG_MISSING",
            });
          }),
        ),
      ),
    );
    expect(events).toHaveLength(3);
    expect(events[0]?.fields.request_id).toBe("12345678-1234-4321-8000-123456789abc");
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
    const { issues } = diagnosticAssessment(diagnostic(events));
    expect(issues).toHaveLength(2);
    expect(issues.find((i) => i.tool_call_id === "a")).toMatchObject({
      explanation: "指标语义配置文件不存在",
      count: 2,
    });
    expect(issues.find((i) => i.tool_call_id === "b")?.count).toBe(1);
  });
  it("区分传输失败、错误响应和无具体原因的 500", async () => {
    const { events, scope } = captured();
    const client = new BackendClient("http://localhost", "unused", 1000);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(
          new TypeError("offline", {
            cause: Object.assign(new Error("offline"), { code: "ECONNREFUSED" }),
          }),
        )
        .mockResolvedValueOnce(new Response("not json"))
        .mockResolvedValueOnce(Response.json({ code: "INTERNAL_SERVER_ERROR" }, { status: 500 })),
    );
    await withDiagnostic(scope, async () => {
      for (let n = 0; n < 3; n++)
        await expect(client.analysisCatalog("test", 1, 2)).rejects.toThrow();
    });
    expect(events.map((e) => e.fields.error_code)).toEqual([
      "BACKEND_CONNECTION_FAILED",
      "BACKEND_RESPONSE_INVALID",
      "INTERNAL_SERVER_ERROR",
    ]);
    expect(diagnosticAssessment(diagnostic(events)).issues[2]?.explanation).not.toContain("配置");
  });
  it("模型重试成功不代表同轮工具恢复，缺失步骤不匹配", () => {
    const { recorder, events } = captured();
    recorder.record("model.call.start", { step: 1, model_call_id: "m" }, "info");
    recorder.record(
      "model.stream.end",
      { model_call_id: "m", error_code: "MODEL_FIRST_RESPONSE_TIMEOUT" },
      "failed",
    );
    recorder.record(
      "tool.finished",
      { model_call_id: "m", result_status: "ARGUMENT_ERROR" },
      "failed",
    );
    recorder.record(
      "model.stream.end",
      { model_call_id: "n", error_code: "MODEL_STREAM_FAILED" },
      "failed",
    );
    recorder.record("retry.end", {}, "success");
    recorder.record("retry.end", { step: 1 }, "success");
    const { issues } = diagnosticExplanation(diagnostic(events));
    expect(issues.map((i) => i.recovery_event_id)).toEqual(["6", null, null]);
  });
});
