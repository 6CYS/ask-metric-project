"""复用已授权分析事实作同指标比较或金额测算，计算与存储共用已有计算服务。"""

from copy import deepcopy
from decimal import Decimal
from typing import Annotated, Literal, NoReturn, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ask_metric.application.analysis_report_view import validated_report_atoms
from ask_metric.application.calculation_service import AmountBasis
from ask_metric.application.metric_semantics import MetricSemantics, digest
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.calculation import (
    CalculationExpression,
    CalculationRequest,
    CalculationScope,
    FactBinding,
    Name,
)
from ask_metric.domain.metric_value_semantics import comparison_encoding_confirmed
from ask_metric.domain.value_formatting import format_value
from ask_metric.domain.value_presentation import (
    MONEY_UNIT_SCALES,
    display_number,
    source_difference_value,
)


class CalculationReference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task_id: str = Field(min_length=1, max_length=128)
    calculation_id: str = Field(min_length=1, max_length=128)


FactRef = Annotated[str, Field(min_length=1, max_length=200)]


class AmountFormula(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expression: str = Field(min_length=1, max_length=512, pattern=r"^[a-zA-Z0-9_+*/() ,\t-]+$")
    display: Literal["decimal", "percent"] = "decimal"


class AnalysisCalculationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: str = Field(min_length=1, max_length=128)
    run_refs: list[str] = Field(min_length=1, max_length=6)
    current_ref: FactRef | None = None
    base_ref: FactRef | None = None
    bindings: dict[Name, FactRef] | None = Field(default=None, min_length=2, max_length=20)
    formulas: list[AmountFormula] | None = Field(default=None, min_length=1, max_length=10)
    calculation_context: CalculationScope

    @model_validator(mode="after")
    def one_calculation_mode(self) -> Self:
        if self.bindings or self.formulas:
            if not self.bindings or not self.formulas or self.current_ref or self.base_ref:
                raise ValueError("金额测算只提交 bindings 与 formulas，不混用同指标比较参数。")
        elif not self.current_ref or not self.base_ref:
            raise ValueError("同指标比较须同时提交 current_ref 和 base_ref。")
        return self


def reject(message: str, *, code: str = "ANALYSIS_CALCULATION_SOURCE") -> NoReturn:
    raise ApplicationError(code, message, status_code=422)


def comparison_inputs(
    service, actor, sources, atoms, current_ref, base_ref, *,
    semantics: MetricSemantics | None = None,
):
    current, base = atoms.get(current_ref), atoms.get(base_ref)
    if any(
        not item
        or item.get("type") != "fact"
        or not item.get("fact_id")
        or item.get("value") is None
        for item in (current, base)
    ):
        reject(
            "比较须使用有原始数值的两条事实引用，不能使用缺数、手填数值或派生判断。",
            code="ANALYSIS_CALCULATION_FACT_REQUIRED",
        )
    metrics = [
        metric
        for source in sources
        for metric in source["metric_descriptors"]
        if metric["code"] == current["metric_code"]
    ]
    if (
        current["metric_code"] != base["metric_code"]
        or not metrics
        or len({metric["binding_ref"] for metric in metrics}) != 1
    ):
        reject(
            "current_ref 与 base_ref 只比较同一正式指标及口径。跨指标的同日同口径"
            "金额测算请改用 bindings 和 formulas，直接绑定已有原始事实。本次未生成结果。",
            code="ANALYSIS_CALCULATION_METRIC_MISMATCH",
        )
    metric = metrics[0]
    current_semantics = semantics if semantics is not None else service.semantics(actor)
    current_semantics.resolve(metric["binding_ref"])
    if (
        not comparison_encoding_confirmed(metric)
        or current.get("unit") != metric["unit"]
        or base.get("unit") != metric["unit"]
    ):
        reject(
            "指标单位或百分比编码未确认，不能据名称或显示文字计算。",
            code="ANALYSIS_CALCULATION_UNIT_UNCONFIRMED",
        )
    if current["org_code"] != base["org_code"] and current["date"] != base["date"]:
        reject(
            "两条事实同时改变机构和日期，不能直接作为同口径差异；请先对齐其中一个维度。",
            code="ANALYSIS_CALCULATION_SCOPE_MISMATCH",
        )
    return metric, current, base


def comparison_atoms(result, metric, current, base):
    expected = {"difference": "current-base", "change_rate": "(current-base)/base"}
    items = result.get("results", [])
    if (
        not items
        or len({item["name"] for item in items}) != len(items)
        or "difference" not in {item["name"] for item in items}
        or any(expected.get(item["name"]) != item["expression"] for item in items)
    ):
        reject("所选计算不是完整的同指标比较回执。")
    atoms = []
    for item in items:
        difference = item["name"] == "difference"
        value = item["value"]
        if difference:
            value = source_difference_value(value, metric, result)
        display = (
            display_number(value, metric, difference=True)
            if difference
            else f"{item['display_value']}{item['unit']}"
        )
        atoms.append(
            {
                "ref": f"calculation.{result['calculation_id']}.{item['name']}",
                "type": "calculation",
                "name": item["name"],
                "value": value,
                "display": display,
                "unit": metric["unit"] if difference else item["unit"],
                "value_policy": metric.get("value_policy") if difference else "derived_v1",
                "value_encoding": metric.get("value_encoding") if difference else "ratio",
                "metric_code": metric["code"],
                "metric_name": metric["name"],
                "org_code": current["org_code"],
                "date": current["date"],
                "calculation_id": result["calculation_id"],
                "formula": item["expression"],
                "input_refs": [current["ref"], base["ref"]],
                "input_fact_refs": [current["fact_id"], base["fact_id"]],
            }
        )
    return atoms


def _amount_basis(semantics: MetricSemantics, sources: list[dict], inputs: dict) -> AmountBasis:
    facts = list(inputs.values())
    if not facts or any(
        not fact or fact.get("type") != "fact" or not fact.get("fact_id")
        or fact.get("value") is None for fact in facts
    ):
        reject("金额测算只能绑定已授权的原始取值。", code="ANALYSIS_CALCULATION_FACT_REQUIRED")
    if len({fact["date"] for fact in facts}) != 1:
        reject("金额测算须先对齐统计日。", code="ANALYSIS_CALCULATION_SCOPE_MISMATCH")
    unit = facts[0].get("unit")
    if not isinstance(unit, str) or unit not in MONEY_UNIT_SCALES:
        reject("测算须使用正式金额单位。", code="ANALYSIS_CALCULATION_UNIT_UNCONFIRMED")
    metrics: dict[str, dict] = {}
    for code in {fact["metric_code"] for fact in facts}:
        refs = {
            metric["binding_ref"] for source in sources
            for metric in source["metric_descriptors"] if metric["code"] == code
        }
        if len(refs) != 1:
            reject("同一指标存在不同的口径，请先按同一版本重新取数。")
        metrics[code] = semantics.resolve(next(iter(refs)))
    for fact in facts:
        metric = metrics[fact["metric_code"]]
        if (
            metric["code"] != fact["metric_code"] or metric.get("unit") != unit
            or unit != fact.get("unit") or metric.get("value_policy") == "source_raw_v1"
            or fact.get("value_policy") == "source_raw_v1"
        ):
            reject("测算须使用正式金额单位。", code="ANALYSIS_CALCULATION_UNIT_UNCONFIRMED")
    return AmountBasis(unit, {
        name: metrics[fact["metric_code"]].get("value_basis") for name, fact in inputs.items()
    })


def _formula_atoms(result, inputs, amount: AmountBasis):
    unit = amount.unit
    if (
        result.get("amount_unit") != unit or result.get("scope_policy") != "cross_org"
        or result.get("source_policy") != "conversation_snapshots" or not result.get("results")
    ):
        reject("测算回执与已授权口径不一致。")
    atoms = []
    for index, item in enumerate(result["results"], 1):
        variables = item["variables"]
        if (
            item["name"] != f"formula_{index}" or not variables
            or not set(variables) <= inputs.keys()
            or item["unit"] != ("%" if item["display"] == "percent" else unit)
        ):
            reject("测算结果与已授权输入不一致。")
        # 幂等重放和报告回读不重新求值，须按现行目录复核每条公式的输入。
        amount.validate(variables)
        facts = [inputs[name] for name in variables]
        orgs = {fact["org_code"] for fact in facts}
        # 跨行按参照比例测算时没有唯一归属机构，不签发正式指标或单行观测身份。
        atom = {
            "ref": f"calculation.{result['calculation_id']}.{item['name']}",
            "type": "calculation", "name": item["name"], "label": "测算结果",
            "value": item["value"], "unit": item["unit"], "value_policy": "derived_v1",
            "value_encoding": "ratio" if item["unit"] == "%" else None,
            "formula": item["expression"], "calculation_id": result["calculation_id"],
            "bindings": {name: inputs[name]["ref"] for name in variables},
            "input_refs": [fact["ref"] for fact in facts],
            "input_fact_refs": [fact["fact_id"] for fact in facts],
            "date": facts[0]["date"],
            **({"org_code": facts[0]["org_code"]} if len(orgs) == 1 else {}),
        }
        shown = format_value(atom, {}, None, user_display=True)
        if not shown:
            reject("测算回执缺少有效数值。")
        atoms.append({
            **atom, "display": shown["display"], "is_zero": Decimal(item["value"]).is_zero(),
        })
    return atoms


def _verify_inputs(result, inputs):
    originals = result.get("inputs", {})
    fields = ("fact_id", "value", "unit", "metric_code", "org_code", "date")
    if set(inputs) != set(originals) or any(
        not fact or any(fact.get(field) != originals[name].get(field) for field in fields)
        for name, fact in inputs.items()
    ):
        reject("计算输入与本次已授权事实不一致，不能引用其他数值。")


def _receipt(request, result, inputs, items, limitations):
    _verify_inputs(result, inputs)
    return {
        "kind": "metric_calculate",
        "status": "succeeded",
        "calculation_ref": {
            "task_id": result["task_id"],
            "calculation_id": result["calculation_id"],
        },
        "run_refs": request.run_refs,
        "evidence_items": items,
        "inputs": {
            name: {**result["inputs"][name], "ref": fact["ref"],
                   "display": fact.get("report_display", fact["display"])}
            for name, fact in inputs.items()
        },
        "limitations": limitations,
    }


def calculate_analysis_results(service, actor, request: AnalysisCalculationRequest, key: str):
    sources = [service.authorized_evidence(actor, ref) for ref in request.run_refs]
    if any(source["conversation_id"] != request.conversation_id for source in sources):
        reject("计算来源不属于当前会话，请重新读取本会话结果。")
    atoms = validated_report_atoms(sources)
    request_key = digest({
        "actor": actor.user_id or actor.subject, "conversation": request.conversation_id,
        "key": key, "kind": "inquiry-comparison",
    })
    if request.formulas and request.bindings:
        if not set(request.bindings.values()) <= atoms.keys():
            reject("测算引用不属于所选来源。", code="ANALYSIS_CALCULATION_FACT_REQUIRED")
        inputs = {name: atoms[ref] for name, ref in request.bindings.items()}
        amount = _amount_basis(service.semantics(actor), sources, inputs)
        payload = CalculationRequest(
            conversation_id=request.conversation_id,
            scope_id=request.calculation_context.scope_id,
            user_question=request.calculation_context.user_question,
            source_policy="conversation_snapshots", scope_policy="cross_org",
            bindings={name: FactBinding(fact_id=fact["fact_id"]) for name, fact in inputs.items()},
            expressions=[
                CalculationExpression(
                    name=f"formula_{i}", label=f"测算结果{i}",
                    expression=formula.expression, display=formula.display,
                )
                for i, formula in enumerate(request.formulas, 1)
            ],
        )
        result = service.calculation.calculate(payload, actor, request_key, amount=amount)
        return _receipt(
            request, result, inputs, _formula_atoms(result, inputs, amount),
            ["按所列原始金额和公式测算，不替代正式指标，不证明因果或已实现的收益。"],
        )
    metric, current, base = comparison_inputs(
        service, actor, sources, atoms, request.current_ref, request.base_ref,
    )
    result = service._calculate(
        {"payload": request, "actor": actor}, metric, current, base, "所选事实",
        snapshots=True,
        scope_policy="cross_date" if current["org_code"] == base["org_code"] else "cross_org",
        request_key=request_key,
    )
    return _receipt(
        request, result, {"current": current, "base": base},
        comparison_atoms(result, metric, current, base),
        ["差额或增幅是算术比较，不代表业务原因或机构贡献。"]
        + (
            ["差额按同一正式指标的原值相减，未做单位或比例换算，不能解释为百分点；"
             "相对变化率仅表示原值相对正基期的变化，不是原指标的百分数编码。"]
            if metric.get("value_policy") == "source_raw_v1" else []
        )
        + (
            []
            if any(item["name"] == "change_rate" for item in result["results"])
            else ["本次仅提供取值差额，未计算相对增幅。"]
        ),
    )


def attach_calculation_sources(
    service, actor, sources, references: list[CalculationReference], *,
    semantics: MetricSemantics | None = None,
):
    if not references:
        return sources
    sources = deepcopy(sources)
    atoms = validated_report_atoms(sources)
    facts = {item["fact_id"]: item for item in atoms.values() if item.get("type") == "fact"}
    tasks = {task["task_id"] for source in sources for task in source["tasks"]}
    for reference in references:
        if reference.task_id not in tasks:
            reject("计算所在任务不属于本次报告来源。")
        with service.tasks.uow_factory() as uow:
            task = uow.tasks.get_owned_for_update(reference.task_id, actor.user_id or "")
            if not task or task.conversation_id != sources[0]["conversation_id"]:
                reject("计算来源不可访问或不属于当前会话。")
            result = next(
                (
                    item["result"]
                    for item in task.state_json.get("calculations", [])
                    if item["result"].get("calculation_id") == reference.calculation_id
                ),
                None,
            )
            result = deepcopy(result)
        if not result or not result.get("inputs"):
            reject("所选计算回执不存在或缺少原始输入。")
        inputs = {
            name: facts[original["fact_id"]] for name, original in result["inputs"].items()
            if original.get("fact_id") in facts
        }
        _verify_inputs(result, inputs)
        if result.get("amount_unit"):
            amount = _amount_basis(semantics or service.semantics(actor), sources, inputs)
            items = _formula_atoms(result, inputs, amount)
        else:
            if set(inputs) != {"current", "base"}:
                reject("所选比较回执缺少原始输入。")
            metric, current, base = comparison_inputs(
                service, actor, sources, atoms, inputs["current"]["ref"], inputs["base"]["ref"],
                semantics=semantics,
            )
            items = comparison_atoms(result, metric, current, base)
        for atom in items:
            if atom["ref"] not in atoms:
                parent = atoms[atom["input_refs"][0]]
                owner = next(source for source in sources if parent in source["evidence_items"])
                owner["evidence_items"].append(atom)
                atoms[atom["ref"]] = atom
    return sources
