import { afterEach, expect, it, vi } from "vitest";
import { BackendClient } from "../src/backendClient.js";
import { createInquiryQueryTools } from "../src/inquiry/queryTools.js";
import { createTopicQueryTool } from "../src/inquiry/topics/tool.js";
import { MemoryCommandBridge, runTool, testRequestContext } from "../src/tools/testUtils.js";
afterEach(() => vi.unstubAllGlobals());
it("名称解析仅对显式开启的目录请求生效，原编码请求保持兼容", async () => {
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", (_url: string, init: RequestInit) => {
    if (typeof init.body !== "string") throw new Error("目录绑定请求应为 JSON 字符串");
    requests.push(JSON.parse(init.body));
    return Promise.resolve(Response.json({ items: [] }));
  });
  const client = new BackendClient("http://offline.invalid", "unit-test", 100);
  await client.analysisBindMetrics(["测试余额"], { resolveTerms: true });
  await client.analysisBindMetrics(["M1"], { includeComparisons: true });
  expect(requests).toEqual([
    { metric_codes: ["测试余额"], resolve_terms: true },
    { metric_codes: ["M1"], include_comparisons: true },
  ]);
});
function waitingForAbort() {
  vi.stubGlobal(
    "fetch",
    (_url: string, { signal }: RequestInit) =>
      new Promise((_resolve, reject) => {
        signal!.addEventListener("abort", () => reject(signal!.reason as Error), { once: true });
      }),
  );
}
it("后端自身超时使用可恢复的服务错误，保留调用者取消", async () => {
  waitingForAbort();
  const client = new BackendClient("http://offline.invalid", "unit-test", 5);
  await expect(client.getMe()).rejects.toMatchObject({ status: 504 });
  const caller = new AbortController();
  const pending = client.getMe({ signal: caller.signal });
  caller.abort();
  await expect(pending).rejects.toBe(caller.signal.reason);
});
it("连接被拒绝使用与服务不可用一致的错误协议", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.reject(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error(), { code: "ECONNREFUSED" }),
      }),
    ),
  );
  await expect(
    new BackendClient("http://offline.invalid", "unit-test", 100).getMe(),
  ).rejects.toMatchObject({ status: 503 });
});

it.each([401, 403])("HTTP %s 保留权限失败，避免进入服务恢复", async (status) => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status })));
  await expect(
    new BackendClient("http://offline.invalid", "unit-test", 100).getMe(),
  ).rejects.toMatchObject({ status });
});

it("主题服务连接超时通过正常工具入口返回可恢复缺口", async () => {
  waitingForAbort();
  const backend = new BackendClient("http://offline.invalid", "unit-test", 5);
  const query = createInquiryQueryTools().find((tool) => tool.name === "metric_query")!;
  const result: unknown = await runTool(
    createTopicQueryTool(query),
    {
      topic_id: "finance",
      scope: "named",
      org_names: ["甲行"],
      date: "2026-07-31",
    },
    testRequestContext(backend, new MemoryCommandBridge()),
  );
  expect(result).toMatchObject({ details: { code: "TOPIC_NOT_AVAILABLE" } });
});
