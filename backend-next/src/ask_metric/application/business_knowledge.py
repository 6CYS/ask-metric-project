"""业务知识的同源读取与逐条维护；单进程写入串行化，版本冲突不覆盖管理员修改。"""

import hashlib
import json
import math
import os
import re
import tempfile
import unicodedata
from collections import Counter
from collections.abc import Callable
from contextlib import AbstractContextManager, suppress
from datetime import UTC, date, datetime
from pathlib import Path
from threading import RLock
from typing import TYPE_CHECKING, Annotated, Literal
from uuid import uuid4

from pydantic import (
    AnyHttpUrl,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    TypeAdapter,
    ValidationError,
    field_validator,
    model_serializer,
    model_validator,
)

from ask_metric.core.errors import ApplicationError

if TYPE_CHECKING:
    from ask_metric.application.knowledge_import import ImportRow

_LOCK = RLock()
_HTTP_URL = TypeAdapter(AnyHttpUrl)


PlanDatePolicy = Literal["per_metric_latest", "common_core_snapshot"]
PlanMetricCode = Annotated[str, Field(min_length=1, max_length=150)]


class QueryPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    date_policy: PlanDatePolicy = "per_metric_latest"
    single_org_date_policy: PlanDatePolicy | None = None
    core_metric_codes: list[PlanMetricCode] = Field(default_factory=list, max_length=24)
    rank_metric_codes: list[PlanMetricCode] = Field(default_factory=list, max_length=4)
    compare_pairs: list[tuple[PlanMetricCode, PlanMetricCode]] = Field(
        default_factory=list, max_length=7,
    )

    @field_validator("core_metric_codes", "rank_metric_codes")
    @classmethod
    def unique_codes(cls, codes: list[str]) -> list[str]:
        if len(set(codes)) != len(codes):
            raise ValueError("同一组选项不能重复选择指标。")
        return codes

    @field_validator("compare_pairs")
    @classmethod
    def unique_pairs(cls, pairs):
        seen = set()
        for left, right in pairs:
            key = (left, right)
            if left == right or key in seen:
                raise ValueError("比较组须选择两个不同指标，相同顺序的比较组不得重复。")
            seen.add(key)
        return pairs


class KnowledgeFields(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    topic: Literal["loan", "deposit"] | None = None
    title: str = Field(min_length=1, max_length=200)
    text: str = Field(min_length=1, max_length=8000)
    source: str = Field(default="", max_length=300)
    role: str = Field(default="", max_length=500)
    url: str | None = Field(default=None, max_length=2000)
    date: str | None = None
    enabled: StrictBool = True
    batch_query_enabled: StrictBool = False
    metric_codes: list[Annotated[str, Field(min_length=1, max_length=150)]] = Field(
        default_factory=list, max_length=100,
    )
    query_policy: QueryPolicy | None = None

    @field_validator("metric_codes")
    @classmethod
    def distinct_metric_codes(cls, values: list[str]) -> list[str]:
        return list(dict.fromkeys(values))

    @model_validator(mode="after")
    def batch_query_metrics(self):
        if self.batch_query_enabled and not 1 <= len(self.metric_codes) <= 24:
            raise ValueError("支持批量取数时，须关联 1 至 24 个正式指标。")
        return self

    @field_validator("url", "date", mode="before")
    @classmethod
    def optional_text(cls, value):
        return value.strip() or None if isinstance(value, str) else value

    @field_validator("url")
    @classmethod
    def http_url(cls, value):
        if value is not None:
            _HTTP_URL.validate_python(value)
        return value

    @field_validator("date")
    @classmethod
    def calendar_date(cls, value):
        if value is not None:
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
                raise ValueError("资料日期须为 YYYY-MM-DD")
            date.fromisoformat(value)
        return value

    @field_validator("topic", mode="before")
    @classmethod
    def topic_text(cls, value):
        return value.strip() if isinstance(value, str) else value


class KnowledgeEntry(KnowledgeFields):
    id: str = Field(min_length=1, max_length=128)
    updated_at: datetime | None = None
    # 历史配置原样随版本保存，对外读写及执行只使用现行方案字段。
    report_layout: dict | None = None

    def public_data(self) -> dict:
        return self.model_dump(mode="json", exclude={"report_layout"})

    @model_validator(mode="after")
    def validate_plan_configuration(self):
        # 更新表单允许只提交正文，规则必须按合并后的完整条目校验。
        policy = self.query_policy
        if policy is not None:
            if not self.batch_query_enabled:
                raise ValueError("查询规则仅适用于已开启批量取数的方案。")
            referenced = set(policy.core_metric_codes) | set(policy.rank_metric_codes)
            referenced.update(code for pair in policy.compare_pairs for code in pair)
            if referenced.difference(self.metric_codes):
                raise ValueError("查询规则所选指标必须包含在本方案的查询指标中。")
        return self

    @model_serializer(mode="wrap")
    def serialize_entry(self, handler):
        data = handler(self)
        if self.report_layout is None:
            data.pop("report_layout", None)
        if self.query_policy is None:
            data.pop("query_policy", None)
        return data


class KnowledgeDocument(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal[1] = 1
    entries: list[KnowledgeEntry]

    @field_validator("entries")
    @classmethod
    def unique_ids(cls, entries):
        if len({entry.id for entry in entries}) != len(entries):
            raise ValueError("知识条目 ID 重复")
        return entries


class KnowledgeSearch(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    query: str = Field(max_length=2000)
    context_terms: list[Annotated[str, Field(min_length=1, max_length=200)]] = Field(
        default_factory=list, max_length=8,
    )


def _search_terms(text: str) -> set[str]:
    normalized = unicodedata.normalize("NFKC", text).casefold()
    terms = set(re.findall(r"[a-z0-9_]{2,}", normalized))
    for phrase in re.findall(r"[\u3400-\u9fff]+", normalized):
        terms.update(phrase[index:index + 2] for index in range(len(phrase) - 1))
    return terms


def _plan_version(entry: dict) -> str:
    serialized = json.dumps(entry, sort_keys=True, ensure_ascii=False).encode()
    return hashlib.sha256(serialized).hexdigest()


class BusinessKnowledgeStore:
    _edit_lock: AbstractContextManager = _LOCK

    def __init__(self, path: Path):
        self.path = path

    def _load(self) -> tuple[KnowledgeDocument, str]:
        try:
            data = self.path.read_bytes()
            document = KnowledgeDocument.model_validate_json(data)
        except (OSError, ValueError, ValidationError) as error:
            raise ApplicationError(
                "BUSINESS_KNOWLEDGE_UNAVAILABLE", "业务知识文件不可用，请联系管理员核对。",
                status_code=503,
            ) from error
        return document, hashlib.sha256(data).hexdigest()

    def read(
        self, topic: str | None = None, *, enabled_only: bool = False,
        metric_code: str | None = None,
    ) -> dict:
        with _LOCK:
            document, revision = self._load()
            return {"items": [entry.public_data() for entry in document.entries
                              if (topic is None or entry.topic == topic)
                              and (not enabled_only or entry.enabled)
                              and (metric_code is None or metric_code in entry.metric_codes)],
                    "revision": revision}

    def versions(self, entry_id: str) -> dict:
        document, revision = self._load()
        self._index(document.entries, entry_id)
        return {"available": False, "items": [], "revision": revision, "skipped": 0}

    def search(self, query: str, context_terms: list[str]) -> dict:
        snapshot = self.read(enabled_only=True)
        question = _search_terms(query)
        context = set().union(*(_search_terms(term) for term in context_terms))
        explicit_terms = question | context | {
            part for term in [query, *context_terms]
            for part in unicodedata.normalize("NFKC", term).casefold().split()
        }
        documents = [(_search_terms(entry["title"]), _search_terms(entry["text"]),
                      _search_terms(entry["role"])) for entry in snapshot["items"]]
        frequency = Counter(term for parts in documents for term in set().union(*parts))

        def score(parts):
            total = 0.0
            for terms, weight in zip(parts, (3, 1, 2), strict=True):
                for term in terms & (question | context):
                    relevance = 1 if term in question else 0.25
                    total += weight * relevance * math.log1p(
                        len(documents) / frequency[term],
                    )
            return total

        def has_metric_match(entry: dict) -> bool:
            return any(unicodedata.normalize("NFKC", code).casefold() in explicit_terms
                       for code in entry["metric_codes"])

        # 原问明确编码优先，再按宿主给出的核心结果、辅助结果顺序。同级仍按内容相关性排序。
        priorities = {
            unicodedata.normalize("NFKC", term).strip().partition(" ")[0].casefold(): len(
                context_terms
            )
            - i
            for i, term in reversed(list(enumerate(context_terms)))
        }

        def priority(entry):
            codes = [
                unicodedata.normalize("NFKC", code).casefold() for code in entry["metric_codes"]
            ]
            return max((len(context_terms) + 1 if code in question else priorities.get(code, 0)
                        for code in codes), default=0)

        ranked = sorted(
            zip(snapshot["items"], documents, strict=True),
            key=lambda item: (has_metric_match(item[0]), priority(item[0]), score(item[1])),
            reverse=True,
        )
        entries, remaining = [], 8000
        matches = []
        batch_selected = False
        for entry, parts in ranked:
            if not has_metric_match(entry) and score(parts) <= 0:
                break
            # 保留完整正文，不能为节省上下文截掉末尾的适用条件或使用边界。
            if len(entry["text"]) > remaining:
                continue
            # 单次先提供最相关的一个取数方案，避免重叠方案挤掉口径与证据边界知识。
            # 多主题问题仍可按子目标继续检索，不限制默认工具或其他方案的执行。
            if entry["batch_query_enabled"] and batch_selected:
                continue
            selected = {key: entry[key] for key in (
                "id", "title", "text", "role", "metric_codes",
                "batch_query_enabled",
            )}
            if entry["batch_query_enabled"]:
                selected["plan_version"] = _plan_version(entry)
            entries.append(selected)
            # 仅返回真实参与召回的依据类别，不复制用户检索词或分数。
            reasons = ["metric"] if has_metric_match(entry) else []
            reasons.extend(
                name for name, terms in zip(("title", "body", "role"), parts, strict=True)
                if question.intersection(terms)
            )
            if any(context.intersection(terms) for terms in parts):
                reasons.append("context")
            matches.append(reasons)
            remaining -= len(entry["text"])
            batch_selected = batch_selected or entry["batch_query_enabled"]
            if len(entries) == 3:
                break
        return {"entries": entries, "revision": snapshot["revision"], "matches": matches}

    def analysis_plan(self, entry_id: str) -> dict:
        snapshot = self.read(enabled_only=True)
        entry = next((item for item in snapshot["items"] if item["id"] == entry_id
                      and item["batch_query_enabled"]), None)
        if entry is None:
            raise ApplicationError(
                "BUSINESS_ANALYSIS_PLAN_UNAVAILABLE",
                "该知识未启用批量取数，请使用自主查询能力。", status_code=404,
            )
        # 按条目内容计算版本，其他知识的编辑不使本方案的查询复用失效。
        return {"entry": entry, "version": _plan_version(entry)}

    def _persist(self, document: KnowledgeDocument, expected_revision: str) -> str:
        data = (json.dumps(document.model_dump(mode="json"), ensure_ascii=False, indent=2)
                + "\n").encode("utf-8")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="wb", dir=self.path.parent, prefix=self.path.name + ".", suffix=".tmp",
                delete=False,
            ) as output:
                temporary = Path(output.name)
                output.write(data)
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, self.path)
        except OSError as error:
            raise ApplicationError(
                "BUSINESS_KNOWLEDGE_WRITE_FAILED", "业务知识保存失败，原内容未更改，请稍后重试。",
                status_code=503,
            ) from error
        finally:
            if temporary is not None:
                with suppress(OSError):
                    temporary.unlink(missing_ok=True)
        return hashlib.sha256(data).hexdigest()

    def _change(
        self, revision: str, change: Callable[[list[KnowledgeEntry]], KnowledgeEntry],
    ) -> dict:
        with self._edit_lock:
            document, current_revision = self._load()
            if revision != current_revision:
                self._conflict()
            item = change(document.entries)
            new_revision = self._persist(document, revision)
            return {"item": item.public_data(), "revision": new_revision}

    @staticmethod
    def _conflict() -> None:
        raise ApplicationError(
            "BUSINESS_KNOWLEDGE_CONFLICT", "业务知识已被更新，请刷新后重新编辑。",
            status_code=409,
        )

    def import_rows(
        self, kind: Literal["knowledge", "plan"], rows: list["ImportRow"],
        revision: str | None = None, *, missing_codes: set[str] | None = None,
    ) -> dict:
        from ask_metric.application.knowledge_import import prepare_import

        with self._edit_lock:
            document, current_revision = self._load()
            if revision is not None and revision != current_revision:
                self._conflict()
            planned, results = prepare_import(
                document.entries, kind, rows, missing_codes or set(),
                assign_ids=revision is not None,
            )
            counts = dict.fromkeys(("create", "update", "unchanged", "error"), 0)
            for row in results:
                counts[row["action"]] += 1
            report = {"revision": current_revision, "rows": results, "counts": counts}
            if revision is None:
                return report
            if counts["error"]:
                raise ApplicationError(
                    "BUSINESS_KNOWLEDGE_IMPORT_INVALID", "请更正有问题的行后重新导入。",
                    status_code=422, details=report,
                )
            if counts["create"] or counts["update"]:
                report["revision"] = self._persist(KnowledgeDocument(entries=planned), revision)
            return report

    def create(self, fields: KnowledgeFields, revision: str) -> dict:
        def add(entries):
            try:
                item = KnowledgeEntry(
                    **fields.model_dump(), id=str(uuid4()), updated_at=datetime.now(UTC),
                )
            except ValidationError as error:
                raise ApplicationError(
                    "BUSINESS_KNOWLEDGE_PLAN_INVALID",
                    str(error.errors()[0].get("ctx", {}).get("error", "查询方案配置无效。")),
                    status_code=422,
                ) from error
            entries.append(item)
            return item
        return self._change(revision, add)

    def update(self, entry_id: str, fields: KnowledgeFields, revision: str) -> dict:
        def replace(entries):
            index = self._index(entries, entry_id)
            # 精简表单不发送旧资料字段，省略值不能覆盖已保存的元数据。
            try:
                item = KnowledgeEntry.model_validate({
                    **entries[index].model_dump(), **fields.model_dump(exclude_unset=True),
                    "updated_at": datetime.now(UTC),
                })
            except ValidationError as error:
                raise ApplicationError(
                    "BUSINESS_KNOWLEDGE_PLAN_INVALID",
                    str(error.errors()[0].get("ctx", {}).get("error", "查询方案配置无效。")),
                    status_code=422,
                ) from error
            entries[index] = item
            return item
        return self._change(revision, replace)

    def set_enabled(self, entry_id: str, enabled: bool, revision: str) -> dict:
        def toggle(entries):
            item = entries[self._index(entries, entry_id)]
            item.enabled, item.updated_at = enabled, datetime.now(UTC)
            return item
        return self._change(revision, toggle)

    @staticmethod
    def _index(entries: list[KnowledgeEntry], entry_id: str) -> int:
        for index, item in enumerate(entries):
            if item.id == entry_id:
                return index
        raise ApplicationError(
            "BUSINESS_KNOWLEDGE_NOT_FOUND", "业务知识条目不存在。", status_code=404,
        )
