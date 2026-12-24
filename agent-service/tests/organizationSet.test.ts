import {describe, expect, it} from "vitest";
import {calculateScope, resolveOperands, scopeFacts} from "../src/business-context/organizationSet.js";
import {historySources} from "../src/historySources.js";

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
});
