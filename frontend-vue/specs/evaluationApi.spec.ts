import { afterEach, describe, expect, it, vi } from "vitest"
import { clearAccessToken, getAccessToken, setAccessToken } from "../src/lib/authSession"
import { evaluationApi } from "../src/lib/evaluationApi"
import { runFixture } from "./evaluationFixtures"

afterEach(() => {
  clearAccessToken()
  vi.unstubAllGlobals()
})

describe("测评接口边界", () => {
  it("删除使用当前身份、问题集版本和独立资源地址，并接受204空响应", async () => {
    setAccessToken("delete-token")
    const calls: Array<{
      path: string
      method?: string
      body?: BodyInit | null
      auth: string | null
    }> = []
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
      calls.push({
        path,
        method: init.method,
        body: init.body,
        auth: new Headers(init.headers).get("Authorization"),
      })
      return Promise.resolve(new Response(null, { status: 204 }))
    })
    await evaluationApi.deleteDataset(runFixture().dataset)
    await evaluationApi.deleteRun("run/a")
    expect(calls).toEqual([
      {
        path: "/agent-api/evaluations/datasets/dataset-a",
        method: "DELETE",
        body: '{"version":1}',
        auth: "Bearer delete-token",
      },
      {
        path: "/agent-api/evaluations/runs/run%2Fa",
        method: "DELETE",
        body: undefined,
        auth: "Bearer delete-token",
      },
    ])
  })
  it("接纳删除未完成状态，供刷新后继续处理", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(runFixture({ status: "deleting" }))))
    expect((await evaluationApi.getRun("run-a")).status).toBe("deleting")
  })
  it("使用同源接口和内存身份，保留服务端错误", async () => {
    setAccessToken("isolated-test-token")
    let requestedUrl = ""
    let requestedAuth = ""
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      requestedUrl = url
      requestedAuth = new Headers(init.headers).get("Authorization") ?? ""
      return Promise.resolve(
        new Response(JSON.stringify({ error: "问题集版本已变化" }), { status: 409 }),
      )
    })
    await expect(evaluationApi.listDatasets()).rejects.toThrow("问题集版本已变化")
    expect(requestedUrl).toBe("/agent-api/evaluations/datasets")
    expect(requestedAuth).toBe("Bearer isolated-test-token")
  })
  it("旧身份请求迟到的401不能清掉新身份", async () => {
    setAccessToken("old-token")
    vi.stubGlobal("fetch", () => {
      setAccessToken("new-token")
      return Promise.resolve(new Response(JSON.stringify({ error: "登录已过期" }), { status: 401 }))
    })
    await expect(evaluationApi.listRuns()).rejects.toThrow("登录已过期")
    expect(getAccessToken()).toBe("new-token")
  })
  it("本次身份失效时清理令牌，不把错误响应视为列表空态", async () => {
    setAccessToken("expired-token")
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(JSON.stringify({ error: "登录已过期" }), { status: 401 })),
    )
    await expect(evaluationApi.listRuns()).rejects.toThrow("登录已过期")
    expect(getAccessToken()).toBeNull()
  })
  it("拒绝未知执行状态，不默认显示成功", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(JSON.stringify({ id: "run", status: "unknown" }))),
    )
    await expect(evaluationApi.getRun("run")).rejects.toThrow("无法识别")
  })
  it("拒绝格式错误的时序，真实模型耗时数组保持原值", async () => {
    const run = runFixture()
    const result = {
      status: "completed",
      user_entry_id: "entry",
      operation_id: "operation",
      run_status: "completed",
      answer_status: "delivered",
      error_code: null,
      error_message: null,
      timings_ms: { model_calls: [120, 240] },
    }
    const valid = { ...run, turns: run.turns.map((turn) => ({ ...turn, result })) }
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify(valid))))
    expect((await evaluationApi.getRun(run.id)).turns[0]?.result?.timings_ms.model_calls).toEqual([
      120, 240,
    ])
    const invalid = {
      ...valid,
      turns: valid.turns.map((turn) => ({
        ...turn,
        result: { ...result, timings_ms: { model_calls: "unknown" } },
      })),
    }
    vi.stubGlobal("fetch", () => Promise.resolve(new Response(JSON.stringify(invalid))))
    await expect(evaluationApi.getRun(run.id)).rejects.toThrow("无法识别")
  })
})

it("接纳中的轮次保留已落盘身份，不误判为终态或拒绝响应", async () => {
  const run = runFixture({ status: "running", finished_at: null })
  const result = {
    status: "running",
    user_entry_id: "accepted-user-entry",
    operation_id: "accepted-operation",
    run_status: null,
    answer_status: null,
    error_code: null,
    error_message: null,
    timings_ms: {},
  }
  const response = {
    ...run,
    turns: run.turns.map((turn) => ({ ...turn, status: "running", result })),
  }
  vi.stubGlobal("fetch", () => Promise.resolve(Response.json(response)))
  const received = await evaluationApi.getRun(run.id)
  expect(received.turns[0]?.result).toEqual(result)
  expect(received.turns[0]?.status).toBe("running")
})

it("复核只展示可用的三项改写片段，明细缺记录时不推断", async () => {
  const note = { before: "原片段", after: "已省略", reason: "缺少依据" }
  const turn = runFixture().turns[0]
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        turn,
        messages: [],
        revision_notes: [{ ...note, other: "仅投影三项" }, { before: "缺少终稿" }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ turn, messages: [] }))
  vi.stubGlobal("fetch", fetch)
  expect((await evaluationApi.getTurn("run", "turn")).revision_notes).toEqual([note])
  expect((await evaluationApi.getTurn("run", "turn")).revision_notes).toBeUndefined()
})

it("报告回执独立解码，忽略历史空缺、不完整字段和额外自报的业务结论", async () => {
  const turn = runFixture().turns[0]
  const labels = { query: "查询完成", delivery: "部分交付", interpretation: "解读待模型核对" }
  const details = (report_labels: unknown) => Response.json({ turn, messages: [], report_labels })
  vi.stubGlobal(
    "fetch",
    vi.fn()
      .mockResolvedValueOnce(details({ ...labels, review: "业务通过" }))
      .mockResolvedValueOnce(details({ query: "查询完成" }))
      .mockResolvedValueOnce(details(undefined)),
  )
  expect((await evaluationApi.getTurn("run", "turn")).report_labels).toEqual(labels)
  expect((await evaluationApi.getTurn("run", "turn")).report_labels).toBeUndefined()
  expect((await evaluationApi.getTurn("run", "turn")).report_labels).toBeUndefined()
})

it("按原执行身份请求复评，接收半分、待复核并拒绝非法档位", async () => {
  const turn = runFixture().turns[0]
  let score: number | null = 0.5
  const fetcher = vi.fn(() =>
    Promise.resolve(
      Response.json({
        ...turn,
        criteria: "标准",
        category: "查询",
        ai_score: { score, model: "judge", reason: "", updated_at: "2026-01-01" },
      }),
    ),
  )
  vi.stubGlobal("fetch", fetcher)
  const result = await evaluationApi.rejudgeTurn("run/1", "q/1")
  expect(fetcher).toHaveBeenCalledWith(
    "/agent-api/evaluations/runs/run%2F1/turns/q%2F1/rejudge",
    expect.objectContaining({ method: "POST" }),
  )
  expect(result.ai_score?.score).toBe(0.5)
  expect(result.criteria).toBe("标准")
  score = null
  expect((await evaluationApi.rejudgeTurn("run/1", "q/1")).ai_score?.score).toBeNull()
  score = 0.8
  await expect(evaluationApi.rejudgeTurn("run/1", "q/1")).rejects.toThrow("无法识别")
})
