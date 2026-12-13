"""受控数值展示：只派生可核验的展示文本，不修改事实和计算精度。"""

from decimal import ROUND_HALF_UP, Decimal, InvalidOperation, localcontext
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ask_metric.core.errors import ApplicationError
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

CountUnit = Literal["个", "户", "人", "笔", "家", "张", "台", "次", "天"]
MoneyUnit = Literal["元", "万元", "亿元"]


class ValueFormat(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ref: str = Field(min_length=1, max_length=200)
    kind: Literal["money", "count", "ranking", "ratio", "number", "raw"]
    unit: CountUnit | MoneyUnit | None = None

    @model_validator(mode="after")
    def validate_unit(self):
        if self.unit is not None:
            expected = "money" if self.unit in MONEY_UNIT_SCALES else "count"
            if self.kind != expected:
                raise ValueError("金额格式只能指定元、万元或亿元，计数量词仅适用于计数格式")
        return self


def _decimal(value) -> Decimal | None:
    try:
        result = Decimal(str(value))
        return result if result.is_finite() else None
    except InvalidOperation:
        return None


def _compact(value: Decimal, *, grouping=True) -> str:
    text = format(value, ",f" if grouping else "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


def _display(value: Decimal, places: int, unit: str, *, prefix="", notice="", fixed=False) -> dict:
    quantum = Decimal(1).scaleb(-places)
    rounded = value.quantize(quantum, rounding=ROUND_HALF_UP)
    changed = rounded != value
    if not rounded and value:
        # 非零不能伪装为零，也不展开无限小数；正负方向始终保留。
        number = ("负值，绝对值" if value < 0 else "") + "小于" + _compact(quantum)
    else:
        rounded = rounded if rounded else abs(rounded)
        number = format(rounded, ",f") if fixed else _compact(rounded)
    return {
        "value": format(value, "f"),
        "display": prefix + number + unit + notice,
        "unit": unit or prefix or "原值",
        "rounded": changed,
        "notice": notice,
    }


def _ranking_judgment(atom: dict) -> bool:
    return (
        atom.get("type") == "observation"
        and atom.get("judgment_kind") == "ranking"
        and type(atom.get("rank")) is int
        and atom["rank"] > 0
    )


def _confirmed_amount(atom: dict, metric: dict) -> bool:
    if any(
        item.get("value_policy") == "source_raw_v1"
        or item.get("quantity_kind") in {"ratio", "ranking", "count"}
        or item.get("value_encoding") in {"ratio", "percent"}
        or item.get("source_value_encoding") in {"ratio", "percent"}
        for item in (atom, metric)
    ):
        return False
    # 跨指标差额没有单一指标定义，单位由已重验的计算回执签发。
    if atom.get("type") == "calculation":
        if atom.get("name") in {"amount_difference", "reconcile"}:
            return (atom.get("value_policy") == "derived_v1"
                    and atom.get("unit") in MONEY_UNIT_SCALES)
        if atom.get("name") != "difference" or not atom.get("unit"):
            return False
    elif atom.get("type") != "fact":
        return False
    unit = metric.get("unit")
    return unit in MONEY_UNIT_SCALES and atom.get("unit", unit) == unit


def format_value(
    atom: dict, metric: dict, spec: ValueFormat | None, *, user_display: bool = False,
) -> dict | None:
    target = spec.unit if spec and spec.kind == "money" else None
    if target and not _confirmed_amount(atom, metric):
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT",
            "仅已核实单位的金额事实或金额差额可指定展示单位，请移除该引用的金额单位。",
            status_code=422,
        )
    # 排名是执行器产生的结论，不是金额事实；只展示已授权的名次，报告仍核验比较依据。
    if _ranking_judgment(atom):
        return (
            {**_display(Decimal(atom["rank"]), 0, "名", prefix="第"), "kind": "ranking"}
            if spec and spec.kind == "ranking"
            else None
        )
    value = _decimal(atom.get("value"))
    if value is None or atom.get("type") not in {"fact", "calculation"}:
        return None
    raw = atom.get("value_policy", metric.get("value_policy")) == "source_raw_v1"
    # 来源事实以签发时锁定的指标定义为准；派生量使用计算器给出的量纲。
    unit = "" if raw else atom.get("unit", metric.get("unit")) or ""
    encoding = (metric.get("source_value_encoding") if raw else
                atom.get("value_encoding") or metric.get("value_encoding"))
    if spec and spec.kind == "raw":
        if (atom.get("type") != "fact" or not raw and "unit" not in atom and "unit" not in metric):
            raise ApplicationError(
                "ANALYSIS_REPORT_FORMAT", "原值展示须引用未经换算的来源事实。", status_code=422
            )
        exact = format(value, "f")
        label = unit or ""
        notice = ""
        if unit in {"%", "％"}:
            if encoding == "ratio":
                label = "（源比值）"
            elif encoding != "percent":
                label = ""
                notice = "（目录单位%，数值编码待确认）"
        return {"kind": "raw", "display": exact + label + notice, "value": exact, "unit": unit or "",
                "rounded": False, "notice": notice, **({"encoding_unconfirmed": True} if notice else {})}
    if unit in MONEY_UNIT_SCALES:
        kind = "money"
    elif unit in {"%", "％"} or raw and (encoding in {"ratio", "percent"} or metric.get("quantity_kind") == "ratio"):
        kind = "ratio"
    elif unit == "名":
        kind = "ranking"
    elif unit in {"个", "户", "人", "笔", "家", "张", "台", "次", "天"}:
        kind = "count"
    else:
        kind = "number"
    with localcontext() as precision:
        precision.prec = max(60, len(value.as_tuple().digits) + abs(value.adjusted()) + 20)
        if kind == "money":
            display_unit = target or "万元"
            amount = value * MONEY_UNIT_SCALES[unit] / MONEY_UNIT_SCALES[display_unit]
            result = _display(amount, 2, display_unit, fixed=target is not None)
        elif kind in {"count", "ranking"}:
            if value != value.to_integral_value():
                result = _display(value, 4, "", prefix="原值", notice="（数量/名次口径待确认）")
            else:
                result = _display(value, 0, unit, prefix="第" if kind == "ranking" else "")
        elif kind == "ratio":
            difference = atom.get("type") == "calculation" and (
                atom.get("name") == "difference" or atom.get("comparison_role") == "difference"
            )
            hint = metric.get("analysis_hint") or {}
            absolute_difference = difference or atom.get("comparison_role") == "difference" or hint.get("comparison_role") == "difference"
            percent_unit = "个百分点" if (absolute_difference if user_display else difference and not raw) else "%"
            if (user_display or not raw) and encoding == "ratio":
                result = _display(value * 100, 2, percent_unit)
            elif encoding == "percent":
                result = _display(value, 2, percent_unit)
            elif encoding == "ratio":
                result = _display(value, 4, "", prefix="比值")
            else:
                exact = format(value, "f")
                notice = "，比例口径待确认" if raw else "（目录单位%，数值编码待确认）"
                result = {"display": ("原值" if raw else "") + exact + notice, "value": exact, "unit": "原值",
                          "rounded": False, "notice": notice, "encoding_unconfirmed": True}
        else:
            exact = format(value, "f")
            # 无单位的派生比值由计算器确定；未维护源单位时保留精确事实供核对。
            notice = "（单位未维护）" if not unit and atom.get("type") == "fact" else ""
            result = {"value": exact, "display": _compact(value) + (unit or "") + notice,
                      "unit": unit or "", "rounded": False, "notice": notice}
        return {**result, "kind": kind}


def value_presentations(
    sources: list[dict], formats: list[ValueFormat], *,
    formats_by_ref: dict[str, ValueFormat | None] | None = None,
    fallback: bool = False,
    default_amount_refs: set[str] | None = None,
    user_display: bool = False,
) -> dict[str, dict]:
    if not formats and not fallback and not default_amount_refs and not user_display:
        return {}  # 历史请求沿用原协议，不重新解释已保存正文。
    atoms, metrics, identities = {}, {}, {}
    amount_facts: set[str] = set()
    for source in sources:
        catalog = {item["code"]: item for item in source["metric_descriptors"]}
        for atom in source["evidence_items"]:
            ref = atom["ref"]
            metric = catalog.get(atom.get("metric_code"), {})
            atoms[ref], metrics[ref] = atom, metric
            unit = atom.get("unit", metric.get("unit"))
            if (atom.get("type") == "fact" and unit in MONEY_UNIT_SCALES
                    and atom.get("value_policy", metric.get("value_policy")) != "source_raw_v1"):
                amount_facts.add(ref)
            derived_percent = (
                atom.get("type") == "calculation"
                and atom.get("unit") == "%"
                and atom.get("value_policy") != "source_raw_v1"
            )
            identities[ref] = (
                ("ranking_judgment", ref)
                if _ranking_judgment(atom)
                else (metric.get("code"), metric.get("binding_ref"), derived_percent)
            )
    # 原值和指定金额单位仅绑定选中的引用，不改变同一指标的其他事实或计算。
    for spec in formats:
        if spec.ref in identities and (spec.kind == "raw" or spec.kind == "money" and spec.unit):
            identities[spec.ref] = ("explicit", spec.ref)
    selected: dict[tuple, ValueFormat] = {}
    for spec in formats:
        if spec.ref not in atoms or (
            atoms[spec.ref].get("type") not in {"fact", "calculation"}
            and not (_ranking_judgment(atoms[spec.ref]) and spec.kind == "ranking")
        ):
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE", "展示格式须引用本次已授权数值事实。", status_code=422
            )
        identity = identities[spec.ref]
        previous = selected.get(identity)
        metric = metrics[spec.ref]
        if (previous and previous.kind == spec.kind and spec.kind in {"count", "money"}
                and not (previous.unit and spec.unit)):
            spec = spec.model_copy(update={"unit": spec.unit or previous.unit})
        if (
            previous
            and (
                previous.kind != spec.kind
                or previous.unit is not None
                and spec.unit is not None
                and previous.unit != spec.unit
            )
            or metric.get("unit") == "名"
            and spec.kind not in {"ranking", "raw"}
            or metric.get("unit") in {"%", "％"}
            and spec.kind not in {"ratio", "raw"}
        ):
            raise ApplicationError(
                "ANALYSIS_REPORT_FORMAT",
                "同一正式指标须使用一致的展示类型和量词，不能改变已确认的名次或比例类型。",
                status_code=422,
            )
        selected[identity] = spec
    resolved: dict[str, ValueFormat | None] = {}
    for ref, identity in identities.items():
        choice = selected.get(identity)
        if ref in amount_facts:
            if choice and choice.kind in {"ratio", "count", "ranking"}:
                name = metrics[ref].get("name") or metrics[ref]["code"]
                guidance = (
                    "需要增幅时，请查询正式增幅指标或按可比基数计算。"
                    if choice.kind == "ratio"
                    else "需要数量或名次时，请引用对应的数量事实或排名结果。"
                )
                raise ApplicationError(
                    "ANALYSIS_REPORT_FORMAT",
                    f"「{name}」是金额，请按金额或原数值展示。{guidance}",
                    status_code=422,
                )
            if not choice and (user_display or default_amount_refs and ref in default_amount_refs):
                choice = ValueFormat(ref=ref, kind="money")
        resolved[ref] = choice
    if formats_by_ref is not None:
        formats_by_ref.update(resolved)
    presentations = {}
    for ref, atom in atoms.items():
        if not resolved[ref]:
            if not formats and not user_display:
                continue
            # 金额计算和来源事实都从原值换算，避免把已舍入的亿元展示串再次换成万元。
            if atom.get("type") == "calculation" and not (
                user_display and atom.get("unit") in MONEY_UNIT_SCALES
                and atom.get("value_policy") != "source_raw_v1"
            ):
                continue
        result = format_value(atom, metrics[ref], resolved[ref], user_display=user_display)
        if result:
            # 图表使用已签发的金额单位确定可比性。
            if ref in amount_facts and result["kind"] == "money":
                result["verified_amount"] = True
            presentations[ref] = result
    return presentations
