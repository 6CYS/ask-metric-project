"""通用指标发现：正式目录描述、版本绑定及服务端签发的探索引用。"""

import base64
import hashlib
import hmac
import json
import logging
from collections import defaultdict
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from ask_metric.application.business_overview import bind_metrics
from ask_metric.application.catalog_search import search_metrics
from ask_metric.application.metric_candidates import metric_candidate_index
from ask_metric.application.metric_relationships import project_topic_relationships
from ask_metric.core.errors import ApplicationError
from ask_metric.core.runtime_resources import runtime_config_dir
from ask_metric.domain.metric_matching import normalize_metric_name
from ask_metric.domain.metric_relationships import MetricRelation
from ask_metric.domain.metric_value_semantics import (
    AMOUNT_DIFFERENCE_PERIODS,
    COMPARISON_PERIODS,
    GROWTH_RATE_PERIODS,
    is_raw_amount_base,
    raw_amount_difference_base,
)
from ask_metric.domain.semantics import MetricCatalogItem

CONFIG_DIR = runtime_config_dir()
METHOD_VERSION = "general-analysis-v1"
DISCOVERY_RELATION_LIMIT = 8
DISCOVERY_RELATED_METRIC_LIMIT = 24


class MetricExtension(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["draft", "approved", "retired"] = "draft"
    source: str = ""
    value_encoding: Literal["ratio", "percent"] | None = None
    frequency: Literal["daily", "monthly", "quarterly", "yearly"] | None = None
    quantity_kind: Literal["stock", "flow", "cumulative_flow", "ratio", "ranking"] | None = None
    business_direction: Literal["higher", "lower", "neutral"] | None = None

    @model_validator(mode="after")
    def require_approved_source(self):
        if self.status == "approved" and not self.source.strip():
            raise ValueError("审核后的语义配置必须注明依据")
        return self


class SemanticExtensions(BaseModel):
    model_config = ConfigDict(extra="forbid")
    schema_version: Literal[1] = 1
    version: str = "general-analysis-v1"
    metrics: dict[str, MetricExtension] = Field(default_factory=dict)
    relations: list[MetricRelation] = Field(default_factory=list)

    @model_validator(mode="after")
    def unique_relations(self):
        if len({item.id for item in self.relations}) != len(self.relations):
            raise ValueError("关系ID不能重复")
        return self


def digest(value) -> str:
    return hashlib.sha256(
        json.dumps(
            value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str
        ).encode()
    ).hexdigest()


def load_business_topics() -> dict:
    path = CONFIG_DIR / "business-topics.json"
    return json.loads(path.read_text(encoding="utf-8"))["topics"] if path.exists() else {}


class MetricSemantics:
    def __init__(
        self, catalog, *, secret: str, actor_id: str, topics: dict | None = None,
        semantics_path: Path | None = None,
        extensions_document: dict | None = None,
        optional_extensions: bool = False,
        fact_percent_rule: tuple[str, str] | None = None,
    ):
        if not secret:
            raise ApplicationError(
                "ANALYSIS_CONFIGURATION_ERROR", "指标绑定配置缺失。", status_code=503
            )
        self.items = {item.code: item for item in catalog}
        self.fact_percent_rule = fact_percent_rule
        if fact_percent_rule:
            for code, item in self.items.items():
                if item.value_policy == "source_raw_v1" and item.catalog_percent_unit:
                    self.items[code] = item.model_copy(update={
                        "unit": item.catalog_percent_unit, "value_policy": "catalog_units_v1",
                    })
        self.change_counts: dict[tuple[str | None, str | None, str | None], int] = defaultdict(int)
        for item in self.items.values():
            if item.value_basis in AMOUNT_DIFFERENCE_PERIODS:
                self.change_counts[item.source_metric_code, item.base_name, item.value_basis] += 1
        self.source_bases: dict[tuple[str, str], list[str]] = defaultdict(list)
        for item in self.items.values():
            if item.value_basis == "当日数" and item.source_metric_code and item.base_name:
                self.source_bases[item.source_metric_code, item.base_name].append(item.code)
        self.secret = secret.encode()
        self.actor_id = actor_id
        path = semantics_path or CONFIG_DIR / "analysis-semantics.json"
        self.extensions_unavailable = False
        try:
            if extensions_document is None and optional_extensions and not path.is_file():
                raise FileNotFoundError
            extensions = (
                SemanticExtensions.model_validate(extensions_document)
                if extensions_document is not None else SemanticExtensions.model_validate_json(
                    path.read_text(encoding="utf-8") if path.exists() else "{}"
                )
            )
        except (OSError, ValidationError) as exc:
            if not optional_extensions:
                raise ApplicationError(
                    "ANALYSIS_CONFIGURATION_ERROR",
                    "分析语义配置无效，请检查版本与审核依据。",
                    status_code=503,
                ) from exc
            logging.getLogger(__name__).warning(
                "analysis_semantics_unavailable error_type=%s", type(exc).__name__,
            )
            extensions = SemanticExtensions()
            self.extensions_unavailable = True
        self.extensions = extensions.model_dump(mode="json")
        # 旧关系未声明类型时沿用分类含义，不因补默认字段使历史指标引用失效。
        self.extensions["relations"] = [
            relation.model_dump(
                mode="json",
                exclude={"kind"} if "kind" not in relation.model_fields_set else set(),
            )
            for relation in extensions.relations
        ]
        self.topic_attributes = {}
        self.topic_groups = {}
        # 复用既有专业增强中的显式编码与数值编码；不按名称或后缀推导未知口径。
        if topics is None:
            topics = load_business_topics()
        self.topic_relations: list[dict] = []
        if topics:
            for topic_id, topic in topics.items():
                bound, gaps = bind_metrics(topic, list(self.items.values()))
                projected, _ = project_topic_relationships(topic_id, topic, bound, gaps)
                self.topic_relations.extend(projected)
                self.topic_groups[topic_id] = {
                    "name": topic["name"],
                    "default_sections": topic["default_sections"],
                    "codes": [],
                }
                for definition in topic["metrics"]:
                    matched = bound.get(definition["id"])
                    code = matched.code if matched else None
                    item = self.items.get(code)
                    if (
                        item
                        and (item.value_policy == "source_raw_v1"
                             or item.unit in definition.get("units", []))
                        and not definition.get("disabled_reason")
                    ):
                        self.topic_attributes[code] = {
                            "value_encoding": definition.get("value_encoding"),
                            "source": "既有领域指标映射；专业口径仍需业务审核",
                            "analysis_hint": {
                                "topic": topic_id,
                                "topic_name": topic["name"],
                                "metric_id": definition["id"],
                                "section": definition["section"],
                                "default_sections": topic["default_sections"],
                            },
                        }
                        self.topic_groups[topic_id]["codes"].append(code)
                        # 只接受既有映射声明、且正式目录同时存在的比较指标，不制造编码。
                        comparisons = definition.get("comparison_codes", {})
                        for period, fields in topic.get("comparison_suffixes", {}).items():
                            for role, rule in fields.items():
                                candidate = (
                                    comparisons.get(period, {}).get(role) or code + rule["suffix"]
                                )
                                comparison = self.items.get(candidate)
                                if (
                                    comparison
                                    and (comparison.value_policy == "source_raw_v1"
                                         or comparison.unit
                                         == ("%" if role == "rate" else item.unit))
                                    and (
                                        comparison.value_basis == rule["value_basis"]
                                        or not comparison.value_basis
                                        and comparison.name
                                        == item.name.removesuffix(definition["value_basis"])
                                        + rule["value_basis"]
                                    )
                                ):
                                    self.topic_groups[topic_id]["codes"].append(candidate)
                                    self.topic_attributes.setdefault(
                                        candidate,
                                        {
                                            "source": "既有领域比较映射；专业口径仍需业务审核",
                                            # 正式增幅沿用主题的小数比值契约，差额保留基础指标编码。
                                            "value_encoding": (
                                                "ratio"
                                                if role == "rate"
                                                else definition.get("value_encoding")
                                            ),
                                            "analysis_hint": {
                                                "topic": topic_id,
                                                "topic_name": topic["name"],
                                                "metric_id": definition["id"],
                                                "section": "growth",
                                                "comparison": period,
                                                "comparison_role": role,
                                                "default_sections": topic["default_sections"],
                                            },
                                        },
                                    )
                self.topic_groups[topic_id]["codes"] = list(
                    dict.fromkeys(self.topic_groups[topic_id]["codes"])
                )

    def descriptor(self, code: str) -> dict:
        item = self.items[code]
        extension = self.extensions.get("metrics", {}).get(code, {})
        approved = extension if extension.get("status") == "approved" else {}
        attributes = self.topic_attributes.get(code, {})
        raw = item.value_policy == "source_raw_v1"
        encoding = approved.get("value_encoding") or attributes.get("value_encoding")
        encoding_table = None
        if self.fact_percent_rule and item.unit in {"%", "％"} and not raw:
            table, source_encoding = self.fact_percent_rule
            if source_encoding != encoding:
                # 将依赖结果表的编码绑定到来源，跨表追问时不能用新表口径重解旧数。
                encoding_table, encoding = table, source_encoding
        value = {
            # 目录口径沿用原描述字段，维持相同口径下历史引用的版本。
            **item.model_dump(exclude=set() if raw else {"value_policy"}),
            "value_encoding": None if raw else encoding,
            **({"value_encoding_table": encoding_table} if encoding_table else {}),
            **({"source_value_encoding": encoding} if raw else {}),
            "frequency": approved.get("frequency"),
            "quantity_kind": approved.get("quantity_kind"),
            "business_direction": approved.get("business_direction"),
            "semantic_source": approved.get("source") or attributes.get("source") or "正式指标目录",
            "semantic_status": "approved" if approved else "catalog_only",
            "analysis_hint": attributes.get("analysis_hint"),
            "methods": ["observe", "compare", "trend", "ranking"],
            "limitations": [],
        }
        if not item.description and not item.explanation:
            value["limitations"].append(
                "目录未提供完整业务定义，不能据名称推断公式、层级或业务原因。"
            )
        if item.unit in {"%", "％"} and encoding not in {"ratio", "percent"}:
            value["limitations"].append(
                "百分比数值编码未审核，保留原始值，不自动乘100或计算百分点。"
            )
        if not approved.get("frequency"):
            value["limitations"].append(
                "统计频率未审核，历史取值比较不等于单月发生额或完整月度增速。"
            )
        if raw and item.value_basis in AMOUNT_DIFFERENCE_PERIODS:
            bases = self.source_bases.get((item.source_metric_code or "", item.base_name or ""), [])
            value["source_amount_base_code"] = (
                bases[0]
                if len(bases) == 1
                and self.change_counts[item.source_metric_code, item.base_name, item.value_basis]
                == 1
                and not encoding
                and value.get("quantity_kind") not in {"ratio", "ranking"}
                and is_raw_amount_base(self.descriptor(bases[0]))
                else None
            )
        value["metadata_version"] = self._metadata_version(value)
        return value

    def _metadata_version(self, value: dict) -> str:
        return digest(
            {
                "metric": value,
                "method": METHOD_VERSION,
                "relations": [
                    relation
                    for relation in self.extensions["relations"]
                    if relation["status"] == "approved"
                    and (value["code"] == relation["parent"]
                         or value["code"] in relation["children"])
                ],
            }
        )[:24]

    def refresh_snapshot_descriptor(self, previous: dict) -> dict:
        """仅为已授权原始快照刷新展示编码；执行引用仍严格校验当前版本。"""
        try:
            return self.resolve(previous["binding_ref"])
        except ApplicationError as exc:
            if exc.code != "ANALYSIS_METADATA_CHANGED":
                raise
            details = exc.details if isinstance(exc.details, dict) else {}
            if (details.get("metric_code") != previous.get("code")
                    or details.get("metadata_version") != previous.get("metadata_version")):
                raise ApplicationError(
                    "ANALYSIS_BINDING_INVALID", "历史指标描述与签发引用不一致，请重新查询。",
                    status_code=422,
                ) from exc
        current = self.descriptor(previous["code"])
        historical = {key: value for key, value in previous.items()
                      if key not in {"binding_ref", "metadata_version", "discovery_keyword",
                                     "base_metric_code", "comparison_period"}}
        presentation = {"value_encoding", "source_value_encoding", "limitations"}
        definition = {key: value for key, value in current.items()
                      if key != "metadata_version" and key not in presentation}
        # 旧版本必须能由旧描述及当前关系重现；不把关系、公式或来源变更当作展示修正。
        if (self._metadata_version(historical) != previous["metadata_version"]
                or {key: value for key, value in historical.items()
                    if key not in presentation} != definition
                or previous.get("value_encoding") == current.get("value_encoding")
                and previous.get("source_value_encoding") == current.get("source_value_encoding")):
            raise ApplicationError(
                "ANALYSIS_METADATA_CHANGED",
                f"{current['name']}的指标口径已更新，请按原机构和日期重新查询该指标。",
                status_code=409, details={"metric_codes": [current["code"]]},
            )
        return {**current, "binding_ref": self.binding(current, "历史快照"),
                "discovery_keyword": previous.get("discovery_keyword", "")}

    def _signature(self, body: str) -> str:
        return hmac.new(
            self.secret, f"analysis-binding-v1:{self.actor_id}:{body}".encode(), hashlib.sha256
        ).hexdigest()

    def resolve_terms(self, terms: list[str]) -> list[dict]:
        """仅在当前授权目录中按编码或完整名称、别名消歧。未唯一命中的候选不给执行引用。"""
        index = None
        matches: list[dict] = []
        for term in terms:
            if term in self.items:
                matches.append({"term": term, "code": term})
                continue
            if index is None:
                index = metric_candidate_index(list(self.items.values()))
            codes = sorted(index.full_terms.get(normalize_metric_name(term), ()))
            if len(codes) == 1:
                matches.append({"term": term, "code": codes[0]})
            else:
                matches.append({"term": term, "candidates": [
                    {"code": code, "name": self.items[code].name, "unit": self.items[code].unit,
                     "value_basis": self.items[code].value_basis} for code in codes[:5]
                ], "total": len(codes)})
        return matches

    def comparison_links(self, descriptors: list[dict]) -> tuple[list[dict], dict]:
        """目录提示、实际查询与历史复核通过同一双向唯一性检查认定正式比较期。"""
        requested = {item["code"] for item in descriptors}
        parent_by_change = {}
        for item in descriptors:
            if item.get("value_basis") in COMPARISON_PERIODS | GROWTH_RATE_PERIODS:
                bases = self.source_bases.get((item["source_metric_code"], item["base_name"]), [])
                if len(bases) == 1:
                    parent_by_change[item["code"]] = bases[0]
        codes = list(dict.fromkeys([
            *(item["code"] for item in descriptors), *parent_by_change.values(),
        ]))
        comparisons = self.bind_comparisons(codes)
        parents = {
            row["code"]: {
                "base_metric_code": row["base_metric_code"],
                "comparison_period": row["comparison_period"],
            }
            for row in comparisons if row["base_metric_code"] == parent_by_change.get(row["code"])
        }
        if any(item.get("value_basis") in GROWTH_RATE_PERIODS for item in descriptors):
            for rate in self.bind_growth_rates(list(set(parent_by_change.values()))):
                period = GROWTH_RATE_PERIODS[rate["value_basis"]]
                encoding = (
                    rate.get("source_value_encoding")
                    if rate.get("value_policy") == "source_raw_v1"
                    else rate.get("value_encoding")
                )
                if (
                    rate["base_metric_code"] == parent_by_change.get(rate["code"])
                    and period in COMPARISON_PERIODS.values()
                    and encoding in {"ratio", "percent"}
                ):
                    parents[rate["code"]] = {
                        "base_metric_code": rate["base_metric_code"], "comparison_period": period,
                    }
        return [row for row in comparisons if row["base_metric_code"] in requested], parents

    def bind_comparisons(
        self, codes: list[str], *, allow_raw_observations: bool = False,
    ) -> list[dict]:
        """匹配唯一正式差额。下钻可展示原值，金额计算仍要求已核实的单位关系。"""
        def family(item: MetricCatalogItem):
            if not (item.source_metric_code or "").strip() or not (item.base_name or "").strip():
                return None
            if item.value_policy == "source_raw_v1":
                return item.source_metric_code, item.base_name, item.value_policy, None
            if item.unit and item.unit.strip():
                return item.source_metric_code, item.base_name, item.value_policy, item.unit
            return None

        base_keys = {}
        for code in codes:
            item = self.items.get(code)
            if item is None or item.value_basis != "当日数":
                continue
            identity = family(item)
            if identity:
                base_keys[code] = identity
        if not base_keys:
            return []

        identities = set(base_keys.values())
        comparison_codes = defaultdict(list)
        for item in self.items.values():
            if item.value_basis in COMPARISON_PERIODS and (identity := family(item)) in identities:
                comparison_codes[identity, item.value_basis].append(item.code)

        hints = []
        for base_code, identity in base_keys.items():
            for basis, period in COMPARISON_PERIODS.items():
                candidates = comparison_codes.get((identity, basis), [])
                if len(candidates) != 1:
                    continue
                code = candidates[0]
                descriptor = self.descriptor(code)
                if allow_raw_observations:
                    hint = descriptor.get("analysis_hint") or {}
                    if (hint.get("comparison_role", "difference") != "difference"
                            or hint.get("comparison", period) != period):
                        continue
                elif (descriptor.get("value_policy") == "source_raw_v1"
                      and raw_amount_difference_base(descriptor, ()) != base_code):
                    continue
                hints.append({
                    **descriptor, "binding_ref": self.binding(descriptor, code),
                    "base_metric_code": base_code, "comparison_period": period,
                })
        return hints

    def bind_growth_rates(self, codes: list[str]) -> list[dict]:
        """原问候选只关联同源且唯一的正式增幅，不能混入归因使用的差额。"""
        bases = {}
        for code in codes:
            item = self.items.get(code)
            if not item or item.value_basis != "当日数":
                continue
            if not (item.source_metric_code or "").strip() or not (item.base_name or "").strip():
                continue
            key = (item.source_metric_code, item.base_name)
            if self.source_bases.get(key) == [code]:
                bases[key] = code
        if not bases:
            return []
        groups = defaultdict(list)
        for item in self.items.values():
            if item.value_basis not in GROWTH_RATE_PERIODS:
                continue
            base = bases.get((item.source_metric_code, item.base_name))
            if base:
                groups[base, item.value_basis].append(item)

        rates = []
        for (base, basis), items in groups.items():
            if len(items) != 1 or items[0].unit not in {None, "", "%", "％"}:
                continue
            descriptor = self.descriptor(items[0].code)
            hint = descriptor.get("analysis_hint") or {}
            period = GROWTH_RATE_PERIODS[basis]
            if (hint.get("comparison_role", "rate") != "rate"
                    or hint.get("comparison", period) != period):
                continue
            rates.append({
                **descriptor, "binding_ref": self.binding(descriptor, descriptor["code"]),
                "base_metric_code": base,
            })
        return rates

    def binding(self, descriptor: dict, keyword: str) -> str:
        # 短引用降低模型抄写长JSON签名时的差错；128位MAC仍绑定用户、指标和版本。
        code = base64.urlsafe_b64encode(descriptor["code"].encode()).decode().rstrip("=")
        body = f"m1.{code}.{descriptor['metadata_version']}"
        return f"{body}.{self._signature(body)[:32]}"

    def resolve(self, reference: str) -> dict:
        try:
            body, signature = reference.rsplit(".", 1)
            if body.startswith("m1."):
                if not hmac.compare_digest(signature, self._signature(body)[:32]):
                    raise ValueError("signature")
                _, code, version = body.split(".")
                payload = {
                    "c": base64.urlsafe_b64decode(code + "=" * (-len(code) % 4)).decode(),
                    "v": version,
                }
            else:
                # 本次升级前已持久化的回执引用仍可按相同权限与版本复核。
                if not hmac.compare_digest(signature, self._signature(body)):
                    raise ValueError("signature")
                payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        except (ValueError, KeyError, TypeError, UnicodeDecodeError) as exc:
            raise ApplicationError(
                "ANALYSIS_BINDING_INVALID",
                "指标引用无效、已停用或不属于当前用户，请重新检索正式目录。",
                status_code=422,
            ) from exc
        code = payload.get("c")
        if not isinstance(code, str) or code not in self.items:
            raise ApplicationError(
                "ANALYSIS_BINDING_INVALID",
                "指标引用无效、已停用或不属于当前用户，请重新检索正式目录。",
                status_code=422,
                details={"metric_code": code} if isinstance(code, str) else None,
            )
        descriptor = self.descriptor(code)
        if (descriptor["metadata_version"] != payload.get("v")
                and "source_amount_base_code" in descriptor):
            # 旧签名未包含差额的量纲依据。其余元数据仍须完全相同，执行使用当前目录重新确认的依据。
            old = {k: v for k, v in descriptor.items() if k not in {
                "metadata_version", "source_amount_base_code",
            }}
            if self._metadata_version(old) == payload.get("v"):
                descriptor["metadata_version"] = payload["v"]
        if descriptor["metadata_version"] != payload.get("v"):
            raise ApplicationError(
                "ANALYSIS_METADATA_CHANGED",
                "指标定义或规则已更新，请重新读取目录后规划。",
                status_code=409,
                details={"metric_code": payload["c"], "metadata_version": payload.get("v")},
            )
        return {**descriptor, "binding_ref": reference, "discovery_keyword": payload.get("q", "")}

    def search(self, keyword: str, *, page=1, page_size=12,
               embedding_scores: dict[str, float] | None = None) -> dict:
        result = search_metrics(keyword, list(self.items.values()),
                                embedding_scores=embedding_scores, limit=len(self.items))
        # 主题只提供分析入口，不覆盖检索相关性或把未命中的主题成员混入分页。
        matched_codes = {hit.code for hit in result.items}
        groups = {
            key: group
            for key, group in self.topic_groups.items()
            if matched_codes.intersection(group["codes"])
        }
        ordered = [hit.code for hit in result.items]
        selected = ordered[(page - 1) * page_size : page * page_size]
        matches = {hit.code: hit.match_type for hit in result.items}
        items = []
        for code in selected:
            descriptor = self.descriptor(code)
            items.append(
                {
                    **descriptor,
                    "match_type": matches[code],
                    "binding_ref": self.binding(descriptor, keyword),
                }
            )
        suggestions = [hit for hit in result.semantic_suggestions if hit.code not in ordered]
        return {
            "keyword": keyword,
            "total": len(ordered),
            "page": page,
            "page_size": page_size,
            "has_more": page * page_size < len(ordered),
            "topic_hints": [
                {
                    "topic": key,
                    "name": group["name"],
                    "default_sections": group["default_sections"],
                    "notice": "这是指标分组和分析方向，不证明分项可加总，也不证明当前有数据。",
                }
                for key, group in groups.items()
            ],
            "items": items,
            **self._related_discovery(selected, keyword),
            # 相似度只帮助发现；完整名称查证后才签发可执行引用。
            "semantic_suggestions": [
                {**self.descriptor(hit.code), "match_type": hit.match_type, "score": hit.score}
                for hit in suggestions[:page_size]
            ],
            "notice": (
                "检索命中不证明语义适合或指定条件有数据。"
                "按完整名称、定义和限定词选择；绑定引用仅证明正式目录来源。"
            ),
        }

    @staticmethod
    def _relation_identity(relation: dict) -> tuple[str, str, tuple[str, ...]]:
        kind = relation.get("kind", "classification")
        children = relation["children"]
        # 分类/组成无成员顺序含义；比例依赖必须保留分子、分母顺序。
        return kind, relation["parent"], tuple(children if kind == "ratio" else sorted(children))

    def discovery_relations(self) -> list[dict]:
        managed = self.extensions["relations"]
        reviewed = {
            self._relation_identity(relation)
            for relation in managed
            if relation["status"] in {"approved", "retired"}
        }
        imported = [
            relation for relation in managed
            if relation["status"] == "draft" and relation.get("kind") == "classification"
            and relation.get("source") == "经营指标业务下钻关系"
        ]
        # 同一定义以维护状态为准；业务导入的下钻映射仅供查找正式指标。
        return [
            *(relation for relation in managed if relation["status"] == "approved"),
            *(
                {
                    **relation,
                    "usage": "navigation_only",
                    "notice": "仅供发现相关正式指标；尚未审核，不授权结构计算或完整增减贡献。",
                }
                for relation in [*self.topic_relations, *imported]
                if self._relation_identity(relation) not in reviewed
            ),
        ]

    def _related_discovery(self, selected: list[str], keyword: str) -> dict:
        """只展开当前候选的一跳关系；预置映射用于导航，计算仍要求已审核关系。"""
        selected_codes = set(selected)
        anchors = selected_codes.union(self.items[code].source_metric_code for code in selected)
        related_codes: list[str] = []
        relations: list[dict] = []
        has_more = False
        seen: set[tuple[str, str, tuple[str, ...]]] = set()
        candidates = sorted(self.discovery_relations(), key=lambda r: r["parent"] not in anchors)
        for relation in candidates:
            members = [relation["parent"], *relation["children"]]
            identity = self._relation_identity(relation)
            if (
                identity in seen
                or not anchors.intersection(members)
                or any(code not in self.items for code in members)
            ):
                continue
            seen.add(identity)
            added = [
                code for code in members if code not in selected_codes and code not in related_codes
            ]
            if (
                len(relations) >= DISCOVERY_RELATION_LIMIT
                or len(related_codes) + len(added) > DISCOVERY_RELATED_METRIC_LIMIT
            ):
                has_more = True
                continue
            kind = relation.get("kind", "classification")
            view = {**relation, "kind": kind}
            if kind == "ratio":
                view.update(numerator=relation["children"][0], denominator=relation["children"][1])
            relations.append(view)
            related_codes.extend(added)
        metrics = []
        for code in related_codes:
            descriptor = self.descriptor(code)
            metrics.append({**descriptor, "binding_ref": self.binding(descriptor, keyword)})
        return {"related_metrics": metrics, "relations": relations, "has_more_relations": has_more}

    def comparison_candidates(self, descriptors: list[dict]) -> list[dict]:
        """提供已绑定指标的正式比较入口，不猜编码，不证明指定机构当前有数。"""
        selected = {item["code"] for item in descriptors}
        families: dict[tuple[str, str], set[str]] = defaultdict(set)
        for item in descriptors:
            hint = item.get("analysis_hint") or {}
            if hint.get("topic") and hint.get("metric_id") and not hint.get("comparison"):
                families[hint["topic"], hint["metric_id"]].add(item["code"])
        result = []
        # 主题比较和普通目录沿用同一组期间，避免缺少较年初入口时改查其他基期。
        for period in ("mom", "yoy", "ytd"):
            for code, attributes in self.topic_attributes.items():
                hint = attributes.get("analysis_hint", {})
                parents = families.get((hint.get("topic"), hint.get("metric_id")))
                if (
                    code not in selected and parents and len(parents) == 1
                    and hint.get("comparison") == period
                    and hint.get("comparison_role") == "difference"
                ):
                    descriptor = self.descriptor(code)
                    result.append(
                        {**descriptor, "binding_ref": self.binding(descriptor, "比较补查"),
                         "base_metric_code": next(iter(parents)), "comparison_period": period}
                    )
        # 未纳入领域主题的原值金额同样可从正式目录找到差额；发现候选不等于查到该期数值。
        catalog_bases = [item["code"] for item in descriptors
                         if not item.get("analysis_hint") and is_raw_amount_base(item)]
        if catalog_bases and len(result) < DISCOVERY_RELATED_METRIC_LIMIT:
            result.extend(item for item in self.bind_comparisons(catalog_bases)
                          if item["code"] not in selected)
        return result[:DISCOVERY_RELATED_METRIC_LIMIT]

    def _direct_children(self, codes: set[str]) -> dict[str, set[str]]:
        # 同一父项可分多条导入。仅取目录中可导航的一层，比例的分子分母不是分项。
        branches: dict[str, set[str]] = defaultdict(set)
        if codes:
            for relation in self.discovery_relations():
                parent = relation["parent"]
                if parent in codes and relation.get("kind", "classification") in {
                    "classification", "composition",
                }:
                    branches[parent].update(relation["children"])
        return branches

    def child_value_candidates(
        self, anchors: list[dict], excluded: set[str], limit: int,
        *, issued: dict[str, set[str]] | None = None,
    ) -> list[dict]:
        """当日原值的直属核查入口。仅作导航，不能证明分项有数、可加总或有因果关系。"""
        if limit <= 0:
            return []
        bases = {m["code"] for m in anchors if m.get("value_basis") == "当日数"}
        seen = excluded | bases
        result: list[dict] = []
        for parent, branch in self._direct_children(bases).items():
            # 首次补查不截断同组候选。回读逐对复核，已签发的子项不重新竞争父项或名额。
            eligible = {code for code in branch
                        if code in self.items and self.items[code].value_basis == "当日数"}
            if issued is not None:
                eligible &= issued.get(parent, set())
            elif eligible != branch:
                continue
            pending = sorted(eligible - seen)
            if len(pending) + len(result) > limit:
                continue
            for code in pending:
                metric = self.descriptor(code)
                result.append({
                    **metric, "binding_ref": self.binding(metric, code),
                    "navigation_parent_code": parent,
                })
                seen.add(code)
        return result

    def child_comparison_candidates(
        self, changes: list[dict], excluded: set[str], limit: int,
        *, issued: dict[str, set[str]] | None = None,
    ) -> list[dict]:
        """已取差额的直属分项仅供继续查数，不据此声明加减关系或贡献。"""
        parents = {}
        for item in changes:
            bases = self.source_bases.get((item["source_metric_code"], item["base_name"]), [])
            if len(bases) == 1 and (period := COMPARISON_PERIODS.get(item["value_basis"])):
                parents[bases[0], period] = item["code"]
        if not parents or limit <= 0:
            return []

        branches = self._direct_children({base for base, _ in parents})
        if issued is not None:
            # 只反查已签发的期间和子项。新增的同级项不能让原入口超出签发容量。
            requested = {
                base for members in issued.values() for code in members
                if (child := self.items.get(code)) and child.value_basis in COMPARISON_PERIODS
                and child.source_metric_code and child.base_name
                for base in self.source_bases.get((child.source_metric_code, child.base_name), [])
            }
            branches = {base: children & requested for base, children in branches.items()}
        groups = {base: sorted(group) for base, group in branches.items()
                  if group and len(group) <= limit + len(excluded)}
        if not groups:
            return []
        codes = {code for base, group in groups.items() for code in (base, *group)}
        # 一次反查整批，父项与分项都必须能唯一往返对应基础指标和正式差额。
        bound = {
            (row["base_metric_code"], row["comparison_period"]): row
            for row in self.bind_comparisons(sorted(codes))
            if self.source_bases.get((row["source_metric_code"], row["base_name"]))
            == [row["base_metric_code"]]
        }
        result: list[dict] = []
        seen = excluded.copy()
        for (base, period), code in parents.items():
            if base not in groups or bound.get((base, period), {}).get("code") != code:
                continue
            hints = [bound[child, period] for child in groups[base] if (child, period) in bound]
            if issued is not None:
                hints = [row for row in hints if row["code"] in issued.get(code, set())]
            elif len(hints) != len(groups[base]):
                continue
            pending = [row for row in hints if row["code"] not in seen]
            if len(result) + len(pending) <= limit:
                result.extend({**row, "comparison_parent_code": code} for row in pending)
                seen.update(row["code"] for row in pending)
        return result

    def current_followups(self, anchors: list[dict], offered: list[dict]) -> list[dict]:
        """重建旧入口与当前目录的交集。旧名称没有授权效力，同码冲突不按出现顺序取舍。"""
        if (not offered or not isinstance(offered, list)
                or len(offered) > DISCOVERY_RELATED_METRIC_LIMIT):
            return []
        # 签名验证指标身份，父项须另与本次回执及当前目录逐一核对。
        signed: dict[str, set[tuple[str, str | None, str | None]]] = defaultdict(set)
        value_children: dict[str, set[str]] = defaultdict(set)
        change_children: dict[str, set[str]] = defaultdict(set)
        for item in offered:
            if (not isinstance(item, dict) or not isinstance(item.get("code"), str)
                    or not isinstance(item.get("binding_ref"), str)):
                return []
            parent = item.get("navigation_parent_code")
            change_parent = item.get("comparison_parent_code")
            if any(p is not None and not isinstance(p, str) for p in (parent, change_parent)):
                return []
            signed[item["code"]].add((item["binding_ref"], parent, change_parent))
            if parent:
                value_children[parent].add(item["code"])
            if change_parent:
                change_children[change_parent].add(item["code"])
        candidates = self.comparison_candidates(anchors)
        changes = [m for m in anchors if m.get("value_basis") in COMPARISON_PERIODS]
        bases = [m["code"] for m in anchors if m.get("value_basis") == "当日数"]
        if changes and change_children:
            candidates.extend(self.child_comparison_candidates(
                changes, {m["code"] for m in anchors}, DISCOVERY_RELATED_METRIC_LIMIT,
                issued=change_children,
            ))
        if bases:
            candidates.extend({**rate, "growth_period": GROWTH_RATE_PERIODS[rate["value_basis"]]}
                              for rate in self.bind_growth_rates(bases))
        if bases and value_children:
            candidates.extend(self.child_value_candidates(
                anchors, {m["code"] for m in anchors}, DISCOVERY_RELATED_METRIC_LIMIT,
                issued=value_children,
            ))
        valid = {
            item["code"]: item for item in candidates
            if signed.get(item["code"]) == {(
                item["binding_ref"], item.get("navigation_parent_code"),
                item.get("comparison_parent_code"),
            )}
        }
        return [valid[code] for code in signed if code in valid]

    def relations(self, descriptors: list[dict]) -> list[dict]:
        codes = {item["code"] for item in descriptors}
        return [
            relation
            for relation in self.extensions.get("relations", [])
            if relation.get("status") == "approved"
            and relation.get("parent") in codes
            and relation.get("kind", "classification") != "ratio"
        ]
