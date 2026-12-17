"""复用已授权分析事实作同指标比较或同机构同日金额核对；计算和存储仍由现有计算服务负责。"""

from copy import deepcopy
from datetime import date
from decimal import Decimal, DecimalException
from typing import Literal, NoReturn

from pydantic import BaseModel, ConfigDict, Field

from ask_metric.application.analysis_execution import comparison_day_for
from ask_metric.application.analysis_report_view import validated_report_atoms
from ask_metric.application.metric_semantics import MetricSemantics, digest
from ask_metric.application.verified_findings import analysis_comparison
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.calculation import (
    CalculationExpression,
    CalculationRequest,
    CalculationScope,
    FactBinding,
    evaluate_expression,
    quantity,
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


class AnalysisCalculationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: str = Field(min_length=1, max_length=128)
    run_refs: list[str] = Field(min_length=1, max_length=6)
    current_ref: str = Field(min_length=1, max_length=200)
    base_ref: str = Field(min_length=1, max_length=200)
    operation: Literal["compare", "amount_difference", "amount_ratio", "reconcile"] = "compare"
    check_ref: str | None = Field(default=None, min_length=1, max_length=200)
    calculation_context: CalculationScope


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
            "compare 仅比较同一正式指标及口径的两条事实。"
            "同机构同日同单位金额可改用明确的金额运算。"
            "本次未生成计算结果，不能据此比较增速、计算占比或归因。",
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


COMPARISON_FORMULAS = {"difference": "current-base", "change_rate": "(current-base)/base"}


def verify_comparison_result(atom: dict, metric: dict, current: dict, base: dict) -> None:
    """复用签发运算的精度、量纲和展示。快照内的计算编号和输入身份不能证明结果未变。"""
    name = atom["name"]
    difference = name == "difference"
    raw = metric.get("value_policy") == "source_raw_v1"
    unit = metric.get("unit")
    encoding = metric.get("value_encoding")
    if (not comparison_encoding_confirmed(metric)
            or any(fact.get("unit") != unit for fact in (current, base))
            or atom.get("value_encoding") not in {None, encoding if difference else "ratio"}
            or atom.get("value_policy") not in {
                None, metric.get("value_policy") if difference else "derived_v1"
            }):
        reject("计算与输入原值的正式单位或数值编码不一致。")
    if not difference and (Decimal(str(base["value"])) <= 0
                           or not raw and unit not in MONEY_UNIT_SCALES):
        reject("本次比较缺少有效的相对变化率分母或量纲。")
    inputs = {
        role: quantity(fact["value"], unit, raw_identity=metric["code"] if raw else None,
                       value_encoding=encoding)
        for role, fact in (("current", current), ("base", base))
    }
    result = evaluate_expression(CalculationExpression(
        name=name, label=name, expression=COMPARISON_FORMULAS[name],
        display="decimal" if difference else "percent",
    ), inputs)
    if difference:
        value = source_difference_value(
            result["value"], metric, {"inputs": {"current": {"value_encoding": encoding}}}
        )
        display = display_number(value, metric, difference=True)
    else:
        value = result["value"]
        display = f"{result['display_value']}{result['unit']}"
        unit = result["unit"]
    if (Decimal(value) != Decimal(str(atom["value"])) or atom.get("unit") != unit
            or atom.get("display") != display):
        reject("比较结果与签发原值、量纲或展示不一致，请重新核实。")


def verified_query_evidence(source: dict) -> tuple[dict, dict[str, dict]]:
    """在原回执内按事实身份和日期复算。仅移除失效计算及依赖，不重编号或改写快照。"""
    items = source.get("evidence_items", [])
    pending = {
        item["ref"]: item for item in items if item.get("type") == "calculation"
        and item.get("name") in COMPARISON_FORMULAS
        and (source.get("execution_mode") == "inquiry"
             or "input_fact_refs" in item or "calculation_id" in item)
    }
    if not pending:
        return source, {}
    facts: dict[str, dict | None] = {}
    for item in items:
        if item.get("type") == "fact" and item.get("fact_id"):
            key = item["fact_id"]
            facts[key] = item if key not in facts else None
    metrics = {m["code"]: m for m in source["metric_descriptors"]}
    calculations = {}
    for ref, atom in pending.items():
        ids = atom.get("input_fact_refs")
        basis = analysis_comparison(atom, {})
        if (not basis or not atom.get("calculation_id") or not isinstance(ids, list)
                or len(ids) != 2 or not all(isinstance(i, str) for i in ids)
                or ids[0] == ids[1]):
            continue
        ordered = {
            fact["date"]: fact for key in ids if (fact := facts.get(key))
            and fact.get("metric_code") == atom.get("metric_code")
            and fact.get("org_code") == atom.get("org_code")
        }
        try:
            day = atom["date"]
            prior = str(comparison_day_for(date.fromisoformat(day), basis[0]))
            current, base = ordered[day], ordered[prior]
            metric = metrics[atom["metric_code"]]
            verify_comparison_result(atom, metric, current, base)
        except (ApplicationError, DecimalException, KeyError, TypeError, ValueError, OverflowError):
            continue
        calculations[ref] = {
            **atom, "input_refs": [current["ref"], base["ref"]],
            "formula": COMPARISON_FORMULAS[atom["name"]],
        }
    removed = pending.keys() - calculations.keys()
    if not removed:
        return source, calculations
    while linked := {
        item["ref"] for item in items if item["ref"] not in removed
        and removed.intersection(item.get("input_refs", []))
    }:
        removed.update(linked)
    checked = {
        **source,
        "evidence_items": [item for item in items if item["ref"] not in removed],
        "observations": [
            item for item in source.get("observations", []) if item["ref"] not in removed
        ],
    }
    checked.pop("verified_findings", None)
    return checked, calculations


def _signed_comparison_item(result, item, metric, current, base):
    difference = item["name"] == "difference"
    value = item["value"]
    if difference:
        value = source_difference_value(value, metric, result)
    display = (
        display_number(value, metric, difference=True)
        if difference
        else f"{item['display_value']}{item['unit']}"
    )
    atom = {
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
    verify_comparison_result(atom, metric, current, base)
    return atom


def comparison_atoms(result, metric, current, base, *, reread=False):
    items = result.get("results", [])
    if (
        not items
        or any(not isinstance(item, dict) or not isinstance(item.get("name"), str)
               for item in items)
        or len({item["name"] for item in items}) != len(items)
        or "difference" not in {item["name"] for item in items}
        or any(item["name"] not in COMPARISON_FORMULAS for item in items)
    ):
        reject("所选计算不是完整的同指标比较回执。")
    atoms = []
    for item in items:
        try:
            if COMPARISON_FORMULAS[item["name"]] != item.get("expression"):
                reject("比较算式与已签发的运算不符。")
            atoms.append(_signed_comparison_item(result, item, metric, current, base))
        except (ApplicationError, DecimalException, KeyError, TypeError, ValueError):
            # 输入与权限已整组核对。存储重读时，一个结果受损不撤销另一项独立复算的结果。
            if not reread:
                reject("比较计算结果未通过原值复核。")
    if not atoms:
        reject("没有可按签发输入复核的比较结果。")
    return atoms


# 仅开放固定算术，不允许模型指定表达式、换算倍率或把核对结果签为正式指标。
_AMOUNT_OPERATIONS = {
    "amount_difference": ("current-base", "金额差额"),
    "amount_ratio": ("current/base", "金额比值"),
    "reconcile": ("current-base-check", "扣减核对项后的差额"),
}


def _verify_amounts(semantics: MetricSemantics, sources: list[dict], inputs: dict, operation: str):
    required = {"current", "base"}
    if operation == "reconcile":
        required.add("check")
    if set(inputs) != required or any(
        not fact
        or fact.get("type") != "fact"
        or not fact.get("fact_id")
        or fact.get("value") is None
        for fact in inputs.values()
    ):
        reject("请为各计算项提供已授权的原始事实，只有对账需要额外的核对项。")
    facts = list(inputs.values())
    if len({fact["metric_code"] for fact in facts}) != len(facts):
        reject("跨指标运算须引用不同指标，同一指标的比较请使用 compare。")
    if len({(fact["date"], fact["org_code"]) for fact in facts}) != 1:
        reject(
            "跨指标金额核对须为同一机构、同一统计日。", code="ANALYSIS_CALCULATION_SCOPE_MISMATCH"
        )
    bases = set()
    for fact in facts:
        bindings = {
            m["binding_ref"]
            for source in sources
            for m in source["metric_descriptors"]
            if m["code"] == fact["metric_code"]
        }
        if len(bindings) != 1:
            reject("指标存在多个口径，请按同一目录版本重新取数。")
        metric = semantics.resolve(next(iter(bindings)))
        if (
            metric["code"] != fact["metric_code"]
            or metric.get("unit") not in MONEY_UNIT_SCALES
            or metric["unit"] != fact.get("unit")
            or metric.get("value_policy") == "source_raw_v1"
            or fact.get("value_policy") == "source_raw_v1"
        ):
            reject("跨指标核对仅支持正式金额单位。", code="ANALYSIS_CALCULATION_UNIT_UNCONFIRMED")
        bases.add((metric["unit"], metric.get("value_basis")))
    if len(bases) != 1:
        reject("核对项的正式金额单位和取值口径须一致。")
    if operation == "amount_ratio" and Decimal(inputs["base"]["value"]) <= 0:
        reject("金额比值需要正分母。")


def _amount_atom(result: dict, inputs: dict, operation: str) -> dict:
    expression, label = _AMOUNT_OPERATIONS[operation]
    results = result.get("results", [])
    ratio = operation == "amount_ratio"
    unit = "%" if ratio else inputs["current"]["unit"]
    if (
        len(results) != 1
        or results[0].get("expression") != expression
        or results[0].get("unit") != unit
        or results[0].get("name") != operation
        or result.get("scope_policy") != "same_org_date"
        or result.get("source_policy") != "conversation_snapshots"
    ):
        reject("核对回执与已授权计算不一致。")
    value = results[0]["value"]
    descriptor = {"unit": unit, "value_encoding": "ratio" if ratio else None}
    atom = {
        "ref": f"calculation.{result['calculation_id']}.{operation}",
        "type": "calculation",
        "name": operation,
        "formula": expression,
        "value": value,
        "value_policy": "derived_v1",
        **descriptor,
        "label": label,
        "org_code": inputs["current"]["org_code"],
        "date": inputs["current"]["date"],
        "calculation_id": result["calculation_id"],
        "input_refs": [fact["ref"] for fact in inputs.values()],
        "input_fact_refs": [fact["fact_id"] for fact in inputs.values()],
    }
    presentation = format_value(atom, {}, None, user_display=True)
    if not presentation:
        reject("核对回执缺少有效计算值。")
    return {**atom, "display": presentation["display"]}


def _calculate_amount(service, actor, request, key, sources, atoms):
    inputs = {"current": atoms.get(request.current_ref), "base": atoms.get(request.base_ref)}
    if request.check_ref:
        inputs["check"] = atoms.get(request.check_ref)
    _verify_amounts(service.semantics(actor), sources, inputs, request.operation)
    expression, label = _AMOUNT_OPERATIONS[request.operation]
    payload = CalculationRequest(
        conversation_id=request.conversation_id,
        scope_id=request.calculation_context.scope_id,
        user_question=request.calculation_context.user_question,
        source_policy="conversation_snapshots",
        scope_policy="same_org_date",
        bindings={name: FactBinding(fact_id=fact["fact_id"]) for name, fact in inputs.items()},
        expressions=[
            CalculationExpression(
                name=request.operation,
                label=label,
                expression=expression,
                display="percent" if request.operation == "amount_ratio" else "decimal",
            )
        ],
    )
    result = service.calculation.calculate(payload, actor, key)
    return _receipt(
        request,
        result,
        inputs,
        [_amount_atom(result, inputs, request.operation)],
        [
            "按原始正负号和输入顺序测算，不代表正式指标、构成或原因。"
            "有符号差额不是绝对幅度差或贡献。仅引用计算结果，不用舍入值再次换算或合计。"
        ],
    )


def _verify_inputs(result: dict, inputs: dict) -> None:
    """即时交付和历史引用都必须核对授权事实与计算服务实际读取的快照。"""
    originals = result.get("inputs", {})
    fields = ("fact_id", "value", "unit", "metric_code", "org_code", "date")
    if set(originals) != set(inputs) or any(
        not fact or any(fact.get(key) != originals[name].get(key) for key in fields)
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
            name: {**result["inputs"][name], "ref": fact["ref"], "display": fact["display"]}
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
        "actor": actor.user_id or actor.subject,
        "conversation": request.conversation_id,
        "key": key,
        "kind": "inquiry-comparison",
    })
    if request.operation != "compare":
        return _calculate_amount(service, actor, request, request_key, sources, atoms)
    if request.check_ref:
        reject("同指标比较不接收额外核对项。")
    metric, current, base = comparison_inputs(
        service,
        actor,
        sources,
        atoms,
        request.current_ref,
        request.base_ref,
    )
    result = service._calculate(
        {"payload": request, "actor": actor},
        metric,
        current,
        base,
        "所选事实",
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
    withdrawn = {key for s in sources for key in s.get("_withdrawn_fact_ids", []) if key}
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
        if not result or not result.get("results"):
            reject("所选计算回执不存在。")
        operation = result["results"][0]["name"]
        names = ("current", "base", "check") if operation == "reconcile" else ("current", "base")
        if set(result.get("inputs", {})) != set(names):
            reject("所选计算回执不存在或缺少原始输入。")
        inputs = {}
        for name in names:
            fact_id = result.get("inputs", {}).get(name, {}).get("fact_id")
            if fact_id in facts:
                inputs[name] = facts[fact_id]
        missing = set(names) - inputs.keys()
        if missing and all(result["inputs"][name].get("fact_id") in withdrawn for name in missing):
            # 任务、会话及已撤回的输入身份均已核对。另一项不一致仍拒绝整笔计算。
            _verify_inputs({"inputs": {k: result["inputs"][k] for k in inputs}}, inputs)
            continue
        _verify_inputs(result, inputs)
        current, base = inputs["current"], inputs["base"]
        if operation in _AMOUNT_OPERATIONS:
            _verify_amounts(semantics or service.semantics(actor), sources, inputs, operation)
            items = [_amount_atom(result, inputs, operation)]
        else:
            metric, current, base = comparison_inputs(
                service, actor, sources, atoms, current["ref"], base["ref"], semantics=semantics,
            )
            items = comparison_atoms(result, metric, current, base, reread=True)
        owner = next(source for source in sources if current in source["evidence_items"])
        for atom in items:
            if atom["ref"] not in atoms:
                owner["evidence_items"].append(atom)
                atoms[atom["ref"]] = atom
    return sources
