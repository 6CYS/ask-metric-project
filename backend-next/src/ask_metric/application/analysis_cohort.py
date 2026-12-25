"""按回执重算机构集合。客户端只传计划和来源身份，不提交金额、名单或计算结果。"""

from bisect import bisect_left, bisect_right
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal, localcontext
from operator import ge, gt, le, lt
from typing import Annotated, Literal, NoReturn, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ask_metric.application.analysis_derive import Column, derive_ratio
from ask_metric.application.analysis_report_view import validated_report_atoms
from ask_metric.application.metric_semantics import digest
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.metric_value_semantics import is_ordinal_metric

Term = Annotated[str, Field(min_length=1, max_length=200)]
SetId = Annotated[str, Field(pattern=r"^c[1-9][0-9]?$")]
Ops: dict[str, tuple[str, Callable]] = {
    "gt": ("大于", gt), "gte": ("不低于", ge), "lt": ("小于", lt), "lte": ("不高于", le),
}


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Ratio(_Strict):
    numerator: Term
    denominator: Term


class Criterion(_Strict):
    metric: Term
    basis: Literal["zero", "median", "mean", "percentile", "rank", "low_fence", "high_fence"]
    operator: Literal["gt", "gte", "lt", "lte"]
    cutoff: int | None = Field(default=None, strict=True, ge=1, le=100)

    @model_validator(mode="after")
    def valid_cutoff(self) -> Self:
        if (self.basis in {"percentile", "rank"}) != (self.cutoff is not None):
            raise ValueError("仅分位点和名次需要 cutoff。")
        return self


class CohortPlan(_Strict):
    set_id: SetId
    run_refs: list[Term] = Field(min_length=1, max_length=12)
    parents: list[SetId] = Field(default_factory=list, max_length=8)
    day: date | None = None
    metrics: list[Term] = Field(default_factory=list, max_length=8)
    ratios: list[Ratio] = Field(default_factory=list, max_length=4)
    criteria: list[Criterion] = Field(default_factory=list, max_length=10)
    min_pass: int | None = Field(default=None, strict=True, ge=1, le=10)
    order_by: Term | None = None
    direction: Literal["asc", "desc"] = "desc"
    group_by: Term | None = None
    limit: int = Field(default=8, strict=True, ge=1, le=20)
    offset: int = Field(default=0, strict=True, ge=0, le=99)

    @model_validator(mode="after")
    def valid(self) -> Self:
        if self.min_pass and self.min_pass > len(self.criteria):
            raise ValueError("min_pass 不得超过条件个数。")
        for items in (self.run_refs, self.parents, self.metrics):
            if len(set(items)) != len(items):
                raise ValueError("重复的来源、集合或指标。")
        if not (self.metrics or self.ratios or self.criteria or self.order_by or self.group_by):
            raise ValueError("至少选择一个分析指标。")
        return self


class CohortRequest(_Strict):
    conversation_id: Term
    plans: list[CohortPlan] = Field(min_length=1, max_length=8)


class CohortReplay(_Strict):
    # 独立调查可并列引用，最大数与本轮工具调查预算一致。单次工具的依赖链仍限制为八步。
    plans: list[CohortPlan] = Field(min_length=1, max_length=16)
    fingerprints: dict[SetId, Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]]


def reject(message: str, code: str = "COHORT_INVALID") -> NoReturn:
    raise ApplicationError(code, message, status_code=422)


def _quantile(values: list[Decimal], percentile: int) -> Decimal:
    # 有序样本的线性插值。中位数、四分位数、任意百分位使用同一种定义。
    i, fraction = divmod((len(values) - 1) * percentile, 100)
    if not fraction:
        return values[i]
    return values[i] + (values[i + 1] - values[i]) * fraction / 100


@dataclass
class Result:
    plan: CohortPlan
    day: str
    population: set[str]
    matched: set[str]
    inputs: set[str]
    view: dict
    displays: dict[str, str]
    fingerprint: str
    row_ranks: dict[str, str]


def _rank_label(ordered: list[Decimal], value: Decimal) -> str:
    """以较近的一端表达名次，并列只按严格小于或大于的原值计数。"""
    smaller, larger = bisect_left(ordered, value), len(ordered) - bisect_right(ordered, value)
    if not smaller and not larger:
        return "同值" if len(ordered) > 1 else "唯一"
    tie = "并列" if smaller + larger + 1 < len(ordered) else ""
    return (f"{tie}第{smaller + 1}小" if smaller <= larger else f"{tie}第{larger + 1}大")


def _columns(plan: CohortPlan, sources: list[dict], inherited_day: str | None):
    catalog: dict[str, dict] = {}
    for source in sources:
        for m in source["metric_descriptors"]:
            if catalog.setdefault(m["code"], m)["binding_ref"] != m["binding_ref"]:
                reject("同一指标存在不同版本，请统一口径再分析。")

    def resolve(term: str) -> str:
        codes = {k for k, m in catalog.items() if term in (k, m["name"])}
        if len(codes) != 1:
            reject(f"无法唯一匹配“{term}”，请指定来源中的指标编码或完整名称。")
        code, = codes
        m = catalog[code]
        if (not m.get("unit") or m.get("value_policy") == "source_raw_v1"
                or is_ordinal_metric(m)
                or ((m.get("unit") in {"%", "％"} or m.get("quantity_kind") == "ratio")
                    and m.get("value_encoding") not in {"ratio", "percent"})):
            reject(f"{m['name']}为序位或数值口径未确认。移除该项并说明限制。", "COHORT_UNIT")
        return code

    terms = list(dict.fromkeys([
        *plan.metrics, *(item.metric for item in plan.criteria),
        *(x for x in [plan.order_by, plan.group_by] if x),
    ]))
    aliases = [f"ratio{i}" for i in range(1, len(plan.ratios) + 1)]
    if any(alias in (m["code"], m["name"]) for alias in aliases for m in catalog.values()):
        reject("派生指标编号与正式指标冲突。")
    bound = {t: resolve(t) for t in terms if t not in aliases}
    ratios = [(resolve(r.numerator), resolve(r.denominator)) for r in plan.ratios]
    if len(set(ratios)) < len(ratios):
        reject("重复的测算列，请复用已有比值。")
    # 自定条件按实际列和基准去重。同名不同指标各自有效，P50 与中位数不可重复计票。
    identities = {
        (bound.get(c.metric, c.metric), c.operator,
         ("percentile", 50) if c.basis == "median" else (c.basis, c.cutoff))
        for c in plan.criteria
    }
    if len(identities) < len(plan.criteria):
        reject("请删除重复的筛选条件。")
    needed = set(bound.values()) | {c for pair in ratios for c in pair}
    facts = [atom for source in sources for atom in source["evidence_items"]
             if atom.get("type") == "fact" and atom["metric_code"] in needed
             and atom.get("value") is not None]
    days = {f["date"] for f in facts}
    day = plan.day.isoformat() if plan.day else inherited_day
    if not day and len(days) == 1:
        day, = days
    if not day or day not in days or inherited_day and day != inherited_day:
        reject("请用 day 指定所选指标的同一实际统计日，或定向补查同日数据。", "COHORT_DATE")
    # 同一批观测即使分次筛选同名指标，报告中也要能分辨各自编码。
    labels = [m["name"] for m in catalog.values()]
    original = {}
    for code in needed:
        name = catalog[code]["name"]
        label = f"{name}（{code}）" if labels.count(name) > 1 else name
        original[code] = Column(label, catalog[code], {})
    refs = set()
    for fact in facts:
        if fact["date"] != day:
            continue
        if fact.get("value_policy") == "source_raw_v1":
            reject("原始值不得用于未经确认的集合计算。", "COHORT_UNIT")
        original[fact["metric_code"]].values[fact["org_code"]] = Decimal(fact["value"])
        refs.add(fact["ref"])
    columns = {t: original[code] for t, code in bound.items()}
    for alias, (a, b) in zip(aliases, ratios, strict=True):
        columns[alias] = derive_ratio(original[a], original[b])
    return day, columns, refs


def _condition(spec: Criterion, col: Column, eligible: set[str]) -> tuple[str, set[str]]:
    ordered = sorted(col.values[o] for o in eligible)
    op, compare = Ops[spec.operator]
    if spec.basis == "rank":
        # 并列同名次，后续名次跳位，按原值比较，禁止按展示精度打破并列。
        ranks = {v: len(ordered) - i for i, v in enumerate(ordered)}
        return (f"{col.label}降序名次{op}{spec.cutoff}",
                {o for o in eligible if compare(ranks[col.values[o]], spec.cutoff)})
    if spec.basis == "zero":
        name, threshold = "零", Decimal(0)
    elif spec.basis == "mean":
        name, threshold = "均值", sum(ordered, Decimal(0)) / len(ordered)
    elif spec.basis in {"low_fence", "high_fence"}:
        low, high = _quantile(ordered, 25), _quantile(ordered, 75)
        margin = (high - low) * Decimal("1.5")
        name, threshold = (("四分位下界", low - margin) if spec.basis == "low_fence"
                           else ("四分位上界", high + margin))
    else:
        name = "中位数" if spec.basis == "median" else f"第{spec.cutoff}百分位"
        threshold = _quantile(ordered, spec.cutoff or 50)
    label = name if spec.basis == "zero" else f"{name}（{col.display(threshold)}）"
    return f"{col.label}{op}{label}", {o for o in eligible if compare(col.values[o], threshold)}


def _evaluate(plan: CohortPlan, runs: dict[str, dict], previous: dict[str, Result]) -> Result:
    if (plan.set_id in previous or not set(plan.parents) <= previous.keys()
            or not set(plan.run_refs) <= runs.keys()):
        reject("集合编号重复、来源或前序集合不可用。", "COHORT_SCOPE")
    sources = [runs[ref] for ref in plan.run_refs]
    names = dict(zip(sources[0]["org_codes"], sources[0]["org_names"], strict=True))
    population = set(names)
    if not 2 <= len(population) <= 100:
        reject("请使用同一批已授权的多机构调查结果。", "COHORT_SCOPE")
    for source in sources:
        execution = source.get("query_execution") or {}
        if (source.get("execution_mode") != "inquiry" or source.get("status") != "succeeded"
                or source.get("withdrawn_refs") or execution.get("status") != "completed"
                or execution.get("truncated") or execution.get("failed_queries")
                or execution.get("unfinished_queries") or not source["plan"]["steps"]
                or any(s["method"] != "observe" for s in source["plan"]["steps"])
                or dict(zip(source["org_codes"], source["org_names"], strict=True)) != names):
            reject("只合并同一机构范围且已执行完的普通观测，不能混入榜单、筛选或失败来源。",
                   "COHORT_SCOPE")
    parents = [previous[key] for key in plan.parents]
    if (any(p.population != population for p in parents)
            or len({p.day for p in parents}) > 1):
        reject("交集须来自相同总体和同一统计日。", "COHORT_SCOPE")
    day, columns, refs = _columns(plan, sources, parents[0].day if parents else None)
    pool = population.intersection(*(p.matched for p in parents))
    eligible = pool.intersection(*(col.values.keys() for col in columns.values()))
    if not eligible:
        reject("前序集合为空或所选列无同日完整样本，不能据此判断筛选命中数。",
               "COHORT_NO_SAMPLE")
    tests = [_condition(c, columns[c.metric], eligible) for c in plan.criteria]
    minimum = plan.min_pass or len(tests)
    matched = {o for o in eligible if sum(o in hit for _, hit in tests) >= minimum}
    base = f"{day}，总体{len(population)}家"
    if parents:
        base += f"，前序集合交集{len(pool)}家"
    base += f"，同日可比{len(eligible)}家"
    if pool != eligible:
        base += f"，缺值或分母为零排除{len(pool - eligible)}家"
    if tests:
        rule = "同时满足" if minimum == len(tests) else f"至少满足{minimum}项"
        base += f"。自选条件（{rule}）：{'、'.join(t[0] for t in tests)}"
    base += f"。符合范围的机构共{len(matched)}家。"
    displays = {plan.set_id: base}
    statistics = []
    for i, col in enumerate(columns.values(), 1):
        ordered = sorted(col.values[o] for o in eligible)
        middle = _quantile(ordered, 50)
        median = col.display(middle)
        mean = col.display(sum(ordered, Decimal(0)) / len(ordered))
        ref = f"{plan.set_id}.s{i}"
        displays[ref] = f"{col.label}在{len(ordered)}家可比机构中，中位数{median}，均值{mean}"
        if tests and matched:
            # 以本次可比总体为基准，在完整命中组计数，不能从展示页手数或套用组内中位数。
            above = sum(col.values[o] > middle for o in matched)
            below = sum(col.values[o] < middle for o in matched)
            equal = len(matched) - above - below
            distribution = (("高于", above), ("等于", equal), ("低于", below))
            majority = next(
                (direction for direction, n in distribution if 2 * n > len(matched)), None,
            )
            displays[ref] += (
                f"。命中组{len(matched)}家中，高于该中位数{above}家，"
                f"等于{equal}家，低于{below}家"
                + (f"（过半数{majority}中位数）" if majority else "（各类均未过半）")
            )
        statistics.append({"ref": ref, "text": displays[ref]})

    groups: list[tuple[str, set[str]]] = []
    if plan.group_by:
        col = columns[plan.group_by]
        if matched:
            middle = _quantile(sorted(col.values[o] for o in matched), 50)
            lower = {o for o in matched if col.values[o] < middle}
            groups = [
                (f"命中组中{col.label}低于组内中位数{col.display(middle)}", lower),
                (f"命中组中{col.label}不低于组内中位数{col.display(middle)}", matched - lower),
            ]
    elif tests:
        groups = [("命中组", matched), ("其余可比组", eligible - matched)]
    comparisons = []
    for i, (label, members) in enumerate(groups, 1):
        ref = f"{plan.set_id}.g{i}"
        text = f"{label}{len(members)}家"
        if members:
            means = [
                col.label + "均值" + col.display(
                    sum((col.values[o] for o in sorted(members)), Decimal(0)) / len(members)
                )
                for col in columns.values()
            ]
            text += "，" + "、".join(means)
        displays[ref] = text
        comparisons.append({"ref": ref, "text": text})

    rows = []
    # 分页与排序不能改变比较分母。父集合筛选后，可比组也仅限本次参与计算的机构。
    rank_groups = [(f"本次可比{len(eligible)}家", eligible)]
    if matched and matched != eligible:
        rank_groups.append((f"命中{len(matched)}家", matched))
    ordered_values = [
        (label, [(col, sorted(col.values[o] for o in members)) for col in columns.values()])
        for label, members in rank_groups
    ]
    row_ranks = {}
    ordered_orgs = sorted(matched)
    if plan.order_by:
        col = columns[plan.order_by]
        ordered_orgs.sort(key=col.values.__getitem__, reverse=plan.direction == "desc")
    last_value = None
    position = 0
    for i, org in enumerate(ordered_orgs, 1):
        prefix = ""
        if plan.order_by:
            col = columns[plan.order_by]
            if last_value != col.values[org]:
                position, last_value = i, col.values[org]
            direction = "降序" if plan.direction == "desc" else "升序"
            prefix = f"（命中组内按{col.label}{direction}第{position}名）"
        if plan.offset < i <= plan.offset + plan.limit:
            ref = f"{plan.set_id}.r{i}"
            fields = "、".join(col.label + col.display(col.values[org]) for col in columns.values())
            displays[ref] = f"{names[org]}{prefix}：{fields}"
            rows.append({"ref": ref, "text": displays[ref]})
            row_ranks[ref] = "；".join(
                label + "：" + "、".join(col.label + _rank_label(values, col.values[org])
                                      for col, values in group)
                for label, group in ordered_values
            )
    for parent in parents:
        refs.update(parent.inputs)
    view = {
        "set_id": plan.set_id, "day": day, "summary": base,
        "population_count": len(population), "pool_count": len(pool),
        "comparable_count": len(eligible), "matched_count": len(matched),
        "excluded_missing_count": len(pool - eligible), "statistics": statistics,
        "groups": comparisons, "rows": rows,
        "has_more": plan.offset + plan.limit < len(matched),
    }
    fingerprint = digest({
        "plan": plan.model_dump(mode="json"), "members": ordered_orgs,
        "inputs": sorted(refs), "parents": [p.fingerprint for p in parents], "view": view,
    })
    return Result(plan, day, population, matched, refs, view, displays, fingerprint, row_ranks)


def evaluate_cohorts(plans: list[CohortPlan], sources: list[dict]) -> dict[str, Result]:
    validated_report_atoms(sources)
    by_run = {s["run_ref"]: s for s in sources}
    results: dict[str, Result] = {}
    with localcontext() as ctx:
        ctx.prec = 64
        for plan in plans:
            results[plan.set_id] = _evaluate(plan, by_run, results)
    return results


def analyze_cohort(service, actor, request: CohortRequest):
    refs = list(dict.fromkeys(ref for plan in request.plans for ref in plan.run_refs))
    if len(refs) > 12:
        reject("一次集合分析最多引用十二批观测。")
    sources = [service.authorized_evidence(actor, ref) for ref in refs]
    if any(s["conversation_id"] != request.conversation_id for s in sources):
        reject("集合来源不属于当前会话。", "COHORT_SCOPE")
    results = evaluate_cohorts(request.plans, sources)
    result = results[request.plans[-1].set_id]
    # 名次是给分析模型的补充上下文，不改变已签发的行展开文本和历史计划指纹。
    rows = [{**row, "rank_context": result.row_ranks[row["ref"]]} for row in result.view["rows"]]
    return {"kind": "analysis_cohort", "status": "succeeded", **result.view,
            "rows": rows, "fingerprint": result.fingerprint}


def attach_cohorts(sources: list[dict], replay: CohortReplay, cited: set[str],
                   summary_only: bool) -> tuple[list[dict], list[Result]]:
    """在报告投影前重新鉴权后的快照上复算，只签发本稿实际选用的展示项。"""
    results = evaluate_cohorts(replay.plans, sources)
    if replay.fingerprints != {k: r.fingerprint for k, r in results.items()}:
        reject("集合对应的计划或结果已变化，请重新分析。", "COHORT_CHANGED")
    additions: dict[str, list[dict]] = {}
    selected: set[str] = set()
    for result in results.values():
        subset = cited.intersection(result.displays)
        if not subset:
            continue
        selected.add(result.plan.set_id)
        for ref in sorted(subset):
            if summary_only and ref.startswith(result.plan.set_id + ".r"):
                reject("仅汇总回答不能引用机构明细。")
            additions.setdefault(result.plan.run_refs[0], []).append({
                "ref": ref, "type": "observation", "judgment_kind": "cohort",
                "display": result.displays[ref], "input_refs": sorted(result.inputs),
            })
    if not selected:
        reject("请引用当前集合回执的完整编号。")
    # 即使只展示子集的一行，父级缺数和筛选口径仍然限制这行的含义。
    for key in reversed(results):
        if key in selected:
            selected.update(results[key].plan.parents)
    return [
        {**s, "evidence_items": [*s["evidence_items"], *additions.get(s["run_ref"], [])]}
        for s in sources
    ], [v for k, v in results.items() if k in selected]
