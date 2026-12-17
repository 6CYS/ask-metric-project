"""从已授权分析证据生成追问视图和紧凑事实摘要，不修改原运行记录。"""

import re
from collections import defaultdict
from collections.abc import Collection, Iterator
from copy import deepcopy
from datetime import date
from decimal import ROUND_DOWN, Decimal, InvalidOperation
from typing import NoReturn, NotRequired, TypedDict

from ask_metric.application.verified_findings import PERIODS, analysis_comparison
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.metric_value_semantics import is_raw_amount_base, is_raw_amount_difference
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES


class NarrativeParagraph(TypedDict):
    text: str
    evidence_refs: list[str]
    chart_refs: NotRequired[list[str]]


class NarrativeCoverage(TypedDict):
    coverage: list[str]
    replaced_gaps: list[str]
    missing_count: int


class FactNarrative(NarrativeCoverage):
    paragraphs: list[NarrativeParagraph]
    evidence_refs: list[str]


NarrativeGroupKey = tuple[str, str | None, tuple[str, ...]]


class _NarrativeGroup(TypedDict):
    metric: dict
    day: str | None
    organizations: dict[str, str]
    atoms: dict[str, dict]
    rankings: set[tuple[str, int]]


def _rows_with_source_facts(sources: list[dict]) -> Iterator[tuple[dict, list[dict], bool]]:
    """返回行、同源事实和归属是否可区分。旧行只在正式名称、日期与显示值足以区分时确定机构。"""
    organizations: dict[str, set[str]] = defaultdict(set)
    for source in sources:
        for code, name in zip(
            source.get("org_codes", []), source.get("org_names", []), strict=False
        ):
            organizations[name].add(code)
        for atom in source["evidence_items"]:
            if atom.get("type") == "fact" and atom.get("org_code") and atom.get("org_name"):
                organizations[atom["org_name"]].add(atom["org_code"])
    for source in sources:
        by_name_date: dict[tuple, list[dict]] = defaultdict(list)
        for atom in source["evidence_items"]:
            if atom.get("type") == "fact":
                key = (atom.get("metric_name"), atom.get("org_name"), atom.get("date"))
                by_name_date[key].append(atom)
        for row in source["rows"]:
            key = (row["metric_name"], row["org_name"], row["stat_date"])
            candidates = by_name_date.get(key, [])
            coded = bool(row.get("org_code") or row.get("metric_code"))
            if coded:
                candidates = [
                    atom for atom in candidates
                    if (not row.get("org_code") or row["org_code"] == atom.get("org_code"))
                    and (not row.get("metric_code")
                         or row["metric_code"] == atom.get("metric_code"))
                ]
            exact = [atom for atom in candidates if atom.get("display") == row["metric_value"]]
            # 旧表的简写显示可能不同于事实的完整说明；可确认机构时只沿用原表，不据此补原值。
            ambiguous_name = len(organizations[row["org_name"]]) > 1
            if not exact and (coded or ambiguous_name):
                continue
            facts = exact or candidates
            identities = {(atom.get("metric_code"), atom.get("org_code")) for atom in facts}
            distinguishable = len(identities) <= 1 and (
                not ambiguous_name or bool(facts and facts[0].get("org_code")))
            if distinguishable and ambiguous_name and not row.get("org_code"):
                row = {**row, "org_code": facts[0]["org_code"]}
            yield row, facts, distinguishable


def expanded_report_refs(
    atoms: dict[str, dict], references: Collection[str] | None = None
) -> set[str]:
    """正文、追问及恢复都须从判断回溯到完整依据，拒绝缺失引用或循环依赖。"""
    selected, visiting = set(), set()

    def visit(ref: str) -> None:
        if ref not in atoms or ref in visiting:
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE",
                "判断证据链不完整，请重新取数。",
                status_code=422,
            )
        if ref in selected:
            return
        visiting.add(ref)
        for parent in atoms[ref].get("input_refs", []):
            visit(parent)
        visiting.remove(ref)
        selected.add(ref)

    for ref in atoms if references is None else references:
        visit(ref)
    return selected


def focused_sources(sources: list[dict], references: list[str]) -> list[dict]:
    """按所选事实及完整依据链投影，不扩入同指标的其他机构或期间。"""
    atoms = {atom["ref"]: atom for source in sources for atom in source["evidence_items"]}
    selected = expanded_report_refs(atoms, references)
    codes = {atoms[ref]["metric_code"] for ref in selected if atoms[ref].get("metric_code")}
    if not codes and not any(atoms[ref].get("type") == "gap" for ref in selected):
        raise ApplicationError(
            "ANALYSIS_REPORT_REFERENCE",
            "追问需引用具体指标事实、已确认缺数或具有完整依据的判断。",
            status_code=422,
        )
    views = []
    for original in sources:
        source = deepcopy(original)
        # 只投影已授权事实，不让缩减后的日期集合重新定义相邻关系。
        source.setdefault("_comparison_axis", sorted(set(original.get("actual_dates", []))))
        source_codes = {
            atom["metric_code"] for atom in source["evidence_items"]
            if atom["ref"] in selected and atom.get("metric_code")
        }
        # 旧缺数原子只有运行级身份；沿用该运行已鉴权的指标与期间，不解析说明文字。
        selected_gap = any(
            atom["ref"] in selected and atom.get("type") == "gap"
            for atom in source["evidence_items"]
        )
        if selected_gap:
            source_codes.update(metric["code"] for metric in source["metric_descriptors"])
        metrics = [
            metric for metric in source["metric_descriptors"] if metric["code"] in source_codes
        ]
        bindings = {metric["binding_ref"] for metric in metrics}
        steps = [
            step for step in source["plan"]["steps"] if bindings.intersection(step["metric_refs"])
        ]
        full_steps = {step["id"] for step in steps if set(step["metric_refs"]) <= bindings}
        ranking_steps = {
            (step["id"], metric["code"]) for step in steps if step["method"] == "ranking"
            for metric in metrics if metric["binding_ref"] in step["metric_refs"]
        }
        # selected 已在全部授权来源中展开完整依据链；跨运行计算的父事实可位于另一份视图。
        # 每份视图仍只投影自己的原子，末尾统一检查所有所选依据确实保留。
        allowed = set(selected)
        # 跨指标判断只有全部输入均在视图中才保留，不能将半条证据链当成完整结论。
        changed = True
        while changed:
            added = {
                atom["ref"]
                for atom in source["evidence_items"]
                if atom.get("input_refs") and set(atom["input_refs"]) <= allowed
                and atom.get("judgment_kind") != "filter"
            }
            changed = not added <= allowed
            allowed.update(added)
        projected_atoms = [
            atom
            for atom in source["evidence_items"]
            if atom["ref"] in allowed and set(atom.get("input_refs", [])) <= allowed
        ]
        if not projected_atoms:
            continue
        selected_orgs = {atom["org_code"] for atom in projected_atoms if atom["type"] == "fact"}
        gaps = [atom["display"] for atom in projected_atoms if atom["type"] == "gap"]
        # 缺数原子仅有运行级归属，保留该查询的已授权范围，不从说明文字猜机构。
        if gaps:
            selected_orgs.update(source["org_codes"])
        # 同一步可独立排名多个指标。只随所选排名保留该指标当日的完整参评依据，
        # 不能因为同一步的另一项未被追问而丢失名次，也不能缩小参评样本。
        observations = []
        for item in source["observations"]:
            ref = item["ref"]
            if ref not in allowed:
                continue
            step_id = item.get("step_id")
            if item["type"] != "ranking":
                if step_id in full_steps:
                    observations.append(item)
                continue
            metric = item.get("metric")
            inputs = [atoms[key] for key in atoms[ref].get("input_refs", [])]
            ids = item.get("comparison_fact_refs", [])
            if (
                (step_id, metric) in ranking_steps and inputs and len(ids) == len(inputs)
                and all(
                    a["type"] == "fact" and a.get("metric_code") == metric
                    and a.get("date") == item.get("date") and a.get("fact_id")
                    for a in inputs
                )
                and {a["fact_id"] for a in inputs} == set(ids)
            ):
                observations.append(item)
        # 筛选判断明确包含有值和缺数机构；仅回读数值时不扩大本轮范围。
        filter_missing_orgs = {
            code
            for item in observations if item["type"] == "filter"
            for code in item["missing_org_codes"]
        }
        selected_orgs.update(filter_missing_orgs)
        organizations = dict(zip(source["org_codes"], source["org_names"], strict=True))
        rows = []
        roles_by_ref: dict[str, set[str]] = defaultdict(set)
        for row, facts, distinguishable in _rows_with_source_facts([source]):
            selected_refs = [atom["ref"] for atom in facts if atom["ref"] in allowed]
            if selected_refs and distinguishable:
                rows.append(row)
            for ref in selected_refs:
                roles_by_ref[ref].add(row["value_role"])
        source["org_codes"] = [code for code in source["org_codes"] if code in selected_orgs]
        source["org_names"] = [organizations[code] for code in source["org_codes"]]
        source["rows"] = rows
        source["row_count"] = len(source["rows"])
        if not selected_gap:
            confirmed_dates = {
                atoms[ref]["date"] for ref, roles in roles_by_ref.items() if roles == {"分析时点"}
            }
            source["actual_dates"] = sorted(
                {row["stat_date"] for row in source["rows"] if row["value_role"] == "分析时点"}
                | confirmed_dates
            )
            source["analysis_date"] = max(source["actual_dates"], default=None)
        source["metric_descriptors"], source["evidence_items"], source["observations"] = (
            metrics,
            projected_atoms,
            observations,
        )
        if source.get("trend_windows"):
            source["trend_windows"] = [
                window for window in source["trend_windows"]
                if window["metric_code"] in source_codes
            ]
        # 原计划完整保留作审计依据，投影视图不是一份可再次执行的缩减计划。
        # 所选历史事实不继承原计划的未完成项；本轮查询覆盖由调用方保留原始来源。
        source["requirement_dispositions"] = []
        source["gaps"] = gaps
        source["limitations"] = list(
            dict.fromkeys(note for metric in metrics for note in metric.get("limitations", []))
        )
        source["complete"] = not (gaps or filter_missing_orgs)
        views.append(source)
    if not views or not selected <= {
        atom["ref"] for source in views for atom in source["evidence_items"]
    }:
        raise ApplicationError(
            "ANALYSIS_REPORT_REFERENCE",
            "追问所选依据不完整，不能缩小后丢弃被引用的事实。",
            status_code=422,
        )
    return views


def validated_report_atoms(sources: list[dict]) -> dict[str, dict]:
    """先核对整份来源的事实身份，不能靠裁剪错误段落掩盖冲突或越界证据。"""
    atoms: dict[str, dict] = {}
    identities: dict[tuple[str, str, str], tuple[Decimal | None, str, str | None, str | None]] = {}
    catalog: dict[str, tuple[object, ...]] = {}

    def reject() -> NoReturn:
        raise ApplicationError(
            "ANALYSIS_REPORT_REFERENCE", "报告事实身份、数值或依据链不一致，请重新取数。",
            status_code=422,
        )

    for source in sources:
        metrics = {item["code"]: item for item in source["metric_descriptors"]}
        bindings = {item["binding_ref"] for item in source["metric_descriptors"]}
        if len(metrics) != len(source["metric_descriptors"]) or len(bindings) != len(metrics):
            reject()
        for metric in metrics.values():
            ref = metric["binding_ref"]
            metric_identity = tuple(metric.get(key) for key in (
                "code", "name", "unit", "value_basis", "quantity_kind", "metadata_version",
                "analysis_hint", "value_policy",
            ))
            if ref in catalog and catalog[ref] != metric_identity:
                reject()
            catalog[ref] = metric_identity
        steps = source["plan"]["steps"]
        if (not bindings <= {ref for step in steps for ref in step["metric_refs"]}
                or any(step["method"] not in {"observe", "compare", "trend", "ranking", "structure", "filter"}
                       for step in steps)):
            reject()
        codes, names = source["org_codes"], source["org_names"]
        if len(codes) != len(set(codes)) or len(codes) != len(names):
            reject()
        organizations = dict(zip(codes, names, strict=True))
        days = set(source["actual_dates"]) | {row["stat_date"] for row in source["rows"]}
        for atom in source["evidence_items"]:
            ref = atom["ref"]
            if ref in atoms and atoms[ref] != atom:
                reject()
            atoms[ref] = atom
            if atom.get("type") not in {"fact", "calculation"}:
                continue
            value = atom.get("value")
            try:
                if value is not None and not Decimal(value).is_finite():
                    reject()
            except (InvalidOperation, TypeError, ValueError):
                reject()
            if atom["type"] != "fact":
                continue
            metric = metrics.get(atom.get("metric_code"))
            if (not metric or atom.get("metric_name") != metric["name"]
                    or atom.get("org_code") not in organizations
                    or atom.get("org_name") != organizations[atom["org_code"]]
                    or not isinstance(atom.get("display"), str)
                    or any(atom.get(key) is not None and metric.get(key) is not None
                           and atom[key] != metric[key]
                           for key in ("unit", "metadata_version", "value_policy"))):
                reject()
            try:
                date.fromisoformat(atom["date"])
            except (KeyError, TypeError, ValueError):
                reject()
            if atom["date"] not in days:
                reject()
            fact_identity = (atom["metric_code"], atom["org_code"], atom["date"])
            content = (Decimal(value) if value is not None else None,
                       atom["display"], atom.get("unit"), atom.get("metadata_version"))
            if fact_identity in identities and identities[fact_identity] != content:
                reject()
            identities[fact_identity] = content
    return atoms


def unconfirmed_ratio(metric: dict) -> bool:
    return (metric.get("value_policy") != "source_raw_v1" and metric.get("unit") in {"%", "％"}
            and metric.get("value_encoding") not in {"ratio", "percent"})


def calculation_paragraph(atom: dict, atoms: dict, metric: dict, org_name: str) -> NarrativeParagraph:
    """按已核验的运算与输入标明结果的机构、日期和口径。"""
    reference = "{{" + atom["ref"] + "|signed}}"
    label = atom.get("metric_name") or atom.get("label") or "已核验计算"
    inputs = [atoms.get(ref, {}) for ref in atom.get("input_refs", [])]
    operation = {"current-base": "取值差额", "(current-base)/base": "相对差异率"}.get(
        atom.get("formula", "")
    )
    if atom.get("name") in {"amount_difference", "amount_ratio", "reconcile"}:
        operator = " ÷ " if atom["name"] == "amount_ratio" else " − "
        formula = operator.join(item["metric_name"] for item in inputs)
        text = f"{atom['date']}，{org_name}按原值测算，{formula} 的结果为{reference}。"
        if atom["name"] == "reconcile":
            value = Decimal(atom["value"])
            status = "为零" if not value else "非零"
            scale = MONEY_UNIT_SCALES.get(atom.get("unit", ""))
            if scale and 0 < value.copy_abs() * scale < Decimal("0.01"):
                sign = "负值" if value < 0 else "正值"
                reference = sign + "，绝对值小于0.01元{{" + atom["ref"] + "|cite}}"
            text = (f"{atom['date']}，{org_name}按{formula}核对，原值差额{status}（{reference}）。"
                    "此项只核对所选输入，不能据此认定完整组成或经营原因。")
    elif operation and len(inputs) == 2 and all(item.get("type") == "fact" for item in inputs):
        current, base = inputs
        text = (
            f"{current['org_name']}（{current['date']}）相对"
            f"{base['org_name']}（{base['date']}）的{label}{operation}为{reference}。"
        )
    else:
        day = atom.get("date")
        scope = f"{day}，" if day and day not in atom["display"] else ""
        comparison = analysis_comparison(atom, metric)
        if comparison:
            period, role = comparison
            label += " " + PERIODS[period] + ("差额" if role == "difference" else "增幅")
        text = f"{scope}{org_name} {label}：{reference}。"
    return {"text": text, "evidence_refs": [atom["ref"]]}


def fact_narrative(
    sources: list[dict], *, exact_run_refs: Collection[str] = (), ranking_preview_limit: int | None = None,
) -> FactNarrative:
    """按正式指标、日期和机构范围重建事实，不从失败草稿中挑选文字。"""
    displayed_refs = set()
    atoms = {atom["ref"]: atom for source in sources for atom in source["evidence_items"]}
    unknown_codes = {metric["code"] for source in sources
                     for metric in source["metric_descriptors"] if unconfirmed_ratio(metric)}
    excluded_refs = {ref for ref, atom in atoms.items() if atom.get("metric_code") in unknown_codes}
    while True:
        dependents = {ref for ref, atom in atoms.items()
                      if set(atom.get("input_refs", [])) & excluded_refs}
        if dependents <= excluded_refs:
            break
        excluded_refs.update(dependents)
    groups: dict[NarrativeGroupKey, _NarrativeGroup] = {}
    for source in sources:
        organizations = dict(zip(source["org_codes"], source["org_names"], strict=True))
        for metric in source["metric_descriptors"]:
            metric_atoms = [atom for atom in source["evidence_items"]
                     if atom["type"] == "fact" and atom.get("metric_code") == metric["code"]]
            days = sorted({atom["date"] for atom in metric_atoms} or set(source["actual_dates"]))
            ranking_options = {
                (step["position"], step["top_n"])
                for step in source["plan"]["steps"]
                if step["method"] == "ranking" and metric["binding_ref"] in step["metric_refs"]
                and step.get("position") in {"top", "bottom"}
                and isinstance(step.get("top_n"), int) and 1 <= step["top_n"] <= 100
            }
            for day in days or [None]:
                day_atoms = {atom["ref"]: atom for atom in metric_atoms if atom["date"] == day}
                # 精确历史不构造未选中的指标、日期、机构组合；本轮仍按完整目标核对缺数。
                group_organizations = organizations
                if source["run_ref"] in exact_run_refs:
                    selected_orgs = {atom["org_code"] for atom in day_atoms.values()}
                    group_organizations = {
                        code: name for code, name in organizations.items() if code in selected_orgs
                    }
                # 同一正式绑定、时点和范围才可合并补查；冲突已在来源校验中拒绝。
                key = (metric["binding_ref"], day, tuple(sorted(group_organizations)))
                group = groups.setdefault(key, {"metric": metric, "day": day,
                    "organizations": group_organizations, "atoms": {}, "rankings": set()})
                group["atoms"].update(day_atoms)
                group["rankings"].update(ranking_options)
    paragraphs: list[NarrativeParagraph] = []
    references: list[str] = []
    missing: set[tuple[NarrativeGroupKey, str]] = set()
    coverage_groups: dict[tuple[str | None, tuple[str, ...], bool], list[str]] = {}
    replaced_gaps: list[str] = []
    compared_refs, ranked_refs = set(), set()
    ranking_rows_left = ranking_preview_limit
    ranking_abbreviated = False
    for key, group in groups.items():
        metric, day, organizations = group["metric"], group["day"], group["organizations"]
        if unconfirmed_ratio(metric):
            continue
        facts: dict[str, tuple[Decimal, dict]] = {}
        for atom in group["atoms"].values():
            if atom.get("value") is not None:
                facts.setdefault(atom["org_code"], (Decimal(atom["value"]), atom))
        ordered = sorted(facts.values(), key=lambda item: (item[0], item[1]["org_code"]))
        is_comparison = bool(ordered) and all(
            analysis_comparison(atom, metric) is not None for _, atom in ordered
        )
        selected_groups = []
        if group["rankings"]:
            for position, top_n in sorted(group["rankings"]):
                selected = sorted(ordered, key=lambda item: (
                    item[0].copy_negate() if position == "top" else item[0], item[1]["org_code"],
                ))[:top_n]
                label = "按已确认排序列示（从高到低）" if position == "top" \
                    else "按已确认排序列示（从低到高）"
                selected_groups.append((label, selected))
        elif is_comparison:
            negative = [item for item in ordered if item[0] < 0][:10]
            positive = sorted((item for item in ordered if item[0] > 0),
                              key=lambda item: (item[0].copy_negate(), item[1]["org_code"]))[:4]
            selected_groups = [("负向变动（按比较值从低到高，列示部分机构）", negative),
                               ("正向变动（按比较值从高到低，列示部分机构）", positive),
                               ("零变动（列示部分机构）", ordered[:4]
                                if not negative and not positive else [])]
        elif ordered:
            selected_groups = [("已取得的观测值（列示部分机构）",
                                sorted(ordered, key=lambda item: item[1]["org_code"])[:4])]
        selected_groups = [
            (label, [item for item in selected if item[1]["ref"] not in displayed_refs])
            for label, selected in selected_groups
        ]
        single_institution = len(organizations) == 1 and not group["rankings"]
        if any(selected for _, selected in selected_groups):
            # 部分列示仍代表这个指标、日期和机构范围；不再逐家补同类方向或排名。
            group_refs = {atom["ref"] for _, atom in ordered}
            if is_comparison:
                compared_refs.update(group_refs)
            if group["rankings"]:
                ranked_refs.update(group_refs)
        if group["rankings"] and ranking_rows_left is not None:
            # 只限制向正文投影的行数；原排名、明细及实际缺数范围仍取完整回执。
            preview = []
            for label, selected in selected_groups:
                visible = selected[:ranking_rows_left]
                ranking_abbreviated |= len(visible) < len(selected)
                ranking_rows_left -= len(visible)
                preview.append((label, visible))
            selected_groups = preview
        if not single_institution and any(selected for _, selected in selected_groups):
            title = f"**{metric['name']}**" + (f"（{day}）" if day else "")
            if is_comparison:
                title += "\n以下仅比较已取得有效值的机构，不能据此确认整体变化或完整贡献。"
            paragraphs.append({"text": title, "evidence_refs": []})
        for label, selected in selected_groups:
            if selected:
                if single_institution:
                    _, atom = selected[0]
                    comparison_basis = analysis_comparison(atom, metric)
                    name, expression, modifier = metric["name"], "为", ""
                    if comparison_basis:
                        period, role = comparison_basis
                        name = re.sub(r"(?:较上月|较同期|较年初)(?:增幅)?$", "", name)
                        expression = PERIODS[period] + ("增幅为" if role == "rate" else "")
                        modifier = "|signed" if role == "rate" else "|change"
                        if (metric.get("value_policy") == "source_raw_v1" and metric.get("quantity_kind") == "ratio"
                                and metric.get("source_value_encoding") not in {"ratio", "percent"}):
                            expression = PERIODS[period] + "变动原值为"
                            modifier = "|signed"
                    paragraphs.append({
                        "text": f"截至{day}，{atom['org_name']}{name}{expression}"
                                + "{{" + atom["ref"] + modifier + "}}。",
                        "evidence_refs": [atom["ref"]],
                    })
                    displayed_refs.add(atom["ref"])
                    continue
                if group["rankings"]:
                    text = f"**{label}**\n\n| 机构 | 指标值 |\n|---|---|\n" + "\n".join(
                        f"| {atom['org_name']} | " + "{{" + atom["ref"] + "}} |"
                        for _, atom in selected
                    )
                else:
                    modifier = "|signed" if is_comparison else ""
                    text = f"**{label}**\n" + "\n".join(
                        f"{index}. {atom['org_name']}：" + "{{" + atom["ref"] + modifier + "}}。"
                        for index, (_, atom) in enumerate(selected, 1)
                    )
                paragraphs.append({
                    "text": text,
                    "evidence_refs": [atom["ref"] for _, atom in selected],
                })
                displayed_refs.update(atom["ref"] for _, atom in selected)
        missing_organizations = set(organizations) - facts.keys()
        if missing_organizations:
            identity = (day, tuple(sorted(missing_organizations)), bool(facts))
            coverage_groups.setdefault(identity, []).append(metric["name"])
            # 兼容执行器已保存的缺数说明；可见摘要使用同一缺失集合的合并说明。
            replaced_gaps.append(
                f"{metric['name']}在{day}有{len(missing_organizations)}家机构未取得有效值；"
                "排名仅覆盖实际有数据的机构。"
            )
        references.extend(atom["ref"] for atom in group["atoms"].values())
        missing.update((key, org) for org in missing_organizations)
    if ranking_abbreviated:
        paragraphs.append({"text": "其余排名结果可展开数据明细查看。", "evidence_refs": []})
    seen_findings = set()
    for source in sources:
        organizations = dict(zip(source["org_codes"], source["org_names"], strict=True))
        metrics = {metric["code"]: metric for metric in source["metric_descriptors"]}
        # 已核验计算和判断保留原引用，不在报告层重新推导或扩大其含义。
        for atom in source["evidence_items"]:
            if not (atom.get("judgment_kind") or atom["type"] == "calculation") \
                    or atom["ref"] in seen_findings:
                continue
            seen_findings.add(atom["ref"])
            if atom["ref"] in excluded_refs:
                continue
            covered = ranked_refs if atom.get("judgment_kind") == "ranking" else (
                compared_refs if atom.get("judgment_kind") in {
                    "comparison_direction", "baseline_divergence",
                } else set()
            )
            if atom["ref"] in displayed_refs or (
                atom.get("judgment_kind") and atom.get("input_refs")
                and set(atom["input_refs"]) <= displayed_refs | covered
            ):
                continue
            org = organizations.get(atom.get("org_code"), "")
            if atom.get("judgment_kind"):
                text = (f"{org}：" if org else "") + "{{" + atom["ref"] + "}}"
                paragraphs.append({"text": text, "evidence_refs": [atom["ref"]]})
            else:
                paragraphs.append(calculation_paragraph(atom, atoms, metrics.get(atom.get("metric_code"), {}), org))
            references.append(atom["ref"])
    coverage = []
    multiple_dates = len({group["day"] for group in groups.values()}) > 1
    for (day, absent, has_facts), names in coverage_groups.items():
        label = "、".join(dict.fromkeys(names)) + (f"（{day}）" if day and multiple_dates else "")
        coverage.append(label + (f"：还有{len(absent)}家机构暂无数据，未纳入本次分析。"
                                 if has_facts else "：当前机构范围暂无数据，暂无法分析。"))
    if not paragraphs and not coverage and not displayed_refs \
            and not any(source["gaps"] for source in sources) \
            and not any(unconfirmed_ratio(item["metric"]) for item in groups.values()):
        raise ApplicationError("ANALYSIS_REPORT_SUMMARY", "没有可交付的已核验事实或缺口。",
                               status_code=422)
    return {"paragraphs": paragraphs, "coverage": coverage, "replaced_gaps": replaced_gaps,
            "evidence_refs": list(dict.fromkeys(references)), "missing_count": len(missing)}


def raw_report_value(atom: dict, presentation: dict | None) -> str | None:
    """明细只附可按已知口径解释的原值，尤其不能自行推断百分比编码。"""
    if (not presentation and atom.get("value_policy") != "source_raw_v1"
            and atom.get("unit") not in {"元", "万元", "亿元", "户", "个", "家", "笔"}):
        return None
    value = str(atom.get("value", ""))
    try:
        return value if Decimal(value).is_finite() else None
    except InvalidOperation:
        return None


def _detail_ranks(
    sources: list[dict], rankings_by_fact: dict[str, list[dict]],
) -> dict[tuple[str, str, str], tuple[int, str]]:
    """同一指标、日期的明细只能展示一个比较范围、一个方向及无冲突的签发序号。"""
    boards: dict[tuple, set] = defaultdict(set)
    positions: dict[tuple, set] = defaultdict(set)
    for source in sources:
        facts = {a["ref"]: a for a in source["evidence_items"] if a["type"] == "fact"}
        observations = {o["ref"]: o for o in source["observations"]
                        if o.get("type") == "ranking" and o.get("ref")}
        if not observations:
            continue
        scope = frozenset(source["org_codes"])
        for ref, fact in facts.items():
            group = (fact["metric_code"], fact["date"])
            for judgment in rankings_by_fact.get(ref, []):
                observation = observations.get(judgment["ref"])
                if not observation:
                    continue
                inputs = [facts[item] for item in judgment["input_refs"] if item in facts]
                members = frozenset(item["org_code"] for item in inputs)
                if (len(inputs) != len(judgment["input_refs"]) or len(members) != len(inputs)
                        or judgment["rank"] > len(members)
                        or {i.get("fact_id") for i in inputs}
                        != set(observation["comparison_fact_refs"])
                        or any((i["metric_code"], i["date"]) != group for i in inputs)):
                    continue
                boards[group].add((scope, members, judgment["position"]))
                positions[group].add((fact["org_code"], judgment["rank"]))
    ranks = {}
    for group, entries in positions.items():
        if (len(boards[group]) != 1 or len({org for org, _ in entries}) != len(entries)
                or len({rank for _, rank in entries}) != len(entries)):
            continue
        _, _, direction = next(iter(boards[group]))
        for org, rank in entries:
            ranks[(*group, org)] = (rank, direction)
    return ranks


def report_rows(sources: list[dict], presentations: dict[str, dict] | None = None,
                rankings_by_fact: dict[str, list[dict]] | None = None) -> list[dict]:
    """从已核验事实生成明细，已确认的金额按来源单位截取整数。"""
    metrics = {}
    for source in sources:
        for metric in source.get("metric_descriptors", []):
            name = metric.get("name") or ""
            # 兼容仅保存正式全名的旧目录。名称归一只用于明细展示。
            if not metric.get("base_name") and name.endswith("当日数"):
                metric = {**metric, "base_name": name.removesuffix("当日数")}
            metrics[metric["code"]] = metric
    raw_amount_codes = {
        code for code, metric in metrics.items()
        if is_raw_amount_base(metric) or is_raw_amount_difference(metric, metrics.values())
    }
    rows = {}
    ranks = _detail_ranks(sources, rankings_by_fact) if rankings_by_fact else {}
    ranked_groups: dict[tuple, int] = {}
    rank_order = {}
    for row, facts, distinguishable in _rows_with_source_facts(sources):
        if not distinguishable:
            continue
        values, formatted = set(), []
        for atom in facts:
            if atom.get("display") != row["metric_value"]:
                continue
            presentation = presentations.get(atom.get("ref", "")) if presentations else None
            value = raw_report_value(atom, presentation)
            if value is None:
                continue
            if presentation is not None:
                formatted.append(presentation)
            values.add((
                value, atom.get("unit"), atom.get("value_policy"), atom.get("metric_code"),
            ))
        result = {name: value for name, value in row.items()
                  if name not in {"raw_value", "source_metric_value", "unit", "rank", "rank_position"}}
        if len(values) == 1:
            raw_value, unit, policy, code = next(iter(values))
            result.update(raw_value=raw_value, unit=unit)
            is_amount = (
                code in raw_amount_codes if policy == "source_raw_v1" else unit in MONEY_UNIT_SCALES
            )
            if is_amount:
                amount = Decimal(raw_value)
                whole = amount.to_integral_value(rounding=ROUND_DOWN)
                if whole != amount:
                    # 表格和图表共用既有取整展示；另存已核验金额供明细对账。
                    result["source_metric_value"] = result.pop("raw_value")
                    result["metric_value"] = format(whole, "f") if whole else "0"
            if policy == "source_raw_v1":
                result.update(value_policy=policy, metric_code=code)
            if formatted and all(item == formatted[0] for item in formatted):
                result["value_presentation"] = formatted[0]
        fact = facts[0] if facts else {}
        row_key = (fact.get("metric_code") or row["metric_name"],
                   fact.get("org_code") or row["org_name"], row["stat_date"], row["value_role"])
        group = (row_key[0], row_key[2])
        rank = ranks.get((*group, row_key[1])) if fact else None
        if rank and row["value_role"] == "分析时点" and fact.get("display") == row["metric_value"]:
            result["rank"], result["rank_position"] = rank
            rank_order[row_key] = (ranked_groups.setdefault(group, len(ranked_groups)), rank[0])
        rows[row_key] = result
    if rank_order:
        return [rows[key] for key in sorted(
            rows, key=lambda key: rank_order.get(key, (len(ranked_groups), 0)),
        )]
    return list(rows.values())


def shared_date_text(text: str, dates: list[str]) -> str:
    """全部观测同日时精简段首和标题的重复日期，正文比较日期与代码原样保留。"""
    if len(dates) != 1:
        return text
    day = dates[0]
    variants = [re.escape(day), f"{int(day[:4])}年0?{int(day[5:7])}月0?{int(day[8:10])}日"]
    # 段落已绑定依据编号；只精简同一行且后面仍有正文的日期，不能吞掉空行或清空日期段。
    pattern = re.compile(
        r"(^|\n\s*\n)([ \t]*)(?:截至|截止)[^\S\r\n]*(?:"
        + "|".join(variants)
        + r")日?[^\S\r\n]*[，,：:][^\S\r\n]*(?=\S)"
    )
    parts = re.split(r"(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)", text)
    heading_date = re.compile(
        r"[（(](?:截至|截止)\s*(?:" + "|".join(variants) + r")日?\s*[）)]"
    )
    # 只精简独立 Markdown 标题，正文中的比较日期和代码仍原样保留。
    def clean(part: str) -> str:
        return "\n".join(
            heading_date.sub("", line)
            if re.fullmatch(r"\s*(?:#{1,6}\s+.+|\*\*[^*]+\*\*)\s*", line)
            else line for line in pattern.sub(r"\1\2", part).split("\n")
        )
    return "".join(part if index % 2 else clean(part) for index, part in enumerate(parts))
