import { describe, expect, it, vi } from "vitest";
import { orgCatalog, orgCatalogModelView } from "../src/business-context/orgCatalog.js";
import type { AskMetricRequestContext } from "../src/requestContext.js";

describe("机构目录请求", () => {
  it("仅消除行内重复，保留同名机构、跨行相同别名和原始授权目录", () => {
    const aliases = ["甲银行", "甲", "甲", "乙银行", "001"];
    const items = [
      {code: "001", name: "甲银行", aliases: [...aliases]},
      {code: "002", name: "乙银行", aliases: ["甲", "001"]},
      {code: "003", name: "甲银行", aliases: []},
    ];
    expect(orgCatalogModelView({items})).toEqual({
      columns: ["code", "name", "aliases"],
      rows: [["001", "甲银行", ["甲", "乙银行"]], ["002", "乙银行", ["甲", "001"]], ["003", "甲银行", []]],
    });
    expect(items[0]?.aliases).toEqual(aliases);
    expect(orgCatalogModelView({items: [], status: "temporary_error"})).toMatchObject({status: "temporary_error", rows: []});
  });

  it("把当前请求的取消信号传给后端", async () => {
    const signal = new AbortController().signal;
    const backend = {
      orgCatalog: vi.fn((options?: { signal?: AbortSignal }) => {
        void options;
        return Promise.resolve({ items: [] });
      }),
    };
    const request = {
      backend,
      requestId: "request-1",
      sessionId: "session-1",
      operationId: "operation-1",
    } as unknown as AskMetricRequestContext;
    await orgCatalog(request, signal);

    expect(backend.orgCatalog).toHaveBeenCalledWith({ signal });
  });
});
