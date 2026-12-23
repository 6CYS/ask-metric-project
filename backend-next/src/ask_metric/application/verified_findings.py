"""先从受治理回执形成可复核判断，再交给模型组织正文；不接收模型提供的数值或公式。"""

import hashlib
import re
from collections import Counter, defaultdict
from decimal import ROUND_HALF_UP, Decimal, localcontext
from itertools import combinations

from ask_metric.domain.metric_value_semantics import (
    comparison_encoding_confirmed,
    is_ordinal_metric,
)

VERSION = "verified-findings-v1"
PERIODS = {"mom": "较上月", "yoy": "较同期", "ytd": "较年初"}
BOUNDARY = "判断仅覆盖所引机构、观测日与比较基期；不证明连续趋势、业务因果、监管达标或经营好坏。"


def comparison_direction(value):
    return "增加" if value > 0 else "减少" if value < 0 else "持平"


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
    return re.sub(r"(?:较上月|较同期|较年初)(?:增幅)?$", "", metric.get("name", ""))


def _confirmed_missing(evidence):
    """只认完整查询逐项声明的缺数。最新值策略无记录时没有可填的统计日。"""
    missing = defaultdict(set)
    for task in evidence.get("tasks", []):
        data = task.get("data_availability") or {}
        if (data.get("missing_scope_truncated") is not False
                or data.get("status") not in {"partial", "no_values", "null_values"}):
            continue
        request = task.get("request") or {}
        latest = request.get("selection") in {"latest", "latest_in_range"}
        organizations = set(request.get("org_codes", []))
        for item in data.get("missing", []):
            code, org, day = item.get("metric_code"), item.get("org_code"), item.get("date")
            if ((day or latest) and item.get("reason") in {"no_value", "null_value"}
                    and code in request.get("metric_codes", []) and org in organizations):
                missing[code, day].add(org)
    return missing


def _direction_groups(evidence, measures, descriptors):
    """按正式差额的实际方向合并同组机构，不枚举指标组合，也不从摘要推断全体。"""
    codes = list(dict.fromkeys(evidence.get("org_codes", [])))
    if (evidence.get("execution_mode") != "inquiry" or len(codes) < 2
            or evidence.get("inquiry_issues") or evidence.get("has_fact_conflicts")):
        return []
    execution = evidence.get("query_execution")
    if execution and (execution.get("status") != "completed" or execution.get("truncated")):
        return []
    if any(t.get("status") != "succeeded" or t.get("truncated") is not False
           for t in evidence.get("tasks", [])):
        return []
    missing = _confirmed_missing(evidence) if execution else {}
    steps = {s["id"] for s in evidence.get("plan", {}).get("steps", [])
             if s["method"] == "observe" and not s.get("ranking_scope_step")}
    organizations = set(codes)
    by_period: defaultdict[tuple[str, str], defaultdict[str, list[dict]]] = defaultdict(
        lambda: defaultdict(list)
    )
    for item in measures:
        if (item["type"] == "fact" and item["role"] == "difference"
                and steps.intersection(item.get("step_ids", []))):
            by_period[item["date"], item["period"]][item["metric_code"]].append(item)

    result = []
    for (day, period), series in by_period.items():
        changes = {}
        scopes = defaultdict(list)
        for code, items in series.items():
            metric = descriptors.get(code, {})
            if (not comparison_encoding_confirmed(metric) or is_ordinal_metric(metric)
                    or any(i.get("unit", metric.get("unit")) != metric.get("unit")
                           or i.get("value_policy", metric.get("value_policy"))
                           != metric.get("value_policy") for i in items)):
                continue
            covered = frozenset(i["org_code"] for i in items)
            absent = missing.get((code, day), set()) | missing.get((code, None), set())
            if (len(items) != len(covered) or not covered <= organizations
                    or organizations - covered != absent):
                continue
            values = {i["org_code"]: Decimal(i["value"]) for i in items}
            if all(value.is_finite() for value in values.values()):
                changes[code] = {org: comparison_direction(v) for org, v in values.items()}
                scopes[covered].append(code)
        if not changes:
            continue
        # 联合方向只在交集判断，列的原覆盖更广时保留其独立统计。
        if common := frozenset.intersection(*scopes):
            scopes[common] = list(changes)
        for cohort, metrics in scopes.items():
            members = [org for org in codes if org in cohort]
            groups = defaultdict(list)
            for org in members:
                groups[tuple(changes[code][org] for code in metrics)].append(org)
            result.append({
                "date": day, "period": period,
                "covered_org_codes": members,
                "missing_org_codes": [org for org in codes if org not in cohort],
                "input_refs": [i["ref"] for code in metrics for i in series[code]
                               if i["org_code"] in cohort],
                "counts": {code: dict(Counter(changes[code][o] for o in members))
                           for code in metrics},
                "groups": [{"directions": dict(zip(metrics, pattern, strict=True)),
                            "org_codes": orgs, "count": len(orgs)}
                           for pattern, orgs in groups.items()],
            })
    return result


def attach_analysis_findings(evidence):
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
    result = _compile(evidence, measures)
    if groups := _direction_groups(evidence, measures, descriptors):
        result["verified_findings"]["direction_groups"] = groups
    return result
