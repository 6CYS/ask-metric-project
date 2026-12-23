"""无模型的目录字段解析：指标与原句识别共用目录结构规则，不确定时交用户确认；
机构按“精确 → 唯一包含 → 错字纠正 → 候选澄清”阶梯解析，本级修饰只允许精确映射。"""

import re
from collections.abc import Sequence
from datetime import date
from typing import NotRequired, TypedDict, cast

from rapidfuzz.distance import Levenshtein

from ask_metric.application.catalog_search import rank_organizations
from ask_metric.application.metric_candidates import (
    metric_candidate_index,
    resolved_metric_codes,
)
from ask_metric.application.org_aliases import org_core_form
from ask_metric.application.text_correction import (
    CorrectionTerm,
    phonetic,
    pinyin_syllable_similarity,
    pinyin_syllable_similarity_sliding,
    rank_corrections,
)
from ask_metric.domain.metric_matching import _normalize_with_index, normalize_semantic_text
from ask_metric.domain.semantics import MetricCatalogItem, OrganizationCatalogItem
from ask_metric.domain.time_expression import (
    LATEST_PERIOD,
    PERIOD_MONTH,
    SemanticValidationError,
    normalize_calendar_text,
    parse_discrete_dates,
    parse_time_expression,
    recent_month_count,
)

# 机构纠错全目录竞争的最低领先幅度；机构短名只有 2-4 字，
# 不设指标那套最短长度限制，用“编辑距离==1 或拼音全同 + 唯一领先”控制。
_ORG_CORRECTION_MIN_MARGIN = .15


_FIELD_JOINERS = re.compile(r"(?:和|及|与|以及|还有|跟|的)*")


def _covers_raw(raw: str, mentions: list[dict]) -> bool:
    """字段原值除连接词外须全部落在识别片段内。"""
    text, positions = _normalize_with_index(raw)
    rest = "".join(
        character for character, position in zip(text, positions, strict=True)
        if not any(mention["start"] <= position < mention["end"] for mention in mentions)
    )
    return _FIELD_JOINERS.fullmatch(rest) is not None


def _exact_matches(
    items: Sequence[MetricCatalogItem] | Sequence[OrganizationCatalogItem],
    normalized: str,
    *,
    include_code: bool,
) -> list:
    if not normalized:
        return []
    return [item for item in items if any(
        normalize_semantic_text(term) == normalized
        for term in ((item.code, item.name, *item.aliases) if include_code
                     else (item.name, *item.aliases))
    )]


def _normalized_terms(item: OrganizationCatalogItem) -> list[str]:
    terms = (normalize_semantic_text(term) for term in (item.name, *item.aliases))
    return [term for term in dict.fromkeys(terms) if term]


def _organization_ladder(
    normalized: str, items: Sequence[OrganizationCatalogItem],
) -> tuple[str, list]:
    """唯一包含 → 错字纠正 → 候选澄清；返回 (outcome, 机构列表)。

    contains：用户词只被唯一一家的名称或别名包含；多家包含即 ambiguous。
    corrected：编辑距离==1 或拼音全同，全目录竞争后唯一胜出（领先第二名
    margin≥0.15）；多家近距离竞争时把它们作为 ambiguous 候选交用户确认。
    字符距离是主信号，逐音节拼音相似度只作辅助分（多音字见 text_correction）。
    """
    contains = [item for item in items
                if any(normalized in term for term in _normalized_terms(item))]
    if len(contains) == 1:
        return "contains", contains
    if contains:
        return "ambiguous", contains
    by_code = {item.code: item for item in items}
    ranked = rank_corrections(
        normalized,
        (CorrectionTerm(item.code, term, phonetic(term))
         for item in items for term in _normalized_terms(item)),
        pinyin_score=pinyin_syllable_similarity,
    )
    if not ranked:
        return "none", []
    winner = ranked[0]
    runner_up = ranked[1] if len(ranked) > 1 else None
    margin = winner.score - (runner_up.score if runner_up else 0.0)
    sounds = phonetic(normalized)

    def plausible(candidate) -> bool:
        return candidate.distance == 1 or sounds == candidate.term.phonetic

    if not plausible(winner):
        return "none", []
    if margin + 1e-9 >= _ORG_CORRECTION_MIN_MARGIN:
        return "corrected", [by_code[winner.term.identity]]
    # 领先幅度不足：把同样在“距离==1 或拼音全同”范围内且贴近的候选全部交出。
    band = [candidate for candidate in ranked
            if plausible(candidate)
            and winner.score - candidate.score < _ORG_CORRECTION_MIN_MARGIN - 1e-9]
    if band:
        return "ambiguous", [by_code[candidate.term.identity] for candidate in band]
    return "none", []


_ORG_SUGGESTION_LIMIT = 5


def _fuzzy_org_suggestions(
    normalized: str, items: Sequence[OrganizationCatalogItem], *,
    limit: int = _ORG_SUGGESTION_LIMIT,
) -> list[dict]:
    """阶梯与目录检索均零命中时的建议候选：纠错打分排序，不参与自动解析。

    打分在“剥离组织形式后缀的核心名”上进行，取字符相似度与逐音节拼音相似度的
    较大者——长错名对全长目录名时相同后缀会稀释/放大差异（如“沐阳农村商业银行
    股份有限公司”对“江苏沭阳农村商业银行”），核心名比较保留区分度。
    无共同字且无同音音节的条目不算相似项（避免对完全无关输入仍硬塞候选）。
    """
    if not normalized:
        return []
    core_query = org_core_form(normalized) or normalized
    query_sounds = phonetic(core_query)
    query_chars = set(core_query)
    query_sound_set = set(query_sounds)
    scored: list[tuple[float, OrganizationCatalogItem]] = []
    for item in items:
        best = 0.0
        for term in _normalized_terms(item):
            core_term = org_core_form(term) or term
            term_sounds = phonetic(core_term)
            if not (query_chars & set(core_term)) and not (query_sound_set & set(term_sounds)):
                continue
            best = max(best,
                       Levenshtein.normalized_similarity(core_query, core_term),
                       pinyin_syllable_similarity_sliding(query_sounds, term_sounds))
        if best > 0:
            scored.append((best, item))
    scored.sort(key=lambda pair: (-pair[0], pair[1].code))
    return [
        {"value": item.name, "code": item.code, "score": round(score, 4),
         "metadata": {"match_kind": "fuzzy_suggestion"}}
        for score, item in scored[:limit]
    ]


class OrganizationMember(TypedDict):
    """一个输入位置的目录结果。解析成功本身不代表用户已确认或有业务数据。"""

    rawValueIndex: int
    rawValue: str
    status: str
    match_kind: NotRequired[str]
    from_suggestion: NotRequired[bool]
    code: NotRequired[str]
    name: NotRequired[str]
    source_excerpt: NotRequired[str]


def resolve_organization_members(
    raw_values: list[str],
    items: Sequence[OrganizationCatalogItem],
    *,
    suggested: list[dict] | None = None,
    unavailable_references: frozenset[str] = frozenset(),
) -> tuple[list[OrganizationMember], list[dict]]:
    """在完整目录逐项识别。保留重复输入的位置，候选待权限过滤后再计数和截断。"""
    entries: list[tuple[str, str | None]] = [(raw, None) for raw in raw_values]
    if not raw_values:
        entries = [
            (hint.get("name") or hint["code"], hint.get("code")) for hint in suggested or []
        ]
    members: list[OrganizationMember] = []
    candidates: dict[tuple[int, str], dict] = {}
    for index, (raw, suggested_code) in enumerate(entries):
        member = OrganizationMember(rawValueIndex=index, rawValue=raw, status="not_found")
        members.append(member)
        if raw in unavailable_references or (
            not raw_values and suggested
            and suggested[index].get("excerpt") in unavailable_references
        ):
            continue
        normalized = normalize_semantic_text(raw)
        if suggested_code:
            # 编码建议仅按编码核实，绝不采用建议中声称的目录名称。
            code = normalize_semantic_text(suggested_code)
            matched = [item for item in items if normalize_semantic_text(item.code) == code]
        else:
            matched = _exact_matches(items, normalized, include_code=True)
            if not matched and normalized.endswith("本级"):
                matched = _exact_matches(items, normalized[:-2], include_code=False)
        kind = "exact" if len(matched) == 1 else "ambiguous"
        if not matched and normalized and not suggested_code:
            kind, matched = _organization_ladder(normalized, items)
        if matched and kind != "ambiguous":
            member["status"] = "resolved"
            member["code"] = matched[0].code
            member["name"] = matched[0].name
            if not raw_values:
                member["from_suggestion"] = True
            member["match_kind"] = kind if raw_values or kind == "corrected" else "model_inferred"
            continue
        if matched:
            member["status"] = "ambiguous"
            hits: list[dict] = [{"value": item.name, "code": item.code} for item in matched]
        else:
            ranked = rank_organizations(raw, items, limit=20)
            hits = [{"value": h.name, "code": h.code, "score": h.score} for h in ranked.items]
            if not hits and not suggested_code:
                hits = _fuzzy_org_suggestions(normalized, items)
            if hits and not suggested_code:
                member["status"] = "needs_confirmation"
        for hit in hits:
            candidates[index, hit["code"]] = {
                **hit, "metadata": {**hit.get("metadata", {}), "rawValueIndex": index},
            }

    # 有原值时建议只能标记该未决项的候选，不能修改已命中身份或新增成员。
    if raw_values and suggested:
        pending = [m for m in members if m["status"] != "resolved"
                   and m["rawValue"] not in unavailable_references]
        for hint in suggested:
            excerpt = normalize_semantic_text(str(hint.get("excerpt") or ""))
            slots = [
                m for m in pending if (not excerpt and len(raw_values) == 1)
                or normalize_semantic_text(m["rawValue"]) == excerpt
            ]
            if len(slots) != 1:
                continue
            identity = str(hint.get("code") or hint.get("name") or "").strip()
            matches = _exact_matches(items, normalize_semantic_text(identity), include_code=True)
            if len(matches) != 1:
                continue
            slot = slots[0]
            index, item = slot["rawValueIndex"], matches[0]
            hit = candidates.setdefault((index, item.code), {
                "code": item.code, "value": item.name, "metadata": {"rawValueIndex": index},
            })
            hit["preferred"] = True
            if slot["status"] == "not_found":
                slot["status"] = "needs_confirmation"
    return members, list(candidates.values())


def organization_result(members: list[OrganizationMember], candidates: list[dict]) -> dict:
    """原有集合、纠错和问题项均从同一份逐项结果生成，只有集合按编码去重。"""
    selected = {m["code"]: m["name"] for m in members if m["status"] == "resolved"}
    value = {"codes": list(selected), "names": list(selected.values())}
    metadata: dict = {"members": members}
    corrections = [
        {"raw": m.get("source_excerpt", m["rawValue"]),
         "corrected_name": m["name"], "corrected_code": m["code"]}
        for m in members if m.get("match_kind") == "corrected"
    ]
    if corrections:
        metadata["corrections"] = corrections
    issues = [
        {"rawValue": m["rawValue"], "rawValueIndex": m["rawValueIndex"], "reason": m["status"]}
        for m in members if m["status"] != "resolved"
    ]
    if not issues:
        sources = {
            "model_inferred" if m.get("from_suggestion") else m["match_kind"] for m in members
        }
        metadata["resolution_source"] = next(
            (s for s in ("model_inferred", "corrected", "contains") if s in sources), "exact"
        )
        return {"status": "resolved", "value": value, "metadata": metadata}
    metadata.update(
        issues=issues,
        candidate_count=len(candidates),
        pendingRawValues=[m.get("code", m["rawValue"]) for m in members],
    )
    if selected:
        metadata["partialMembers"] = value
    reasons = {issue["reason"] for issue in issues}
    status = next(s for s in ("ambiguous", "not_found", "needs_confirmation") if s in reasons)
    return {"status": status, "candidates": candidates[:1000], "metadata": metadata}


def resolve_catalog_field(
    entity: str,
    raw_values: list[str],
    items: Sequence[MetricCatalogItem] | Sequence[OrganizationCatalogItem],
    *,
    suggested: list[dict] | None = None,
) -> dict:
    if entity == "organization":
        return organization_result(*resolve_organization_members(
            raw_values, cast(Sequence[OrganizationCatalogItem], items), suggested=suggested,
        ))

    metrics = cast(Sequence[MetricCatalogItem], items)
    selected = {}
    candidates = {}
    issues = []
    pending_values: list[str | set[str]] = list(raw_values)
    for raw_index, raw in enumerate(raw_values):
        normalized = normalize_semantic_text(raw)
        exact = _exact_matches(metrics, normalized, include_code=True)
        if len(exact) == 1:
            selected[exact[0].code] = exact[0]
            pending_values[raw_index] = exact[0].code
            continue
        if exact:
            hits = [{"value": item.name, "code": item.code} for item in exact]
            reason = "ambiguous"
        else:
            # 与原句识别同一规则：完整名称或基础指标加口径可确定；其余只给候选。
            index = metric_candidate_index(metrics)
            mentions = index.mentions(raw)
            if mentions and _covers_raw(raw, mentions) and all(
                mention["resolution"]["status"] == "resolved" for mention in mentions
            ):
                codes = resolved_metric_codes(mentions)
                for code in codes:
                    selected[code] = index.items[code]
                pending_values[raw_index] = codes
                continue
            # 原值还有未识别的文字时，已识别的指标也只能作为候选，不能丢掉多余文字直接采用。
            hits = [
                candidate for mention in mentions
                for candidate in (
                    mention["resolution"].get("candidates", [])
                    if mention["resolution"]["status"] != "resolved" else [
                        {"value": name, "code": code} for code, name in zip(
                            mention["resolution"]["value"]["codes"],
                            mention["resolution"]["value"]["names"], strict=True,
                        )
                    ]
                )
                if candidate.get("code")
            ]
            reason = "needs_confirmation" if hits else "not_found"
        issues.append({"rawValue": raw, "rawValueIndex": raw_index, "reason": reason})
        for hit in hits:
            candidates[(raw_index, hit["code"])] = {
                **hit, "metadata": {**hit.get("metadata", {}), "rawValueIndex": raw_index},
            }
    if issues:
        reasons = {issue["reason"] for issue in issues}
        status = next(reason for reason in ("ambiguous", "not_found", "needs_confirmation")
                      if reason in reasons)
        return {"status": status, "candidates": list(candidates.values())[:50],
                "metadata": {"issues": issues, "candidate_count": len(candidates),
                             "pendingRawValues": pending_values,
                             **({"partialMembers": {
                                 "codes": list(selected),
                                 "names": [item.name for item in selected.values()],
                             }}
                                if selected else {})}}
    result: dict = {"status": "resolved", "value": {
        "codes": list(selected), "names": [item.name for item in selected.values()],
    }}
    # 目录基础名与价值口径随解析结果返回：宿主据此核验“仅换口径”的明确表达，
    # 不与日期混用，也不从名称字符串拼造指标。
    result["metadata"] = {"metrics": [
        {"code": item.code, "name": item.name, "base_name": item.base_name,
         "value_basis": item.value_basis}
        for item in selected.values()
    ]}
    return result


def _strict_calendar_date(value) -> date | None:
    """严格 YYYY-MM-DD：与 basic_query 契约同一口径，回写相等才接受。"""
    if not isinstance(value, str) or len(value) != 10:
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def validate_calendar_value(value: dict, business_date: date) -> dict | None:
    """复核上游模型提交的换算日期，通过返回规范化 dict（ISO 字符串），否则 None。

    start/end 严格 YYYY-MM-DD、start<=end、跨度不超过 3660 天、end 不晚于业务日期
    （超出不截断，判失败）；dates 若存在则每项同格式、去重升序至少两个、
    首尾等于 start/end。
    """
    if not isinstance(value, dict):
        return None
    start = _strict_calendar_date(value.get("start"))
    end = _strict_calendar_date(value.get("end"))
    if start is None or end is None or start > end:
        return None
    if (end - start).days > 3660 or end > business_date:
        return None
    normalized = {"start": start.isoformat(), "end": end.isoformat()}
    raw_dates = value.get("dates")
    if raw_dates is not None:
        if not isinstance(raw_dates, list):
            return None
        points = [_strict_calendar_date(item) for item in raw_dates]
        if any(point is None for point in points):
            return None
        unique = sorted(dict.fromkeys(points))
        if len(unique) < 2 or unique[0] != start or unique[-1] != end:
            return None
        normalized["dates"] = [point.isoformat() for point in unique]
    return normalized


_RECENT_PERIOD = re.compile(r"最近|近期|近来|最新|这段时间|这阵子|这阵儿")


def resolve_date_field(
    raw: str,
    today: date,
    *,
    reference_year: int | None = None,
    model_value: dict | None = None,
    source_question: str | None = None,
) -> dict:
    """复用现有日期规则；无界近期返回实际数据策略，不猜日历日期。

    顺序：先处理“近 N 年”歧义（默认滚动 N 年截至今天，附“最近 N 个完整年度”
    备选口径，不再阻塞澄清），再走确定性解析（离散多点 → 单点/区间）；确定性
    规则不支持该表达且 model_value 通过 validate_calendar_value 复核时，采纳
    模型换算结果。解析命中确定性规则时忽略 model_value。
    """
    try:
        # 探查到有数日后，模型可能改交具体日期。原问的月序约束独立于候选日期。
        metadata = {"resolution_source": "deterministic", "businessDate": today.isoformat()}
        invalid = _invalid_month_ordinal(source_question, today) if source_question else None
        if invalid:
            metadata["invalid_month_ordinal"] = invalid

        # 无界近期是数据覆盖策略，不能采纳模型猜测的日历日期。
        if _RECENT_PERIOD.fullmatch(raw.strip()):
            return {"status": "resolved", "value": {"preset": "latest"}, "metadata": metadata}
        recent_years = re.fullmatch(r"(?:近|最近|过去)\s*(\d+|[一二两三四五六七八九十]+)\s*个?年", raw.strip())
        if recent_years:
            amount = recent_years.group(1)
            # 默认滚动 N 年与备选完整年度共用 time_expression 既有口径；
            # N 非法（非 1..100 或 start 年份溢出）时抛错落入 invalid。
            rolling = parse_time_expression(f"向前滚动{amount}年，截至今天", today=today)
            complete = parse_time_expression(f"最近{amount}个完整年度", today=today)
            return {"status": "resolved", "value": {
                "start": rolling.start.isoformat(), "end": rolling.end.isoformat(),
            }, "alternative": {
                "label": f"最近{amount}个完整年度",
                "start": complete.start.isoformat(), "end": complete.end.isoformat(),
            }, "metadata": metadata}
        discrete = parse_discrete_dates(raw, today=today, reference_year=reference_year)
        if discrete:
            return {"status": "resolved", "value": {
                "start": discrete[0].isoformat(),
                "end": discrete[-1].isoformat(),
                "dates": [item.isoformat() for item in discrete],
            }, "metadata": metadata}
        anchor_day = today
        window = _cutoff_month_window(raw, field=True)
        if not window and source_question and (months := recent_month_count(raw)) is not None:
            source_window = _cutoff_month_window(source_question)
            if source_window and recent_month_count(source_window[1]) == months:
                window = source_window
        if window:
            cutoff, raw = window
            point = parse_time_expression(cutoff, today=today, reference_year=reference_year)
            if point.end is None or point.end != point.start:
                raise SemanticValidationError(["time"], "A recent-month cutoff must be a calendar day")
            anchor_day = point.end
        result = parse_time_expression(raw, today=anchor_day, reference_year=reference_year)
        if result.preset == "latest":
            return {"status": "resolved", "value": {"preset": "latest"}, "metadata": metadata}
        if result.start is None or result.end is None or result.start > result.end:
            return {"status": "invalid", "metadata": {
                "reason": "incomplete_range" if incomplete_calendar_range(raw) else "unsupported_expression",
                "businessDate": today.isoformat(),
            }}
        return {"status": "resolved", "value": {
            "start": result.start.isoformat(), "end": result.end.isoformat(),
        }, "metadata": metadata}
    except SemanticValidationError as error:
        # 表达不支持时给模型换算一次兜底机会；日历值非法（含 N 越界）不兜底。
        # 只给出一端的区间（“到2026年9月末”）先按确定性形状判为不完整：即使模型
        # 提交了单点换算，也不能据此截掉未说出的起点，仍交用户补充完整范围。
        incomplete = incomplete_calendar_range(raw)
        if error.reason == "unsupported_expression" and model_value is not None and not incomplete:
            normalized = validate_calendar_value(model_value, today)
            if normalized is not None:
                return {"status": "resolved", "value": normalized, "metadata": {
                    **metadata, "resolution_source": "model",
                }}
        return {"status": "invalid", "metadata": {
            "reason": "incomplete_range" if incomplete else error.reason,
            "businessDate": today.isoformat(),
            **({"invalid_month_ordinal": invalid}
               if invalid and invalid == normalize_calendar_text(raw) else {}),
        }}
    except (ValueError, OverflowError):
        return {"status": "invalid", "metadata": {
            "reason": "invalid_calendar", "businessDate": today.isoformat(),
        }}


def _organization_spans(
    text: str, items: Sequence[OrganizationCatalogItem],
) -> dict[tuple[int, int], set[str]]:
    """完整目录优先匹配最长名称，同一片段的多种身份全部保留。"""
    hits: dict[tuple[int, int], set[str]] = {}
    for item in items:
        # 目录别名已在加载时合并派生短称，扫描名称与别名即覆盖常用写法。
        terms = {normalize_semantic_text(term) for term in (item.name, *item.aliases)}
        for term in terms:
            if not term:
                continue
            start = text.find(term)
            while start >= 0:
                hits.setdefault((start, start + len(term)), set()).add(item.code)
                start = text.find(term, start + 1)
    chosen: dict[tuple[int, int], set[str]] = {}
    for span in sorted(hits, key=lambda pair: (pair[0] - pair[1], pair[0])):
        if not any(span[0] < end and start < span[1] for start, end in chosen):
            chosen[span] = hits[span]
    return chosen


class OrganizationSource:
    """同一请求只扫描一次原问。模型摘录不能截断全目录中已命中的较长机构名。"""

    def __init__(
        self, question: str, items: Sequence[OrganizationCatalogItem],
        unavailable: frozenset[str] = frozenset(),
    ) -> None:
        self.question = question
        self.unavailable = unavailable
        self.text, self.positions = _normalize_with_index(question)
        self.matches = _organization_spans(self.text, items) if self.text else {}
        self.codes: set[str] = set()
        self.excerpts: dict[str, set[str]] = {}
        self.boundaries: list[tuple[int, int]] = []
        for (start, end), codes in self.matches.items():
            left, right = self.positions[start], self.positions[end - 1] + 1
            self.boundaries.append((left, right))
            raw = question[left:right]
            if raw in unavailable:
                continue
            self.codes.update(codes)
            if len(codes) == 1:
                self.excerpts.setdefault(next(iter(codes)), set()).add(raw)

    def contains(self, raw: str) -> bool:
        return raw not in self.unavailable and self.is_whole_excerpt(raw)

    def only_in_pending(self, excerpts: set[str]) -> set[str]:
        """仅出现在待确认原称里的目录命中，不是另一个独立提及。"""
        if not excerpts or not self.matches:
            return set()
        spans = {
            (self.positions[start], self.positions[end - 1] + 1): codes
            for (start, end), codes in self.matches.items()
        }
        covered = set()
        for excerpt in excerpts:
            offset = self.question.find(excerpt)
            while offset >= 0:
                inside = [span for span in spans
                          if offset <= span[0] and span[1] <= offset + len(excerpt)]
                # 不能用包含多处命中的整段原问掩盖漏交的机构。
                if len(inside) == 1:
                    covered.add(inside[0])
                offset = self.question.find(excerpt, offset + 1)
        independent = {
            code for span, codes in spans.items() if span not in covered for code in codes
        }
        return self.codes - independent

    def is_whole_excerpt(self, raw: str) -> bool:
        if not raw:
            return False
        start = self.question.find(raw)
        while start >= 0:
            end = start + len(raw)
            if not any(
                left < start < right or left < end < right for left, right in self.boundaries
            ):
                return True
            start = self.question.find(raw, start + 1)
        return False

    def typo_excerpts(
        self, items: Sequence[OrganizationCatalogItem], missing: set[str],
    ) -> dict[str, set[str]]:
        """只回查已提交但尚无原文依据的编码，已有精确命中不参与纠错。"""
        found: dict[str, set[str]] = {}
        for (start, end), code in _typo_org_matches(self.text, items, list(self.matches)):
            if code in missing:
                raw = self.question[self.positions[start]:self.positions[end - 1] + 1]
                if self.contains(raw):
                    found.setdefault(code, set()).add(raw)
        return found


def source_organization_codes(
    question: str,
    items: Sequence[OrganizationCatalogItem],
    *,
    allow_typo: bool = False,
) -> list[str]:
    """独立扫描目录实体依据；最长片段优先，不能由模型提交集合反推完整目标。

    allow_typo=True 时追加错字片段依据（片段与目录词条一字之差或拼音全同，
    且全目录竞争唯一胜出——与解析阶梯同一把尺子）。仅允许对“作为机构槽位提交、
    且确为本轮连续原文”的字段片段（rawExcerpt / suggestion.excerpt）开启：
    这些路径的权限与目录有效性另有独立强制校验，且结论经明示或候选确认对用户
    可见。完整原问只做精确覆盖——准入对账与身份隐藏类扫描（inspect_goal 片段）
    必须保持严格精确，防止“大聪明”这类非机构文字虚增机构义务，或把被撤权
    机构的精确名称当成在权机构的错字而静默替身。
    """
    text = normalize_semantic_text(question)
    chosen = _organization_spans(text, items)
    codes = {code for members in chosen.values() for code in members}
    if allow_typo:
        codes.update(_typo_org_spans(text, items, list(chosen)))
    return sorted(codes)


# 错字依据只扫描短名/别名级片段：全长名称的错写由澄清候选承接，不做依据。
_TYPO_TERM_MIN_LENGTH = 2
_TYPO_TERM_MAX_LENGTH = 10


def _typo_org_spans(text: str, items: Sequence[OrganizationCatalogItem],
                    chosen: list[tuple[int, int]]) -> set[str]:
    """在未被精确命中覆盖的原文窗口中找错字依据；同阶梯判定：距离==1 或拼音全同 + 唯一领先。"""
    return {code for _, code in _typo_org_matches(text, items, chosen)}


def _typo_org_matches(text: str, items: Sequence[OrganizationCatalogItem],
                      chosen: list[tuple[int, int]]) -> list[tuple[tuple[int, int], str]]:
    """返回唯一胜出的错字片段及其目录身份（span, code），供来源核对复用同一判定。"""
    terms_by_length: dict[int, list[CorrectionTerm]] = {}
    for item in items:
        for term in _normalized_terms(item):
            if _TYPO_TERM_MIN_LENGTH <= len(term) <= _TYPO_TERM_MAX_LENGTH:
                terms_by_length.setdefault(len(term), []).append(
                    CorrectionTerm(item.code, term, phonetic(term)))
    matches: list[tuple[tuple[int, int], str]] = []
    windows = sorted((length for length in terms_by_length), reverse=True)
    for length in windows:
        terms = terms_by_length[length]
        if len(text) < length:
            continue
        for start in range(len(text) - length + 1):
            span = (start, start + length)
            if any(span[0] < other[1] and other[0] < span[1] for other in chosen):
                continue
            if any(span[0] < other[1] and other[0] < span[1] for other, _ in matches):
                continue
            window = text[start:start + length]
            ranked = rank_corrections(window, terms, pinyin_score=pinyin_syllable_similarity)
            if not ranked:
                continue
            winner = ranked[0]
            runner_up = ranked[1] if len(ranked) > 1 else None
            margin = winner.score - (runner_up.score if runner_up else 0.0)
            if winner.distance != 1 and phonetic(window) != winner.term.phonetic:
                continue
            if margin + 1e-9 < _ORG_CORRECTION_MIN_MARGIN:
                continue
            matches.append((span, winner.term.identity))
    return matches


_SOURCE_MONTH = r"[0-9一二两三四五六七八九十]{1,3}月份?(?:末|底)?"
_RELATIVE_MONTH_OR_QUARTER = re.compile(r"(?:本|上个?)(?:月|季度?)")
_SOURCE_YEAR = r"(?:\d{4}年|今年|本年|去年|上年|前年)"
_SOURCE_POINT = rf"(?:(?:{_SOURCE_YEAR})?(?:(?:第)?[一二三四1-4]季度|[上下]半年)|\d{{4}}-\d{{1,2}}-\d{{1,2}}|(?:{_SOURCE_YEAR})?{_SOURCE_MONTH}(?:\d{{1,2}}(?:日|号))?|{_SOURCE_YEAR}(?:末|底|初)?)"
_SOURCE_CALENDAR = re.compile(
    r"上个?月(?:末|底)|"
    rf"(?:向前)?滚动\s*(?:\d+|[一二两三四五六七八九十]+)\s*年\s*(?:[,，]?\s*截至(?:今天|今日))?|"
    rf"{_SOURCE_POINT}\s*(?:至|到|~|～)\s*{_SOURCE_POINT}|{_SOURCE_POINT}|"
    r"(?:近|最近|过去)\s*(?:\d+|[一二两三四五六七八九十]+)\s*个?(?:完整)?[年月天]|今天|今日|昨天"
)


def _invalid_month_ordinal(question: str, today: date) -> str | None:
    """只标记原文唯一且确定越界的从属月份。另有日期或最新策略时不替用户选择。"""
    text = normalize_calendar_text(question)
    match = PERIOD_MONTH.search(text)
    if not match:
        return None
    periods = (
        PERIOD_MONTH, LATEST_PERIOD, _RECENT_PERIOD, _SOURCE_CALENDAR, _RELATIVE_MONTH_OR_QUARTER,
    )
    for other in (text[:match.start()], text[match.end():]):
        if any(pattern.search(other) for pattern in periods):
            return None
    try:
        parse_time_expression(match.group(), today=today)
    except SemanticValidationError as error:
        if error.reason == "invalid_calendar":
            return match.group()
    return None


def _cutoff_month_window(text: str, *, field: bool = False) -> tuple[str, str] | None:
    """仅绑定成对的截止日和相对月份；独立分句或其他日期继续分别解析。"""
    if "截" not in text:
        return None
    text = normalize_calendar_text(text).strip()
    tokens = list(_SOURCE_CALENDAR.finditer(text))
    if len(tokens) != 2:
        return None
    first, last = tokens
    period_first = recent_month_count(first.group()) is not None
    cutoff, period = (last, first) if period_first else (first, last)
    if recent_month_count(period.group()) is None or not re.fullmatch(
        r"(?:\d{4}-\d{1,2}-\d{1,2}|(?:\d{4}年)?\d{1,2}月\d{1,2}[日号])", cutoff.group(),
    ):
        return None
    marker = re.search(r"(?:截至|截止到?)\s*$", text[:cutoff.start()])
    if not marker:
        return None
    if field and (text[:min(marker.start(), period.start())].strip() or text[last.end():].strip()):
        return None
    if period_first:
        if text[period.end():marker.start()].strip() not in {"", ",", "，"}:
            return None
    else:
        gap = text[cutoff.end():period.start()].strip()
        # 句首“截至某日，”可限定其后同一分句的月份，机构名可位于两者之间。
        fronted = not field and marker.start() == 0 and re.fullmatch(r"[，,][^，,。；;！？!?\n]*", gap)
        if gap not in {"", "的", ",", "，"} and not fronted:
            return None
    return cutoff.group(), period.group()


# 区间连接符：两端须由同一段整区间命中、或两侧各自命中且无未解释日历残留共同解释。
_SOURCE_RANGE_JOINER = re.compile(r"\s*(?:至|到|~|～)\s*")
# 日历语素：连接符一侧的未命中片段含这些字时，视为同一日历表达的未解释残段
# （如“最后一天”“国庆后第一个交易日”）；纯连接语（“截至”“为止”）不算。
_SOURCE_CALENDAR_TOKEN = re.compile(r"[\d零〇一二两三四五六七八九十]|[年月日号末底初天今昨前季]")
# 紧邻连接符的移动动词与字段标签（“日期移到/时间调整到/改到/顺延到”）是表述文字，
# 不是日历残段；剥离后残段为空则不记 gap（“最后一天”等真实日历残段不受影响）。
_SOURCE_MOVE_WORDS = re.compile(
    r"(?:顺延|提前|推迟|延期|调整|移动|改期|日期|时间|移|改|调|换|挪|动)+$")

# 只给出一端的区间（“到2026年9月末”“2021年末到”）：只做确定性形状核验，
# 供 resolve_date_field 在采纳模型换算前复核完整性；不解释日期含义、不改日期。
_INCOMPLETE_RANGE_LEAD = re.compile(r"^\s*(?:从)?(?:到|至|~|～)\s*")
_INCOMPLETE_RANGE_TRAIL = re.compile(r"(?:到|至|~|～)\s*$")


def incomplete_calendar_range(raw: str) -> bool:
    """判断表达式是否是缺口形状的区间（只有起点或只有终点）。

    只回答“是否缺一端”，不推断缺失值；调用方据此拒绝把单点换算当成完整范围，
    仍由用户补充缺失端。连接符带普通文字（“截至”“截止到”“日期改到”）不算缺口。
    """
    text = normalize_calendar_text(raw).strip()
    return bool(text and (
        _INCOMPLETE_RANGE_LEAD.match(text) or _INCOMPLETE_RANGE_TRAIL.search(text)
    ))


def source_calendar_constraints(question: str, today: date, *, reference_year: int | None = None,
                                adopted: dict | None = None) -> dict:
    """扫描日历词法并复用同一解析器；不推测整句意图，不把局部匹配当完整范围。

    adopted 为字段解析已采纳的日历（model_value 复核通过后的规范值）：采纳结果
    优先复用，不再对同一表达做词法重扫。无采纳结果时走词法扫描；区间连接符
    只有一端能解释（漏另一端）时整段转入 unresolved，防止按单侧范围执行。
    """
    if adopted is not None:
        return {"ranges": [adopted], "unresolved": []}
    text = normalize_calendar_text(question)
    window = _cutoff_month_window(text)
    if window:
        expression = f"截至{window[0]}的{window[1]}"
        parsed = resolve_date_field(expression, today, reference_year=reference_year)
        if parsed["status"] == "resolved":
            return {"ranges": [parsed["value"]], "unresolved": []}
        return {"ranges": [], "unresolved": [expression]}
    matches = [(match.start(), match.end(), match.group())
               for match in _SOURCE_CALENDAR.finditer(text)]
    dropped: set[int] = set()
    partial: list[str] = []
    for joiner in _SOURCE_RANGE_JOINER.finditer(text):
        # 连接符已被某段整区间命中覆盖时无需再核对（如“1月末至2月末”整体命中）。
        if any(start < joiner.end() and joiner.start() < end for start, end, _ in matches):
            continue
        left = _calendar_side(matches, text, joiner.start(), forward=False)
        right = _calendar_side(matches, text, joiner.end(), forward=True)
        # 两侧都是日历表达（命中、日历残段或开口端）且至少一侧留有未解释残段
        # → 只命中一端，整段未决，不得按单侧执行；一侧是普通文字则不动。
        left_expr = left[0] or left[1] or not left[3]
        right_expr = right[0] or right[1] or not right[3]
        if left_expr and right_expr and (left[1] or right[1]):
            dropped.update(left[0] + right[0])
            start = matches[left[0][0]][0] if left[0] else left[2]
            end = matches[right[0][-1]][1] if right[0] else right[2]
            partial.append(text[start:end])
    ranges: list[dict] = []
    unresolved: list[str] = [*partial]
    for index, (_, _, expression) in enumerate(matches):
        if index in dropped:
            continue
        parsed = resolve_date_field(expression, today, reference_year=reference_year)
        if parsed["status"] == "resolved":
            ranges.append(parsed["value"])
        else:
            unresolved.append(expression)
    return {"ranges": ranges, "unresolved": unresolved}


def _calendar_side(matches: list[tuple[int, int, str]], text: str, boundary: int, *,
                   forward: bool) -> tuple[list[int], bool, int, bool]:
    """从连接符边界向一侧扩张：相邻命中收入链条，残段含日历语素记 gap。

    返回 (命中下标链, 是否有未解释日历残段, 该侧表达边界, 是否止于普通文字)。
    止于普通文字（如“截至”的“截”、“到期”的“期”）表示该侧不是日历表达；
    空残段（开口区间端，如“到明年”的左端）仍按日历表达一侧对待。
    """
    chain: list[int] = []
    gap = False
    other = False
    edge = boundary
    while True:
        hit = next((index for index, (start, end, _) in enumerate(matches)
                    if (start == edge if forward else end == edge)), None)
        if hit is not None:
            chain.append(hit)
            edge = matches[hit][1] if forward else matches[hit][0]
            continue
        if forward:
            limit = min((start for start, _, _ in matches if start > edge), default=len(text))
            segment = text[edge:limit]
        else:
            limit = max((end for _, end, _ in matches if end < edge), default=0)
            segment = text[limit:edge]
        residue = segment.strip(" 从由自\t")
        if not residue:
            break
        # 移动动词/字段标签剥离后为空（“日期移到”“改到”）：越过该段继续扩张，
        # 使“从5月末改到……”左侧的命中仍收入链条，但整段不记 gap。
        residue = _SOURCE_MOVE_WORDS.sub("", residue).strip(" 从由自\t")
        if not residue:
            edge = limit
            continue
        if _SOURCE_CALENDAR_TOKEN.search(residue):
            gap = True
            edge = limit
            continue
        other = True
        break
    return chain, gap, edge, other
