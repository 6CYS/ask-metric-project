"""普通问答按模型选择的引用和段落投影。只处理已鉴权的事实，交付覆盖由调用方另核。"""

from collections.abc import Callable
from dataclasses import dataclass

from ask_metric.application.analysis_lineage import formal_rate_period
from ask_metric.application.report_claims import REFERENCE_TOKEN
from ask_metric.application.verified_findings import (
    analysis_comparison,
    published_base_code,
)


@dataclass(frozen=True)
class FactSelection:
    """同一段中显式选择的事实及展示方式。引用顺序决定主次，不能用目录顺序替代。"""

    items: tuple[tuple[str, str], ...]

    def project(
        self, atoms: dict, metrics: dict, presentations: dict, project_values: Callable[[dict], str],
    ) -> str:
        # 同一对象同一基期的变化额和变化率只需标注一次坐标。两项均须独立签发和显示。
        if len(self.items) == 2 and all(mode == "change" for _, mode in self.items):
            (first, _), (second, _) = self.items
            left, right = atoms[first], atoms[second]
            a, b = metrics[left["metric_code"]], metrics[right["metric_code"]]
            if _same_change(left, right, a, b, presentations):
                label = "变动率" if analysis_comparison(right, b)[1] == "rate" else "变动额"
                return (project_values({first: "change"}).removesuffix("。")
                        + "，" + label + "为{{" + second + "|signed}}。")
        return project_values(dict(self.items))


def _same_change(left: dict, right: dict, a: dict, b: dict, shown: dict) -> bool:
    first, second = analysis_comparison(left, a), analysis_comparison(right, b)
    if not first or not second or first[0] != second[0] or first[1] == second[1]:
        return False
    if not left.get("org_code") or not left.get("date") or any(
        left.get(k) != right.get(k) for k in ("org_code", "date", "base_date")
    ):
        return False
    base = published_base_code(a["code"], a)
    if not base or published_base_code(b["code"], b) != base:
        return False
    if any(a.get(k) != b.get(k) for k in ("source_metric_code", "base_name", "frequency")):
        return False
    rate, metric, amount = (left, a, right) if first[1] == "rate" else (right, b, left)
    return (formal_rate_period(rate, metric, shown.get(rate["ref"], {})) == first[0]
            and bool(shown.get(amount["ref"], {}).get("verified_amount")))


def select_facts(text: str, atoms: dict, metrics: dict) -> FactSelection | None:
    """仅识别协议里的纯引用段。额外的文字、未知标注和非事实交回原有相应核验。"""
    if REFERENCE_TOKEN.sub("", text).strip():
        return None
    items = {}
    for ref, mode in REFERENCE_TOKEN.findall(text):
        fact = atoms.get(ref)
        if (not fact or fact.get("type") != "fact" or fact.get("value") is None
                or ref in items or mode not in {"", "change", "direction", "signed"}):
            return None
        comparison = analysis_comparison(fact, metrics.get(fact.get("metric_code"), {}))
        if not comparison and mode in {"change", "direction"}:
            return None
        items[ref] = mode or ("change" if comparison else "signed")
    return FactSelection(tuple(items.items())) if items else None
