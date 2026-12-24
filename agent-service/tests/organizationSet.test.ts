import {describe, expect, it} from "vitest";
import {calculateScope, resolveOperands, scopeFacts} from "../src/business-context/organizationSet.js";
import {historySources} from "../src/historySources.js";
import {queryLogTrace} from "../src/queryLogTrace.js";

describe("机构运算只使用当前授权和明确引用", () => {
  const allowed = ["A","B","C"];
  const prior = new Map([["h2.result",["B","A"]],["h1.result",["C","B"]]]);
  it.each([
    ["union",["B","A","C"]], ["difference",["A"]], ["intersection",["B"]],
    ["contains",["B","A"]], ["compare",["B","A"]],
  ] as const)("%s 不改变基数和顺序", (operator,expected) => {
    const calc = resolveOperands({operator,left:"h2.result",right:"previous_result"},allowed,prior)!;
    expect(calculateScope(calc).result).toEqual(expected);
    expect(calculateScope(calc)).toMatchObject({common:["B"],onlyLeft:["A"],onlyRight:["C"]});
    expect(scopeFacts(calc,new Map(),true)).toMatchObject({result_count:expected.length});
    expect(JSON.stringify(scopeFacts(calc,new Map(),true))).not.toContain("organizations");
  });
  it("缺失、撤权、空集和多填参数分别处理", () => {
    const op = {operator:"select",left:"previous_result"} as const;
    expect(resolveOperands(op,allowed,new Map())).toBeUndefined();
    expect(resolveOperands(op,["B"],prior)).toBeUndefined();
    expect(resolveOperands({...op,right:"authorized"},allowed,prior)).toBeUndefined();
    expect(resolveOperands(op,allowed,prior,["A"])).toBeUndefined();
    expect(resolveOperands(op,allowed,new Map([["h1.result",[]]]))).toEqual({operator:"select",left:[],right:[]});
  });
  it("交集为空也核验两个操作数，不能伪造历史结果", () => {
    const sources = {tasks:[],organizationScopes:[],calculation:{operator:"intersection",left:["A"],right:["B"]}};
    const read = (history_sources:unknown) => historySources([{kind:"conversation_reply",status:"answered",history_sources}],()=>{throw Error("invalid");});
    expect(read(sources).organizationScopes.flat()).toEqual(["A","B"]);
    expect(()=>read({...sources,organizationScopes:[["A"]]})).toThrow("invalid");
  });
  it("后台比对纯数量不覆盖原文，不将包含核对或目录数当成结果家数", () => {
    const details = {kind:"conversation_reply",status:"answered",answer_origin:"model",reply_type:"organization_scope",
      summary_only:true,answer:"3家",history_sources:{organizationScopes:[["A","B"]]}};
    const trace = (extra={})=>queryLogTrace([{role:"tool",tool:"respond_without_business_action",tool_call_id:"c",
      timestamp:0,entry_id:"a",is_error:false,details:{...details,...extra}}],"op");
    expect(trace()?.answer_quality).toMatchObject({origin:"模型原文",review:["纯数量答复与机构集合计数不一致"]});
    expect(details.answer).toBe("3家");
    expect(trace({answer:"2家"})?.answer_quality?.review).toEqual([]);
    expect(trace({answer:"共3家，扣除1家后还剩2家。"})?.answer_quality?.review).toHaveLength(1);
    expect(trace({metric_request:{mode:"examples"}})?.answer_quality?.review).toEqual([]);
    expect(trace({history_sources:{...details.history_sources,calculation:{operator:"contains"}}})?.answer_quality?.review).toEqual([]);
    expect(trace({history_redacted:true})).toBeUndefined();
  });
});
