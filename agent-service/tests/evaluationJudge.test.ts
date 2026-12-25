import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { evaluationJudgeModel, judgeEvaluationTurn } from "../src/evaluation/judge.js";
import { buildJudgeMaterials } from "../src/evaluation/judgeMaterials.js";
import type { EvaluationTurn } from "../src/evaluation/types.js";
import { loadRuntimeConfig } from "../src/nacosConfig.js";
import type { ProjectedMessage } from "../src/sessionProjection.js";

// 仅替换模型网关，走实际 SDK、鉴权头、流式响应和裁判校验。
function gateway(content: string, finish = "stop") {
  const chunk = (delta: Record<string, string>, reason: string | null) =>
    `data: ${JSON.stringify({
      id: "judge",
      object: "chat.completion.chunk",
      created: 1,
      model: "test",
      choices: [{ index: 0, delta, finish_reason: reason }],
    })}\n\n`;
  const transport = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(
      chunk({ reasoning_content: "内部推理片段" }, null) +
        chunk({ content }, null) +
        chunk({}, finish) +
        "data: [DONE]\n\n",
      {
        headers: { "Content-Type": "text/event-stream" },
      },
    ),
  );
  vi.stubGlobal("fetch", transport);
  return transport;
}

function fixture() {
  const config = loadConfig({
    AGENT_MODEL_NAME: "inquiry",
    AGENT_MODEL_BASE_URL: "https://gateway.test/v1",
    AGENT_MODEL_API_KEY: "fixture-only",
    AGENT_MODEL_AUTH_HEADER: "accessKey",
    AGENT_MODEL_AUTH_PREFIX: "",
    AGENT_MODEL_EXTRA_BODY: JSON.stringify({
      model: "other",
      messages: [],
      tool_choice: "required",
      tools: [{}],
      enable_thinking: false,
    }),
  });
  const turn: EvaluationTurn = {
    id: "second",
    group_id: "g",
    question: "上期呢？",
    expected: "核查上期口径及单位",
    status: "completed",
    session_id: "s",
    request_id: "q",
    started_at: null,
    finished_at: null,
    result: {
      user_entry_id: "u",
      operation_id: "o",
      run_status: "completed",
      answer_status: "ok",
      status: "completed",
      error_code: null,
      error_message: null,
      timings_ms: {},
    },
    review: null,
  };
  const answer = "上期为 32.40 万元。";
  const messages: ProjectedMessage[] = [
    { role: "user", text: turn.question, entry_id: "u", timestamp: null },
    {
      role: "assistant",
      text: "未交付草稿",
      tools: ["analysis_read"],
      entry_id: "draft",
      timestamp: null,
    },
    {
      role: "tool",
      tool: "analysis_read",
      tool_call_id: "read",
      entry_id: "t",
      timestamp: null,
      is_error: false,
      details: {
        kind: "analysis_evidence",
        status: "succeeded",
        run_ref: "r",
        org_codes: ["A"],
        org_names: ["甲行"],
        evidence_items: [
          {
            type: "fact",
            ref: "r.f1",
            metric_name: "净利润",
            org_name: "甲行",
            date: "2026-02-28",
            unit: "万元",
            value: "32.40",
            sql: "内部查询",
          },
        ],
        privateData: "内部字段",
      },
    },
    {
      role: "tool",
      tool: "analysis_answer",
      tool_call_id: "deliver",
      entry_id: "v",
      timestamp: null,
      is_error: false,
      details: {
        kind: "business_report",
        status: "succeeded",
        answer_policy: "verified_report_v1",
        report: {},
        public_answer: answer,
        result_completeness: "complete",
        query_execution: { status: "completed" },
        run_refs: ["r"],
      },
    },
    { role: "assistant", text: answer, tools: [], entry_id: "a", timestamp: null },
  ];
  return { config, turn, messages, history: [], signal: new AbortController().signal };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("测评裁判独立于人工结论", () => {
  it("通过启动配置选用同网关模型，未指定时取运行快照，Nacos 数据库模式也保留裁判名", async () => {
    expect(evaluationJudgeModel(fixture().config)).toBe("inquiry");
    const config = await loadRuntimeConfig(
      {
        NACOS_CONFIG_ENABLED: "true",
        NACOS_CONFIG_GROUP: "test",
        NACOS_SERVER_ADDR: "config.test",
        BUSINESS_CONFIGURATION_STORAGE: "database",
      },
      (url) => {
        const runtime = typeof url === "string" && url.includes("agent_runtime");
        return Promise.resolve(
          Response.json({
            code: 0,
            data: {
              content: JSON.stringify(
                runtime ? { AGENT_EVALUATION_JUDGE_MODEL: " alternate " } : {},
              ),
            },
          }),
        );
      },
    );
    expect(evaluationJudgeModel(config)).toBe("alternate");
  });

  it("传递同组必要前文、正式答案和真实回执，保留原始精度，排除工具私有字段、草稿和敏感内容", async () => {
    const input = fixture();
    input.config.evaluationJudgeModel = "alternate";
    input.turn.category = "追问";
    input.turn.criteria = "以正式单位为准。联系人：某甲";
    const transport = gateway('{"score":0.5,"reason":"缺少统计时点。"}');
    const prior: ProjectedMessage[] = [
      { role: "user", text: "查询本期利润", entry_id: "prior", timestamp: null },
      {
        role: "assistant",
        text: "上文的可见答复",
        tools: [],
        entry_id: "prior-answer",
        timestamp: null,
      },
    ];
    const result = await judgeEvaluationTurn({
      ...input,
      history: [{ question: "查询本期利润", messages: prior }],
    });
    expect(result).toMatchObject({ model: "alternate", score: 0.5, reason: "缺少统计时点。" });
    expect(transport).toHaveBeenCalledTimes(1);
    const request = transport.mock.calls[0];
    if (!request) throw new Error("未请求裁判");
    const req = new Request(...request);
    expect(req.headers.get("accessKey")).toBe("fixture-only");
    const body: unknown = await req.json();
    expect(body).toMatchObject({ model: "alternate", enable_thinking: false });
    const payload = JSON.stringify(body);
    for (const field of [
      "上文的可见答复",
      "查询本期利润",
      "上期呢",
      "正式单位为准",
      "追问",
      "净利润",
      "甲行",
      "2026-02-28",
      "32.40",
      "上期为",
      "核查上期口径",
    ])
      expect(payload).toContain(field);
    expect(payload).not.toMatch(
      /未交付草稿|内部查询|内部字段|某甲|tool_choice|"tools"|fixture-only/u,
    );
    expect(input.config.model.name).toBe("inquiry");
    expect(input.turn.review).toBeNull();
  });

  it.each([0, 1, null])("保留合法评分 %s，包含未能判定的返回", async (score) => {
    gateway(JSON.stringify({ score, reason: "按评分依据复核。" }));
    expect(await judgeEvaluationTurn(fixture())).toMatchObject({
      score,
      model: "inquiry",
      reason: "按评分依据复核。",
    });
  });

  it.each([
    '{"score":0.8,"reason":"越界"}',
    '{"score":"1","reason":"类型错误"}',
    '{"score":1,"reason":""}',
    '{"score":1,"reason":"<think>内部文本</think>"}',
    '{"score":1,"reason":"fixture-only"}',
    "无法评分",
  ])("评分响应无效须待核，不保存模型原始输出 %s", async (content) => {
    gateway(content);
    const result = await judgeEvaluationTurn(fixture());
    expect(result.score).toBeNull();
    expect(result.reason).not.toMatch(/越界|类型错误|内部文本|fixture-only/u);
  });

  it("被截断的合法 JSON 也不能记分", async () => {
    gateway('{"score":1,"reason":"完整"}', "length");
    expect((await judgeEvaluationTurn(fixture())).score).toBeNull();
  });

  it("空依据、未授权、失败、错轮、缺少真实回执均不向外发送材料", async () => {
    const transport = gateway('{"score":1,"reason":"完整"}');
    const input = fixture();
    const denied: ProjectedMessage = {
      role: "tool",
      tool: "read",
      tool_call_id: "forbidden",
      is_error: true,
      entry_id: "restricted",
      timestamp: null,
      details: { history_redacted: true },
    };
    const cases = [
      { ...input, turn: { ...input.turn, expected: "" } },
      { ...input, messages: [...input.messages, denied] },
      { ...input, messages: input.messages.filter((m) => m.role !== "tool") },
      { ...input, messages: input.messages.filter((m) => m.entry_id !== "t") },
      {
        ...input,
        messages: input.messages.map((m) =>
          m.role === "user" ? { ...m, entry_id: "different" } : m,
        ),
      },
      { ...input, history: [{ question: "之前", messages: [denied] }] },
    ];
    for (const test of cases) expect((await judgeEvaluationTurn(test)).score).toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });

  it("优先用回执身份关联，保留正式大额原值、比例编码和当前显示答案", async () => {
    const input = fixture();
    const ref = "run-203604300123456789";
    const query = input.messages[2],
      report = input.messages[3],
      final = input.messages[4];
    if (query?.role !== "tool" || report?.role !== "tool" || final?.role !== "assistant")
      throw new Error("投影错误");
    query.details = {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: ref,
      metric_descriptors: [
        { code: "C", name: "利润率", value_encoding: "ratio", unit: "%", value_basis: "本期" },
      ],
      evidence_items: [
        {
          type: "fact",
          metric_code: "C",
          org_name: "甲行",
          date: "2026-02-28",
          value: "0.083000",
          display: "8.3%",
        },
        {
          type: "fact",
          metric_name: "存款",
          org_name: "甲行",
          date: "2026-02-28",
          unit: "元",
          value: "2356712084123.8500",
        },
      ],
    };
    report.details = {
      kind: "business_report",
      status: "succeeded",
      answer_policy: "verified_report_v1",
      run_refs: [ref],
      report: {},
      public_answer: "发布前内容",
    };
    final.text = "**当前已交付答复**";
    const transport = gateway('{"score":1,"reason":"口径与正式回执一致"}');
    expect((await judgeEvaluationTurn(input)).score).toBe(1);
    const call = transport.mock.calls[0];
    if (!call) throw new Error("未调用裁判");
    const body = await new Request(...call).text();
    for (const text of [
      "当前已交付答复",
      "2356712084123.8500",
      "0.083000",
      "ratio",
      "利润率",
      "本期",
      "8.3%",
    ])
      expect(body).toContain(text);
    expect(body).not.toContain(ref);
    expect(body).not.toContain("发布前内容");
  });

  it("按上海时区保留原问和前文执行日，非空回执保留请求区间与取数策略", () => {
    const input = fixture();
    const query = input.messages[2];
    if (query?.role !== "tool") throw new Error("投影错误");
    query.details = {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: "r",
      requested_start: "2026-02-01",
      requested_end: "2026-02-28",
      date_selection: "latest_in_range",
      checked_on: "2026-03-01",
      evidence_items: [
        { type: "fact", metric_name: "净利润", date: "2026-02-27", value: "32.40", unit: "万元" },
      ],
    };
    input.turn.started_at = "2026-02-28T16:01:00.000Z";
    const history = [
      { question: "前文", messages: input.messages, started_at: "2026-02-28T15:59:00.000Z" },
    ];
    const payload = buildJudgeMaterials({ ...input, history });
    expect(payload).toContain(
      '"query_periods":[{"date_selection":"latest_in_range","requested_start":"2026-02-01"',
    );
    for (const item of [
      '"business_date":"2026-03-01"',
      '"business_date":"2026-02-28"',
      '"requested_start":"2026-02-01"',
      '"requested_end":"2026-02-28"',
      '"checked_on":"2026-03-01"',
      "latest_in_range",
      "2026-02-27",
    ])
      expect(payload).toContain(item);
    input.turn.started_at = "2026-03-31T16:01:00.000Z";
    expect(buildJudgeMaterials({ ...input, history })).toContain('"business_date":"2026-04-01"');
    input.turn.started_at = null;
    expect(buildJudgeMaterials(input)).not.toContain('"business_date"');
  });

  it("仅保留正式回执可对应的长金额，错误一位和个人号码不能伪装成同一金额", () => {
    const input = fixture();
    const query = input.messages[2],
      final = input.messages[4];
    if (query?.role !== "tool" || final?.role !== "assistant") throw new Error("投影错误");
    query.details = {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: "r",
      evidence_items: [
        { type: "fact", metric_name: "存款", unit: "元", value: "12345678901.00" },
        { type: "fact", metric_name: "贷款", unit: "万元", value: "82345678916.10" },
      ],
    };
    final.text =
      "存款 12345678901 元，贷款 **82345678916.10** 万元。手机 13900000001、账号 6220000000000001、身份证号 110000000000000000。";
    const ok = buildJudgeMaterials(input);
    expect(ok).toContain("存款 12345678901 元");
    expect(ok).toContain("**82345678916.10** 万元");
    expect(ok).not.toMatch(/13900000001|6220000000000001|110000000000000000/u);
    final.text = final.text.replace("12345678901", "12345678902");
    const wrong = buildJudgeMaterials(input);
    expect(wrong).not.toEqual(ok);
    expect(wrong).not.toContain("12345678902");
    final.text = "账号 12345678901，存款 12345678901 亿元。";
    expect(buildJudgeMaterials(input)).not.toContain("账号 12345678901");
    expect(buildJudgeMaterials(input)).not.toContain("存款 12345678901 亿元");
  });

  it("原值使用来源倍率，机构按相同下标核实，不传内部编码或思考片段", async () => {
    const input = fixture();
    const query = input.messages[2];
    if (query?.role !== "tool") throw new Error("投影错误");
    const descriptor = {
      code: "C",
      name: "指标占比",
      value_policy: "source_raw_v1",
      value_encoding: "percent",
      source_value_encoding: "ratio",
    };
    const source = {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: "r",
      org_codes: ["org_1", "org_2"],
      org_names: ["甲机构", "乙机构"],
      metric_descriptors: [descriptor],
      evidence_items: [
        {
          type: "fact",
          org_code: "org_2",
          metric_code: "C",
          value: "0.03400",
          value_encoding: "percent",
          unit: "%",
        },
      ],
    };
    query.details = source;
    input.config.model.extraBody.thinking = {
      type: "disabled",
      reasoning_content: "隐藏的内部参数",
    };
    input.config.model.extraBody.chat_template_kwargs = {
      enable_thinking: false,
      other: "私有配置",
    };
    const transport = gateway('{"score":1,"reason":"来源倍率一致"}');
    const result = await judgeEvaluationTurn(input);
    expect(result.score).toBe(1);
    expect(JSON.stringify(result)).not.toContain("内部推理片段");
    const call = transport.mock.calls[0];
    if (!call) throw new Error("未调用裁判");
    const body = await new Request(...call).text();
    expect(body).toContain("乙机构");
    expect(body).toContain('\\"ratio\\"');
    expect(body).not.toMatch(/甲机构|org_2|org_1|隐藏的内部参数|私有配置|\\"percent\\"/u);
    for (const invalid of [
      { ...source, metric_descriptors: [{ ...descriptor, source_value_encoding: undefined }] },
      { ...source, org_names: ["甲机构"] },
      { ...source, org_codes: ["org_2", "org_2"] },
      { ...source, org_codes: ["org_1", "org_3"] },
    ]) {
      query.details = invalid;
      expect((await judgeEvaluationTurn(input)).score).toBeNull();
    }
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("可判断正常查空的说明，不能把回执缺失当作零行", async () => {
    const input = fixture();
    const query = input.messages[2];
    if (query?.role !== "tool") throw new Error("投影错误");
    query.details = {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: "r",
      row_count: 0,
      org_names: ["甲行"],
      metric_descriptors: [{ code: "C", name: "余额" }],
      gaps: ["未取得相应期间数据"],
    };
    const transport = gateway('{"score":0,"reason":"缺数时不应补写数值"}');
    expect((await judgeEvaluationTurn(input)).score).toBe(0);
    const call = transport.mock.calls[0];
    if (!call) throw new Error("未调用裁判");
    const body = await new Request(...call).text();
    for (const text of ["余额", "甲行", "未取得相应期间数据"]) expect(body).toContain(text);
    query.details = {
      kind: "analysis_evidence",
      status: "succeeded",
      run_ref: "r",
      evidence_items: [{ unapproved: "私有数据" }],
    };
    expect((await judgeEvaluationTurn(input)).score).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("澄清使用已交付回执与待确认条件，无需虚构取数结果或标准答案", async () => {
    const input = fixture();
    input.turn.expected = "";
    input.turn.criteria = "应当询问机构范围";
    const reply = input.messages[3],
      final = input.messages[4];
    if (reply?.role !== "tool" || final?.role !== "assistant") throw new Error("投影错误");
    final.text = "请确认机构范围。";
    reply.details = {
      kind: "conversation_reply",
      status: "answered",
      reply_type: "clarification",
      missing: ["organization"],
      answer: final.text,
      history_sources: { tasks: [], organizationScopes: [["不应提供的内部编号"]] },
    };
    input.messages = input.messages.filter((m) => m.entry_id !== "t");
    const transport = gateway('{"score":1,"reason":"已澄清必要条件"}');
    expect((await judgeEvaluationTurn(input)).score).toBe(1);
    const call = transport.mock.calls[0];
    if (!call) throw new Error("未调用裁判");
    const body = await new Request(...call).text();
    expect(body).toContain("organization");
    expect(body).not.toContain("不应提供的内部编号");
  });

  it("取消传给真实请求，首次响应超时也不记分", async () => {
    for (const cancel of [true, false]) {
      const input = fixture();
      input.config.modelFirstResponseTimeoutMs = cancel ? 3000 : 50;
      const controller = new AbortController();
      let start: (signal: AbortSignal) => void = () => {};
      const started = new Promise<AbortSignal>((resolve) => {
        start = resolve;
      });
      vi.stubGlobal(
        "fetch",
        (_url: unknown, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            if (!init?.signal) throw new Error("未传递取消");
            const signal = init.signal;
            start(signal);
            signal.addEventListener("abort", () => reject(new Error("网关内部错误信息")), {
              once: true,
            });
          }),
      );
      const pending = judgeEvaluationTurn({ ...input, signal: controller.signal });
      const signal = await started;
      if (cancel) controller.abort();
      const result = await pending;
      expect(signal.aborted).toBe(true);
      expect(result.score).toBeNull();
      expect(result.reason).not.toContain("内部错误");
    }
  });
});
