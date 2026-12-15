"""先从受治理回执形成可复核判断，再交给模型组织正文；不接收模型提供的数值或公式。"""

import hashlib
import re
from collections import defaultdict
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation, localcontext
from itertools import combinations, pairwise

from ask_metric.domain.metric_value_semantics import (
    COMPARISON_PERIODS,
    comparison_encoding_confirmed,
)
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

VERSION = "verified-findings-v1"
PERIODS = {"mom": "较上月", "yoy": "较同期", "ytd": "较年初"}
BOUNDARY = "判断仅覆盖所引机构、观测日与比较基期；不证明连续趋势、业务因果、监管达标或经营好坏。"


def comparison_direction(value):
    return "增加" if value > 0 else "减少" if value < 0 else "持平"


def comparison_relation(left: Decimal, right: Decimal) -> str:
    """比较引用顺序中的两个原始十进制值，不能用展示精度判断相等。"""
    return "lt" if left < right else "gt" if left > right else "eq"


def _comparison_basis(metric, facts):
    # 同一正式编码仍须核对回执身份；缺少变动角色时不能用指标名称推断。
    for key in (
        "unit", "value_policy", "value_encoding", "source_value_encoding",
        "metadata_version", "frequency", "value_basis", "quantity_kind",
    ):
        if any(f.get(key) is not None and f[key] != metric.get(key) for f in facts):
            return None
    if not comparison_encoding_confirmed(metric) or metric.get("quantity_kind") == "ranking":
        return None
    raw = metric.get("value_policy") == "source_raw_v1"
    if raw and not (
        metric.get("source_amount_base_code")
        or metric.get("source_value_encoding") in {"ratio", "percent"}
    ):
        return None
    hint = metric.get("analysis_hint") or {}
    basis = metric.get("value_basis")
    periods = {row["comparison"] for row in [hint, *facts] if row.get("comparison")}
    roles = {row["comparison_role"] for row in [hint, *facts] if row.get("comparison_role")}
    if basis in COMPARISON_PERIODS:
        periods.add(COMPARISON_PERIODS[basis])
        if metric.get("source_amount_base_code") or (
            not raw and metric.get("unit") in MONEY_UNIT_SCALES
        ):
            roles.add("difference")
    elif basis not in (None, "", "当日数") or basis and (periods or roles):
        return None
    if not periods and not roles:
        return {}
    if len(periods) != 1 or len(roles) != 1:
        return None
    period, role = periods.pop(), roles.pop()
    if period in PERIODS and role in {"difference", "rate"}:
        return {"period": period, "role": role, "rate_comparable": role == "rate"}
    return None


def comparison_groups(
    evidence: dict, *, requested: set[frozenset[str]] | None = None,
) -> list[dict]:
    """按授权回执的原始时间轴和同日同口径原值确定可比关系。"""
    atoms = evidence.get("evidence_items", [])
    if (evidence.get("status") != "succeeded" or evidence.get("has_fact_conflicts")
            or len({item.get("ref") for item in atoms}) != len(atoms)):
        return []
    orgs = evidence.get("org_codes", [])
    if not orgs or not all(orgs) or len(set(orgs)) != len(orgs):
        return []
    # 完整性是回执层属性。仅在缺口能由任务身份精确定位时，保留其他指标的比较。
    excluded: set[str] = set()
    gaps = [item for item in atoms if item.get("type") == "gap"]
    if gaps or evidence.get("gaps") or evidence.get("inquiry_issues") or (
        evidence.get("complete") is not True
        or evidence.get("result_completeness", "complete") != "complete"
        or evidence.get("query_execution", {}).get("status", "completed") != "completed"
        or evidence.get("data_availability", {}).get("status", "available") != "available"
    ):
        tasks = {t["task_id"]: t for t in evidence.get("tasks", []) if t.get("task_id")}
        if len(gaps) != len(evidence.get("gaps", [])):
            return []
        defects = list(evidence.get("inquiry_issues", []))
        for gap in gaps:
            task = tasks.get(gap.get("missing_task_id"))
            if not task or not task.get("request", {}).get("metric_codes"):
                return []
            # 正常查空只缺对应坐标。甲乙有数、丙缺数时，甲乙当日仍然可比。
            if task.get("data_availability", {}).get("missing"):
                continue
            defects.append(task["request"])
        defects.extend(t.get("request", {}) for t in tasks.values()
                       if t.get("status") != "succeeded" or t.get("truncated"))
        if not defects and not gaps:
            return []
        for defect in defects:
            codes = defect.get("metric_codes") or [defect.get("metric_code")]
            if not all(codes):
                return []
            excluded.update(codes)
    metrics = evidence.get("metric_descriptors", [])
    if len({m.get("code") for m in metrics}) != len(metrics):
        return []
    days = sorted(set(evidence.get("actual_dates", [])))
    axis = sorted(set(evidence.get("_comparison_axis", days)) | {
        missing["date"] for task in evidence.get("tasks", [])
        for missing in task.get("data_availability", {}).get("missing", [])
        if missing.get("date")
    })
    by_metric = defaultdict(list)
    for atom in atoms:
        if atom.get("type") == "fact":
            by_metric[atom.get("metric_code")].append(atom)
    groups = []
    for metric in metrics:
        code = metric.get("code")
        facts = by_metric[code]
        if (not code or code in excluded or len(facts) < 2
                or (basis := _comparison_basis(metric, facts)) is None):
            continue
        # 日期是整轮并集。单项覆盖不完整时不跳过缺口将前后两点视为相邻。
        points = {(f.get("date"), f.get("org_code")): f for f in facts}
        if (len(points) != len(facts) or any(not f.get("ref") or not f.get("display")
                or f.get("org_code") not in orgs or f.get("date") not in days for f in facts)):
            continue
        try:
            values = {f["ref"]: Decimal(str(f.get("value"))) for f in facts}
            if (not all(v.is_finite() for v in values.values())
                    or any(date.fromisoformat(day).isoformat() != day for day, _ in points)):
                continue
        except (InvalidOperation, TypeError, ValueError):
            continue
        # 提示只列有限的候选。核验按解读给出的两个引用查原始坐标，与候选取样无关。
        pairs: list[tuple[dict, dict]] = []
        if not basis:
            for org in orgs:
                pairs.extend(
                    (points[a, org], points[b, org]) for a, b in pairwise(axis)
                    if (a, org) in points and (b, org) in points
                )
        if requested is not None:
            lookup = {f["ref"]: f for f in facts}
            for edge in requested:
                if len(edge) == 2 and edge <= lookup.keys():
                    left, right = (lookup[r] for r in edge)
                    if left["date"] == right["date"] and left["org_code"] != right["org_code"]:
                        pairs.append((left, right))
        elif len(orgs) > 1:
            for day in days:
                peers = [points[day, org] for org in orgs if (day, org) in points]
                if len(peers) <= 20:
                    pairs.extend(combinations(peers, 2))
                else:
                    pairs.extend(pairwise(sorted(peers, key=lambda f: values[f["ref"]])))
        for left, right in pairs:
            if left["org_code"] == right["org_code"]:
                kind = "adjacent_values"
            else:
                if left.get("base_date") != right.get("base_date"):
                    continue
                kind = "organization_changes" if basis else "organization_values"
            refs = [left["ref"], right["ref"]]
            relation = comparison_relation(values[refs[0]], values[refs[1]])
            group = {
                "kind": kind, "metric_code": code, "input_refs": refs,
                "relation": relation, **basis,
            }
            if basis:
                group["directions"] = ["increase" if values[r] > 0 else "decrease" if values[r] < 0
                                       else "unchanged" for r in refs]
            elif kind == "adjacent_values":
                group["direction"] = {
                    "lt": "increase", "gt": "decrease", "eq": "unchanged",
                }[relation]
            groups.append(group)
    return groups


def _compile(evidence, measures, peer_groups=()):
    """只编译已登记原子；固定减法采用原始 Decimal，不从舍入后的展示文字反算。"""
    atoms = {item["ref"]: item for item in evidence["evidence_items"]}
    findings, derived = [], []

    def add(kind, text, inputs, *, calculation=None):
        refs = list(dict.fromkeys(item["ref"] for item in inputs))
        if any(ref not in atoms for ref in refs):
            raise ValueError("判断引用必须来自当前回执")
        identity = hashlib.sha256(
            (VERSION + kind + inputs[0]["org_code"] + inputs[0]["date"] + "|".join(refs)).encode()
        ).hexdigest()[:16]
        finding = {
            "ref": f"finding.{identity}",
            "kind": kind,
            "text": f"截至{inputs[0]['date']}，{text}",
            "evidence_refs": refs,
            "date": inputs[0]["date"],
            "org_code": inputs[0]["org_code"],
        }
        if calculation:
            finding["calculation"] = calculation
        findings.append(finding)

    # 每个正式差额优先于相应增幅，避免一项事实重复生成两份方向判断。
    groups = defaultdict(dict)
    for item in measures:
        value = Decimal(item["value"])
        if not value.is_finite() or item["ref"] not in atoms:
            continue
        key = (item["org_code"], item["date"], item["metric_id"])
        old = groups[key].get(item["period"])
        if old is None or old["role"] == "rate" and item["role"] == "difference":
            groups[key][item["period"]] = item

    # 不同比较基期出现反向，是判断需要限定的证据，不能描述为时间上的转折或加速。
    for periods in groups.values():
        ordered = [periods[p] for p in PERIODS if p in periods]
        if len({comparison_direction(Decimal(item["value"])) for item in ordered}) > 1:
            text = "、".join(
                f"{PERIODS[item['period']]}{comparison_direction(Decimal(item['value']))}" for item in ordered
            )
            add(
                "baseline_divergence",
                f"{ordered[0]['label']}{text}。",
                ordered,
            )

    # 只比较配置已明确列为同组分项的正式增幅；不以余额、差额大小冒充增速或贡献。
    rates = defaultdict(dict)
    for item in measures:
        if item["role"] == "rate" and item.get("percent_scale") is not None:
            rates[(item["org_code"], item["date"], item["period"])][item["metric_id"]] = item
    for members in peer_groups:
        for (_, _, period), values in rates.items():
            for left_id, right_id in combinations(dict.fromkeys(members), 2):
                if left_id not in values or right_id not in values:
                    continue
                left, right = values[left_id], values[right_id]
                with localcontext() as context:
                    context.prec = 60
                    a = Decimal(left["value"]) * Decimal(left["percent_scale"])
                    b = Decimal(right["value"]) * Decimal(right["percent_scale"])
                    if not a.is_finite() or not b.is_finite() or a == b:
                        continue
                    high, low = (left, right) if a > b else (right, left)
                    gap = abs(a - b)
                    display = f"{gap.quantize(Decimal('0.01'), rounding=ROUND_HALF_UP):.2f}个百分点"
                formula = {
                    "operation": "rate_gap",
                    "inputs": [high["ref"], low["ref"]],
                    "percent_scales": [high["percent_scale"], low["percent_scale"]],
                    "value": str(gap),
                    "display": display,
                    "unit": "个百分点",
                    "version": VERSION,
                }
                text = (
                    f"{high['label']}的{PERIODS[period]}增幅高于{low['label']}，相差{display}。"
                    if Decimal(display.removesuffix("个百分点"))
                    else f"{high['label']}与{low['label']}的{PERIODS[period]}增幅"
                    "在当前展示精度下接近。"
                )
                add("peer_rate_gap", text, [high, low], calculation=formula)

    for periods in groups.values():
        items = [periods[p] for p in PERIODS if p in periods]
        text = "；".join(
            f"{PERIODS[item['period']]}{comparison_direction(Decimal(item['value']))}" for item in items
        )
        add("comparison_direction", f"{items[0]['label']}{text}。", items)

    # 有界摘要降低上下文成本；未入选的原始事实仍可引用，不代表没有其他发现。
    selected = list({item["ref"]: item for item in findings}.values())[:8]
    for item in selected:
        calculation = item.get("calculation")
        if calculation:
            ref = item["ref"] + ".gap"
            derived.append(
                {
                    "ref": ref,
                    "type": "calculation",
                    "name": "rate_gap",
                    "label": "同基期正式增幅差",
                    "display": calculation["display"],
                    "value": calculation["value"],
                    "unit": calculation["unit"],
                    "date": item["date"],
                    "org_code": item["org_code"],
                    "input_refs": list(item["evidence_refs"]),
                    "calculation": calculation,
                }
            )
            item["evidence_refs"] = [*item["evidence_refs"], ref]
        derived.append(
            {
                "ref": item["ref"],
                "type": "observation",
                "display": item["text"],
                "label": "已核验比较判断",
                "date": item["date"],
                "org_code": item["org_code"],
                "judgment_kind": item["kind"],
                "input_refs": item["evidence_refs"],
                "compiler_version": VERSION,
            }
        )
    evidence["evidence_items"].extend(derived)
    rankings = [
        {"ref": atom["ref"], "kind": "ranking", "text": atom["display"],
         "evidence_refs": atom["input_refs"], "date": atom["date"], "org_code": atom["org_code"]}
        for atom in atoms.values() if atom.get("judgment_kind") == "ranking"
    ]
    evidence["verified_findings"] = {
        "version": VERSION, "items": [*rankings, *selected][:8], "boundary": BOUNDARY
    }
    return evidence


def attach_overview_findings(evidence, topic):
    measures = []
    labels = {item["id"]: item["label"] for item in topic["metrics"]}
    orgs = evidence.get("org_codes", [])
    if len(orgs) != 1:
        return evidence
    for atom in evidence["evidence_items"]:
        match = re.fullmatch(r"([^.]+)\.(mom|yoy|ytd)\.(difference|rate)", atom["ref"])
        if not match or match[1] not in labels or atom.get("value") is None:
            continue
        measures.append(
            {
                **atom,
                "metric_id": match[1],
                "label": labels[match[1]],
                "period": match[2],
                "role": match[3],
                "org_code": orgs[0],
                "date": atom.get("date") or evidence["analysis_date"],
                # overview 的正式增幅绑定与计算回执均为 ratio；展示适配器明确标记。
                "percent_scale": "100"
                if atom.get("value_encoding") == "ratio" and atom.get("unit") == "%"
                else None,
            }
        )
    sources = {item["id"]: item.get("source") for item in topic["metrics"]}
    peers = [
        item["children"]
        for item in topic["relationships"]
        if item["type"] in {"classification", "reconciliation"}
        and len({sources.get(child) for child in item["children"]}) == 1
    ]
    return _compile(evidence, measures, peers)


def analysis_comparison(atom, metric):
    """比较身份只取执行元数据或目录正式口径，报告与判断编译共用。"""
    hint = metric.get("analysis_hint") or {}
    period = atom.get("comparison") or hint.get("comparison")
    role = atom.get("comparison_role") or hint.get("comparison_role")
    if not period and metric.get("value_basis") in PERIODS.values():
        period = next(key for key, value in PERIODS.items() if value == metric["value_basis"])
        role = "rate" if metric.get("name", "").endswith("增幅") else "difference"
    return (period, role) if period in PERIODS and role in {"difference", "rate"} else None


def comparison_label(metric):
    """从正式指标名移除已定义的比较后缀，使判断与单项比较采用同一名称。"""
    return re.sub(r"(?:较上月|较同期|较年初)(?:增幅|增量)?$", "", metric.get("name", ""))


def attach_analysis_findings(evidence):
    if groups := comparison_groups(evidence):
        evidence["comparison_groups"] = groups
    else:
        evidence.pop("comparison_groups", None)
    descriptors = {item["code"]: item for item in evidence["metric_descriptors"]}
    measures = []
    for atom in evidence["evidence_items"]:
        if atom.get("value") is None or not atom.get("date") or not atom.get("org_code"):
            continue
        metric = descriptors.get(atom.get("metric_code"), {})
        hint = metric.get("analysis_hint") or {}
        comparison = analysis_comparison(atom, metric)
        if comparison is None:
            continue
        period, role = comparison
        label = comparison_label(metric)
        measures.append(
            {
                **atom,
                "label": label,
                # 跨主题计划中存款、贷款都可能使用 total/personal，不能混成同一指标。
                "metric_id": f"{hint.get('topic')}:{hint['metric_id']}"
                if hint.get("topic") and hint.get("metric_id")
                else label,
                "period": period,
                "role": role,
            }
        )
    return _compile(evidence, measures)
