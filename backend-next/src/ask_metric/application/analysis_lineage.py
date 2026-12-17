"""从本轮已核验的正式差额及下钻关系编排归因图。"""

from dataclasses import dataclass
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, localcontext

from ask_metric.application.analysis_report_view import NarrativeParagraph
from ask_metric.application.business_overview import month_end
from ask_metric.application.metric_semantics import GROWTH_RATE_PERIODS, MetricSemantics
from ask_metric.application.report_claims import REFERENCE_TOKEN
from ask_metric.application.report_quantities import amount_in_yuan
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
)
from ask_metric.domain.value_formatting import ValueFormat, format_value
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES


def formal_comparison_baseline(day: date, period: str, topic: bool) -> date | None:
    if period == "ytd":
        return date(day.year - 1, 12, 31)
    # 领域正式差额沿用经营概览的上月末及上年同期口径。其他目录仅在完整月末核对。
    if not topic and day != month_end(day):
        return None
    if period == "mom":
        return month_end(day, -1)
    if period == "yoy":
        prior_end = month_end(day, -12)
        return (prior_end if day == month_end(day)
                else prior_end.replace(day=min(day.day, prior_end.day)))
    return None


def _base_code(semantics: MetricSemantics, difference: dict) -> str | None:
    identity = difference.get("source_metric_code") or "", difference.get("base_name") or ""
    bases = semantics.source_bases.get(identity, [])
    return bases[0] if len(bases) == 1 else None


def _can_show_change(metric: dict) -> bool:
    unit = metric.get("unit")
    raw = not unit and metric.get("value_policy") == "source_raw_v1"
    return (metric.get("quantity_kind") not in {"ratio", "ranking"}
            and not (metric.get("source_value_encoding") or metric.get("value_encoding"))
            and (unit in MONEY_UNIT_SCALES or raw))


def _display(atom, descriptor, unit, presentations, *, signed: bool) -> str:
    formatted = presentations.get(atom["ref"])
    if formatted is None:
        spec = ValueFormat(ref=atom["ref"], kind="money" if unit else "raw")
        formatted = format_value(atom, descriptor, spec, user_display=True)
    assert formatted is not None  # 图节点已限定为含有限数值的事实。
    sign = "+" if signed and Decimal(atom["value"]) > 0 else ""
    return f'{sign}{formatted["display"]}' + ("（原值）" if formatted["kind"] == "raw" else "")


def _percent(value: Decimal) -> str:
    quantum = Decimal("0.01")
    if not value:
        return "0.00"
    if abs(value) < quantum:
        quantum = Decimal(1).scaleb(value.adjusted() - 1)
    return format(value.quantize(quantum, rounding=ROUND_HALF_UP), "f")


def _contributions(
    proof: dict[str, tuple[Decimal, Decimal, Decimal]],
    parent: str, components: frozenset[str],
) -> tuple[dict[str, str], str]:
    codes = [parent, *components]
    if any(code not in proof for code in codes):
        return {}, ""
    with localcontext() as context:
        # 同时覆盖金额的整数位与小数位，核对使用源精度，最后才舍入展示的占比。
        values = [value for code in codes for value in proof[code]]
        context.prec = max(60, max(value.adjusted() for value in values)
                           - min(int(value.as_tuple().exponent) for value in values) + 12)
        for code in codes:
            current, prior, difference = proof[code]
            if current - prior != difference:
                return {}, ""
        total = proof[parent][2]
        residual = total - sum(proof[code][2] for code in components)
        if residual:
            return {}, (
                f"总项变动减去已核定分项变动后，未解释差额为{residual:,f}元，暂不列贡献占比。"
            )
        if any(sum(proof[code][i] for code in components) != proof[parent][i] for i in (0, 1)):
            return {}, "两期余额未能分别对平，暂不列贡献占比。"
        if not total:
            return {}, ""
        return {code: _percent(proof[code][2] * 100 / total) for code in components}, ""


@dataclass
class LineageEvidence:
    graph: dict
    changes: dict[str, str]
    reconciliation: str = ""
    complete_children: bool = False
    offsets: frozenset[tuple[str, str]] = frozenset()


def report_lineage_evidence(
    semantics: MetricSemantics, sources: list[dict], parent_ref: str,
    *, reference_sources: list[dict] | None = None, presentations: dict | None = None,
    include_same_scope_children: bool = False,
) -> LineageEvidence | None:
    """主查询确定归因目标；显式归因可使用同轮补查的直接分项差额。"""
    presentations = presentations or {}
    facts = [atom for source in sources for atom in source["evidence_items"]
             if atom["type"] == "fact" and atom.get("value") is not None]
    anchor = next((atom for atom in facts if atom["ref"] == parent_ref), None)
    if not anchor:
        return None
    metrics = {item["code"]: item for source in sources for item in source["metric_descriptors"]}
    metric = metrics[anchor["metric_code"]]
    basis = metric.get("value_basis")
    parent = _base_code(semantics, metric)
    if basis not in PERIODS.values() or parent is None:
        return None
    relations = [r for r in semantics.discovery_relations()
                 if r["parent"] == parent and r.get("kind", "classification") != "ratio"]
    children = list(dict.fromkeys(child for r in relations for child in r["children"]))
    if not children:
        return None
    # 同一正式基础指标和比较口径只有唯一目录绑定才可取数。快照、增幅不会混入。
    bindings = {
        item["base_metric_code"]: item for item in semantics.bind_comparisons(
            [parent, *children], allow_raw_observations=True,
        )
        if item["value_basis"] == basis and _base_code(semantics, item) == item["base_metric_code"]
    }
    if bindings.get(parent, {}).get("code") != metric["code"]:
        return None
    actual_date = anchor["date"]
    facts_by_key = {(atom["metric_code"], atom["date"]): atom
                    for atom in facts if atom["org_code"] == anchor["org_code"]}
    if include_same_scope_children:
        origin = next(source for source in sources
                      if any(atom["ref"] == parent_ref for atom in source["evidence_items"]))
        scope_id = origin.get("scope_id")
        child_changes = {bindings[child]["code"] for child in children if child != parent and child in bindings}
        for source in reference_sources or []:
            if (not scope_id or source.get("scope_id") != scope_id
                    or source.get("execution_turn_id") != origin.get("execution_turn_id")):
                continue
            for descriptor in source["metric_descriptors"]:
                metrics.setdefault(descriptor["code"], descriptor)
            for fact in source["evidence_items"]:
                if (fact["type"] == "fact" and fact.get("value") is not None
                        and fact["org_code"] == anchor["org_code"] and fact["date"] == actual_date
                        and fact["metric_code"] in child_changes):
                    facts_by_key.setdefault((fact["metric_code"], actual_date), fact)
    base_metrics = {
        code: semantics.descriptor(code) for code, item in bindings.items()
        if (fact := facts_by_key.get((item["code"], actual_date))) and _can_show_change(item)
        and (issued := metrics.get(item["code"])) and _can_show_change(issued)
        and issued.get("value_basis") == basis and issued.get("unit") == item.get("unit")
        and fact.get("unit", issued.get("unit")) == issued.get("unit")
        and fact.get("base_date") == anchor.get("base_date")
        and item.get("frequency") == bindings[parent].get("frequency")
    }
    candidates = [code for code, base in base_metrics.items() if _can_show_change(base)]
    if parent not in candidates or len(candidates) < 2:
        return None
    composition_groups = {
        frozenset(r["children"]) for r in relations if r.get("kind") == "composition"
        and r.get("status") == "approved" and r.get("usage") != "navigation_only"
    }
    period = bindings[parent]["comparison_period"]
    baseline = formal_comparison_baseline(
        date.fromisoformat(actual_date), period, bool(metric.get("analysis_hint"))
    )
    # 已授权的背景余额只参与两期核对，不扩展本轮展示的指标或余额。
    history_balances = {}
    prior_date = baseline.isoformat() if baseline else None
    if anchor.get("base_date") and anchor["base_date"] != prior_date:
        composition_groups.clear()
    if baseline and composition_groups:
        for source in reference_sources or []:
            for fact in source["evidence_items"]:
                if (fact["type"] == "fact" and fact.get("value") is not None
                        and fact["org_code"] == anchor["org_code"]
                        and fact["date"] in (actual_date, prior_date)
                        and fact["metric_code"] in base_metrics):
                    history_balances[(fact["metric_code"], fact["date"])] = fact
    nodes = {}
    proof = {}
    changes = {}
    for code in candidates:
        base_metric, binding = base_metrics[code], bindings[code]
        difference = facts_by_key[binding["code"], actual_date]
        change_unit, base_unit = binding.get("unit"), base_metric.get("unit")
        changes[code] = difference["ref"]
        node = {"metric_code": code,
                "metric_name": base_metric.get("base_name") or base_metric["name"],
                "change_raw": str(difference["value"]),
                "change_display": _display(difference, binding, change_unit, presentations,
                                           signed=True)}
        nodes[code] = node
        current = facts_by_key.get((code, actual_date))
        if current:
            node["balance_display"] = _display(current, base_metric, base_unit, presentations,
                                               signed=False)
        current = current or history_balances.get((code, actual_date))
        prior = facts_by_key.get((code, prior_date)) or history_balances.get((code, prior_date))
        if (composition_groups and current and prior and base_unit in MONEY_UNIT_SCALES
                and change_unit in MONEY_UNIT_SCALES):
            proof[code] = (amount_in_yuan(current, base_unit), amount_in_yuan(prior, base_unit),
                           amount_in_yuan(difference, change_unit))
    reconciliation = ""
    offsets: frozenset[tuple[str, str]] = frozenset()
    if len(composition_groups) == 1:
        components = next(iter(composition_groups))
        percentages, reconciliation = _contributions(proof, parent, components)
        # 只有组成和两期原值均对平，才能以统一的元核对分项间的部分抵消。不能用舍入占比。
        if percentages:
            sign = proof[parent][2].compare(0)
            offsets = frozenset(
                (changes[left], changes[right])
                for left in components for right in components
                if proof[left][2].compare(0) == -sign and proof[right][2].compare(0) == sign
                and proof[left][2].copy_abs() < proof[right][2].copy_abs()
            )
        for code, percent in percentages.items():
            nodes[code]["contribution_pct"] = percent
    graph = {
        "org_name": anchor["org_name"], "date": actual_date, "comparison": basis,
        "parent": nodes[parent], "children": [nodes[code] for code in children if code in nodes],
    }
    # 血缘提供可追溯的原值、图和对账结果；不从节点排序推断经营原因。
    return LineageEvidence(graph, changes, reconciliation, set(children) <= changes.keys(), offsets)


def build_report_lineage(
    semantics: MetricSemantics, sources: list[dict], parent_ref: str,
    *, reference_sources: list[dict] | None = None, presentations: dict | None = None,
    include_same_scope_children: bool = False,
) -> dict | None:
    evidence = report_lineage_evidence(
        semantics, sources, parent_ref, reference_sources=reference_sources,
        presentations=presentations, include_same_scope_children=include_same_scope_children,
    )
    return evidence.graph if evidence else None


def comparison_anchors(sources: list[dict]) -> list[dict]:
    """比较目标来自已授权的执行步骤，不能要求正文再展示一次当期值。"""
    anchors: list[dict] = []
    for source in sources:
        bindings = {ref for step in source["plan"]["steps"] if step["method"] == "compare"
                    for ref in step["metric_refs"]}
        codes = {m["code"] for m in source["metric_descriptors"] if m["binding_ref"] in bindings}
        anchors.extend(fact for fact in source["evidence_items"]
                       if fact["type"] == "fact" and fact.get("metric_code") in codes)
    return anchors


def _amount_unit(fact: dict, metrics: dict, presentations: dict) -> tuple | None:
    shown = presentations.get(fact["ref"], {})
    original = fact.get("unit")
    if (shown.get("verified_amount") and original in MONEY_UNIT_SCALES
            and original == metrics[fact["metric_code"]].get("unit")):
        return original, shown.get("unit")
    return None


def _observation_pair(
    semantics: MetricSemantics, comparable: set[tuple], parent: tuple, *, nested: bool = False,
    owners: set[tuple] | None = None,
) -> tuple[tuple[tuple, ...], tuple | None]:
    """只在主项下钻路径中取唯一完整的两项同级对照。导航可经过未取值的中间项。"""
    codes = {}
    for key in comparable.union(owners or ()):
        bases = semantics.source_bases.get(key, [])
        if len(bases) == 1:
            codes[bases[0]] = key
    if parent not in codes.values():
        return (), None
    branches: dict[str, set[str]] = {}
    for relation in semantics.discovery_relations():
        # 可按正式构成关系对账的主项仍由原血缘路径处理。
        if (nested and codes.get(relation["parent"]) == parent
                and relation.get("kind") == "composition" and relation.get("status") == "approved"
                and relation.get("usage") != "navigation_only"):
            return (), None
        if relation.get("kind", "classification") in {"classification", "composition"}:
            branches.setdefault(relation["parent"], set()).update(relation["children"])

    pending = [code for code, key in codes.items() if key == parent]
    visited: set[str] = set()
    pairs = []
    while pending:
        code = pending.pop()
        if code in visited:
            continue
        visited.add(code)
        children = branches.get(code, set())
        pending.extend(children - visited)
        if (code in codes and (not nested or codes[code] != parent)
                and len(children) == 2 and code not in children
                and all(codes.get(c) in comparable and codes[c] != parent for c in children)):
            pairs.append((tuple(sorted(codes[c] for c in children)), codes[code]))
    return pairs[0] if len(pairs) == 1 else ((), None)


def formal_rate_period(fact: dict, metric: dict, shown: dict) -> str | None:
    """正式增幅有独立的目录口径。原值、百分点或矛盾的角色不能作变动率。"""
    if (shown.get("kind") != "ratio" or shown.get("unit") != "%"
            or shown.get("encoding_unconfirmed")):
        return None
    basis = GROWTH_RATE_PERIODS.get(metric.get("value_basis", ""))
    comparison = analysis_comparison(fact, metric)
    if comparison:
        if comparison[1] != "rate" or basis and comparison[0] != basis:
            return None
        return str(comparison[0])
    return basis


_PERIOD_TITLES = {"yoy": "同比", "mom": "环比", "ytd": "年初以来"}


def _change_table(
    focus: list[tuple], changes: dict, rates: dict, balances: dict | None = None,
) -> str:
    """增幅和增量各自对齐。没有签发的格子不能按零值补全。"""
    columns = [
        (title + label, group, mode)
        for p, title in _PERIOD_TITLES.items() if p in changes
        for label, group, mode in (
            ("变动", changes[p], "change"), ("变动率", rates.get(p, {}), "signed")
        )
        if any(k in group for k in focus)
    ]
    if balances:
        columns.insert(0, ("当期值", balances, "signed"))
    lines = ["| 指标 | " + " | ".join(label for label, _, _ in columns) + " |",
             "|---|" + "---:|" * len(columns)]
    for key in focus:
        if any(c in key[1] for c in "|\r\n{}"):
            return ""
        cells = [
            "{{" + group[key]["ref"] + "|" + mode + "}}" if key in group else "—"
            for _, group, mode in columns
        ]
        lines.append("| " + key[1] + " | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def _period_values(
    facts: list[dict], metrics: dict, presentations: dict,
) -> tuple[dict[str, dict[tuple, dict]], dict[str, dict[tuple, dict]], dict[tuple, dict]] | None:
    # 同一行只能来自一个指标族；基期原值、正式差额和增幅不能互相代替。
    changes: dict[str, dict[tuple, dict]] = {}
    rates: dict[str, dict[tuple, dict]] = {}
    balances: dict[tuple, dict] = {}
    for fact in facts:
        if fact["type"] != "fact" or fact.get("value") is None:
            return None
        metric = metrics[fact["metric_code"]]
        key = metric.get("source_metric_code"), metric.get("base_name")
        if not all(key):
            return None
        basis = metric.get("value_basis") or ""
        period = analysis_comparison(fact, metric)
        if period and period[1] == "difference" and basis == PERIODS[period[0]]:
            group = changes.setdefault(period[0], {})
            if key in group:
                return None
            group[key] = fact
        elif basis == "当日数" and not period and key not in balances:
            balances[key] = fact
        else:
            basis_period = formal_rate_period(fact, metric, presentations.get(fact["ref"], {}))
            if not basis_period or key in rates.get(basis_period, {}):
                return None
            rates.setdefault(basis_period, {})[key] = fact

    if (not changes or not changes.keys() <= _PERIOD_TITLES.keys()
            or not rates.keys() <= changes.keys()):
        return None
    return changes, rates, balances


def supporting_changes(facts: list[dict], metrics: dict, presentations: dict) -> str:
    """无主项或多组统计日时，仅对齐同组可比的正式取值，不推定因果。"""
    if len(facts) < 2 or not (values := _period_values(facts, metrics, presentations)):
        return ""
    changes, rates, balances = values
    amounts = [*balances.values(), *(f for g in changes.values() for f in g.values())]
    coordinates = {
        (f["org_code"], f["date"], metrics[f["metric_code"]].get("frequency"),
         _amount_unit(f, metrics, presentations)) for f in amounts
    }
    if len(coordinates) != 1 or not next(iter(coordinates))[-1]:
        return ""
    for period, group in changes.items():
        period_rates = rates.get(period, {})
        if not period_rates.keys() <= group.keys():
            return ""
        if len({
            (f["org_code"], f["date"], f.get("base_date"),
             metrics[f["metric_code"]].get("frequency"))
            for f in [*group.values(), *period_rates.values()]
        }) != 1:
            return ""
    focus = list(dict.fromkeys(k for group in changes.values() for k in group))
    if len({k[1] for k in focus}) != len(focus) or not balances.keys() <= set(focus):
        return ""
    return _change_table(focus, changes, rates, balances)


def period_observations(
    facts: list[dict], metrics: dict[str, dict], anchors: list[dict], presentations: dict,
    *, semantics: MetricSemantics,
    drill_facts: list[dict] | None = None,
    comparison_facts: list[dict] | None = None,
    focus_refs: set[str] | None = None,
) -> list[NarrativeParagraph]:
    """只对齐本轮已核验的事实。下钻关系用于选择对照对象，不解释原因。"""
    if not facts or len({(f.get("org_code"), f.get("date")) for f in facts}) != 1:
        return []

    def family(fact: dict) -> tuple:
        metric = metrics[fact["metric_code"]]
        return metric.get("source_metric_code"), metric.get("base_name")

    parents = {family(f) for f in anchors if f["type"] == "fact"
               and f["org_code"] == facts[0]["org_code"] and f["date"] == facts[0]["date"]}
    if len(parents) != 1 or not all(parent := next(iter(parents))):
        return []

    if not (values := _period_values(facts, metrics, presentations)):
        return []
    changes, rates, balances = values
    periods = [p for p in _PERIOD_TITLES if p in changes]

    def matching_changes(candidates: list[dict], period: str, main: dict) -> dict[tuple, dict]:
        # 单个指标族在当前机构、报表日、基期及口径下须有唯一的取值依据。
        grouped: dict[tuple, list[dict]] = {}
        for fact in candidates:
            metric = metrics[fact["metric_code"]]
            if (fact["org_code"] == main["org_code"] and fact["date"] == main["date"]
                    and metric.get("value_basis") == PERIODS[period]
                    and analysis_comparison(fact, metric) == (period, "difference")):
                grouped.setdefault(family(fact), []).append(fact)
        main_unit = _amount_unit(main, metrics, presentations)
        return {
            key: choice[0] for key, choice in grouped.items()
            if len(choice) == 1 and choice[0].get("base_date") == main.get("base_date")
            and main_unit and _amount_unit(choice[0], metrics, presentations) == main_unit
            and metrics[choice[0]["metric_code"]].get("frequency")
            == metrics[main["metric_code"]].get("frequency")
        }

    if drill_facts is not None:
        # 逐层补查只补齐已引用的同级对照，不因取到更多值扩展指标或期间。
        main_refs = {g[parent]["ref"] for g in changes.values() if parent in g}
        if main_refs != {f["ref"] for f in anchors}:
            return []
        pair, owner = _observation_pair(
            semantics, set().union(*changes.values()), parent, nested=True,
        )
        if not pair:
            return []
        for period, group in changes.items():
            if parent in group:
                matches = matching_changes(drill_facts, period, group[parent])
                for key in pair:
                    if key in matches:
                        group.setdefault(key, matches[key])
    for period, group in changes.items():
        main = group.get(parent)
        period_rates = rates.get(period, {})
        if not main or not period_rates.keys() <= group.keys():
            return []
        for fact in [*group.values(), *period_rates.values()]:
            if (fact.get("base_date") != main.get("base_date")
                    or metrics[fact["metric_code"]].get("frequency")
                    != metrics[main["metric_code"]].get("frequency")):
                return []

    # 正式单位、展示单位和基期在每行每列均一致，才可比较大小、并排展示。
    def unit(fact: dict) -> tuple | None:
        return _amount_unit(fact, metrics, presentations)

    units = {unit(group[parent]) for group in changes.values()}
    comparable = {
        key for key in set().union(*changes.values())
        if len(units) == 1 and None not in units
        and all(unit(group[key]) in units for group in changes.values() if key in group)
    }
    # 单位不可比时分开呈现全部取值，不能静默丢掉不同单位的行。
    if (len({key[1] for key in comparable}) != len(comparable)
            or comparable != set().union(*changes.values())):
        return []

    # 下钻关系和原值决定表内对照。
    if drill_facts is None:
        common = comparable.intersection(*changes.values())
        # 只补已选同级分项共同的上级观察值，不把整批辅助取值加入分析。
        if comparison_facts and not {f["ref"] for f in facts}.issubset(
            f["ref"] for f in comparison_facts
        ):
            comparison_facts = None
        candidates = {
            p: matching_changes(comparison_facts, p, group[parent])
            for p, group in changes.items()
        } if comparison_facts and parent in common else {}
        owners = set.intersection(*(set(g) for g in candidates.values())) if candidates else set()
        pair, owner = _observation_pair(semantics, common, parent, owners=owners)
        if owner and owner not in common:
            for p, group in changes.items():
                group.setdefault(owner, candidates[p][owner])
            comparable.add(owner)
    elif not {parent, owner, *pair} <= comparable or not any(
        set(pair) <= group.keys() for group in changes.values()
    ):
        return []
    mains = [changes[p][parent] for p in periods]
    # 同一统计日、指标族、频率及单位下的原值可与变动并列，其他取值保留在明细。
    aligned_balances = {
        key: fact for key, fact in balances.items()
        if key in comparable and unit(fact) in units
        and metrics[fact["metric_code"]].get("frequency")
        == metrics[mains[0]["metric_code"]].get("frequency")
    }
    focus = [parent]
    if owner:
        if owner != parent:
            focus.append(owner)
        focus.extend(pair)
    # 已选取值按指标族对齐，缺期留空。只有核实过的下钻关系才能限定主要对照项。
    focus.extend(
        k for k in sorted(comparable) if k not in focus
        and (not owner or k in aligned_balances or any(k in g for g in rates.values()))
    )
    # 只显示同口径分项，其他值保留在明细。即使缺少模型解读，也不根据大小关系拼写分析。
    if focus_refs:
        focus.extend(k for group in changes.values() for k, f in group.items()
                     if f["ref"] in focus_refs and k not in focus)
    if not set(focus) <= comparable:
        return []
    table = _change_table(focus, changes, rates, aligned_balances)
    if not table:
        return []
    refs = list(dict.fromkeys(m[1] for m in REFERENCE_TOKEN.finditer(table)))
    rows: list[NarrativeParagraph] = [{"text": table, "evidence_refs": refs}]
    # 空白格不能当作零。只提示未取得的分项，不推断缺数原因。
    for p in periods:
        group = changes[p]
        missing = [key[1] for key in pair if key not in group]
        if missing or (len(group) == 1 and len(focus) > 1):
            subject = "、".join(missing) + "的" if missing else ""
            rows.append({
                "text": f"缺少{subject}同口径{_PERIOD_TITLES[p]}分项。"
                        + "{{" + group[parent]["ref"] + "|cite}}",
                "evidence_refs": [group[parent]["ref"]],
            })
    return rows
