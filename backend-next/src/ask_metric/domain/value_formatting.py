"""受控数值展示：只派生可核验的展示文本，不修改事实和计算精度。"""

from decimal import ROUND_HALF_UP, ROUND_DOWN, Decimal, InvalidOperation, localcontext
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ask_metric.core.errors import ApplicationError
from ask_metric.domain.metric_value_semantics import (
    is_ordinal_metric,
    is_raw_amount_base,
    is_raw_amount_difference,
)
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

CountUnit = Literal["个", "户", "人", "笔", "家", "张", "台", "次", "天"]


class ValueFormat(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ref: str = Field(min_length=1, max_length=200)
    kind: Literal["money", "count", "ranking", "ratio", "number", "raw"]
    unit: CountUnit | None = None

    @model_validator(mode="after")
    def validate_unit(self):
        if self.unit is not None and self.kind != "count":
            raise ValueError("只有计数格式可指定量词；金额和比例单位由服务端确定")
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


def _display(value: Decimal, places: int, unit: str, *, prefix="", notice="") -> dict:
    quantum = Decimal(1).scaleb(-places)
    rounded = value.quantize(quantum, rounding=ROUND_HALF_UP)
    changed = rounded != value
    if not rounded and value:
        # 非零不能伪装为零，也不展开无限小数；正负方向始终保留。
        number = ("负值，绝对值" if value < 0 else "") + "小于" + _compact(quantum)
    else:
        number = _compact(abs(rounded) if not rounded else rounded)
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


def _catalog_display_name(metric: dict) -> str:
    name = metric.get("base_name") or metric.get("name", "")
    if not metric.get("base_name"):
        for suffix in ("当日数", "较同期", "较上月", "较年初", "较上季"):
            if name.endswith(suffix):
                name = name.removesuffix(suffix)
                break
    return name.split("_", 1)[0]


def _confirmed_display_amount(metric: dict) -> bool:
    """仅解析正式目录的基础名称和取值口径，供展示分类使用。"""
    if (metric.get("value_policy") != "source_raw_v1" or metric.get("source_value_encoding")
            or metric.get("quantity_kind") in {"ratio", "ranking"}):
        return False
    name = _catalog_display_name(metric)
    if (metric.get("analysis_hint") or {}).get("comparison_role") == "rate" or name.endswith("增幅"):
        return False
    return name.endswith(("金额", "余额"))


def format_value(atom: dict, metric: dict, spec: ValueFormat | None, *, user_display: bool = False) -> dict | None:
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
    if spec and spec.kind == "raw":
        if not raw or atom.get("type") != "fact":
            raise ApplicationError(
                "ANALYSIS_REPORT_FORMAT", "原值展示须引用未经换算的来源事实。", status_code=422
            )
        exact = format(value, "f")
        if user_display:
            with localcontext() as precision:
                precision.prec = max(60, len(value.as_tuple().digits) + abs(value.adjusted()) + 20)
                places = 3 if abs(value) >= 1 or not value else max(0, 2 - value.adjusted())
                compact = value.quantize(Decimal(1).scaleb(-places), rounding=ROUND_DOWN)
                return {"kind": "raw", "display": _compact(compact), "value": exact, "unit": "", "rounded": compact != value, "notice": ""}
        return {"kind": "raw", "display": exact, "value": exact, "unit": "", "rounded": False,
                "notice": ""}
    old_unit = None if raw else atom.get("unit") or metric.get("unit")
    derived_percent = atom.get("type") == "calculation" and not raw and old_unit == "%"
    kind = (
        spec.kind
        if spec
        else (
            "ratio"
            if old_unit == "%"
            else "money"
            if old_unit in MONEY_UNIT_SCALES
            else "ranking"
            if old_unit == "名" or is_ordinal_metric(metric)
            else "ratio"
            if metric.get("quantity_kind") == "ratio"
            or metric.get("source_value_encoding") in {"ratio", "percent"}
            else "count"
            if old_unit in {"个", "户", "人", "笔", "家", "张", "台", "次", "天"}
            else "number"
        )
    )
    if derived_percent:
        kind = "ratio"
    with localcontext() as precision:
        precision.prec = max(60, len(value.as_tuple().digits) + abs(value.adjusted()) + 20)
        if kind == "money":
            source_scale = Decimal(1) if raw else MONEY_UNIT_SCALES.get(old_unit or "")
            if source_scale is None:
                # 旧单位不明不能被新的展示声明改写；保留原值并说明口径。
                return {
                    **_display(value, 4, "", prefix="原值", notice="（金额单位待确认）"),
                    "kind": "number",
                }
            # 金额正文统一用万元，缩放只影响展示，不改写事实及运算精度。
            result = _display(value * source_scale / MONEY_UNIT_SCALES["万元"], 2, "万元")
        elif kind in {"count", "ranking"}:
            unit = (
                "名"
                if kind == "ranking"
                else (spec.unit if spec and spec.unit else old_unit or "个")
            )
            if value != value.to_integral_value():
                result = _display(value, 4, "", prefix="原值", notice="（数量/名次口径待确认）")
            else:
                result = _display(value, 0, unit, prefix="第" if kind == "ranking" else "")
        elif kind == "ratio":
            encoding = (
                metric.get("source_value_encoding")
                if raw
                else atom.get("value_encoding") or metric.get("value_encoding")
            )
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
                # 未确认编码只能交付实际源值；截取小数位后就不能再标为原值。
                exact = format(value, "f")
                notice = "，比例口径待确认"
                shown = exact
                if user_display:
                    places = 3 if abs(value) >= 1 or not value else max(0, 2 - value.adjusted())
                    shown = _compact(value.quantize(Decimal(1).scaleb(-places), rounding=ROUND_DOWN))
                result = {"display": ("" if user_display else "原值") + shown + notice, "value": exact, "unit": "原值",
                          "rounded": False, "notice": notice, "encoding_unconfirmed": True}
        else:
            result = _display(value, 4, "")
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
    display_amount_facts: set[str] = set()
    for source in sources:
        catalog = {item["code"]: item for item in source["metric_descriptors"]}
        amount_codes = {
            code for code, metric in catalog.items()
            if is_raw_amount_base(metric) or is_raw_amount_difference(metric, catalog.values())
        }
        display_amount_codes = {
            code for code, metric in catalog.items() if user_display and _confirmed_display_amount(metric)
        }
        for atom in source["evidence_items"]:
            ref = atom["ref"]
            metric = catalog.get(atom.get("metric_code"), {})
            atoms[ref], metrics[ref] = atom, metric
            if atom.get("type") == "fact" and atom.get("metric_code") in amount_codes:
                amount_facts.add(ref)
            if atom.get("type") == "fact" and atom.get("metric_code") in display_amount_codes:
                display_amount_facts.add(ref)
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
    # 原值只绑定用户选中的源事实，不把同一指标的派生计算重新标成源值。
    for spec in formats:
        if spec.kind == "raw" and spec.ref in identities:
            identities[spec.ref] = ("raw", spec.ref)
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
        kind = metric.get("quantity_kind")
        if previous and previous.kind == spec.kind == "count" and not (previous.unit and spec.unit):
            spec = spec.model_copy(update={"unit": spec.unit or previous.unit})
        if (
            previous
            and (
                previous.kind != spec.kind
                or previous.unit is not None
                and spec.unit is not None
                and previous.unit != spec.unit
            )
            or is_ordinal_metric(metric)
            and spec.kind not in {"ranking", "raw"}
            or (kind == "ratio" or metric.get("source_value_encoding") in {"ratio", "percent"})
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
        spec = selected.get(identity)
        if ref in amount_facts or ref in display_amount_facts:
            if spec and spec.kind in {"ratio", "count", "ranking"}:
                name = metrics[ref].get("name") or metrics[ref]["code"]
                guidance = (
                    "需要增幅时，请查询正式增幅指标或按可比基数计算。"
                    if spec.kind == "ratio"
                    else "需要数量或名次时，请引用对应的数量事实或排名结果。"
                )
                raise ApplicationError(
                    "ANALYSIS_REPORT_FORMAT",
                    f"「{name}」是金额，请按金额或原数值展示。{guidance}",
                    status_code=422,
                )
            if user_display or spec is None and (fallback or default_amount_refs and ref in default_amount_refs):
                spec = ValueFormat(ref=ref, kind="money")
        elif user_display and atoms[ref].get("type") in {"fact", "calculation"}:
            metric = metrics[ref]
            if (metric.get("source_value_encoding") in {"ratio", "percent"} or metric.get("quantity_kind") == "ratio"
                    or atoms[ref].get("unit") == "%" or metric.get("value_policy") == "source_raw_v1"
                    and _catalog_display_name(metric).endswith(("率", "占比", "增幅"))):
                spec = ValueFormat(ref=ref, kind="ratio")
        resolved[ref] = spec
    if formats_by_ref is not None:
        formats_by_ref.update(resolved)
    presentations = {}
    for ref, atom in atoms.items():
        if not formats and not resolved[ref] and not user_display:
            continue
        result = format_value(atom, metrics[ref], resolved[ref], user_display=user_display)
        if result:
            # 配图可比性只由已核验金额认定；目录名称和正文格式仅决定展示。
            if ref in amount_facts and result["kind"] == "money":
                result["verified_amount"] = True
            presentations[ref] = result
    return presentations
