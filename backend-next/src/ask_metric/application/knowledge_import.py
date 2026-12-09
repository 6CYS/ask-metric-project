"""将工作簿行与生效版本按正式编号匹配，生成整批变更及逐行预览。"""

import hashlib
import json
from collections import Counter
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal
from uuid import uuid4

from pydantic import ValidationError

from ask_metric.application.business_knowledge import KnowledgeEntry, QueryPolicy
from ask_metric.core.errors import ApplicationError

_FIELD_NAMES = {
    "title": "标题",
    "text": "正文",
    "source": "资料来源",
    "role": "适用角色",
    "url": "资料链接",
    "date": "资料日期",
    "enabled": "启用状态",
    "topic": "业务主题",
    "metric_codes": "关联指标编码",
    "query_policy": "取数规则",
}


@dataclass(frozen=True)
class ImportRow:
    number: int
    fields: dict
    exported_digest: str | None = None
    overwrite_target: bool = False
    legacy_layout: dict | None = None

    def matches_baseline(self, entry: KnowledgeEntry) -> bool:
        if not self.exported_digest:
            return False
        if self.exported_digest == content_digest(entry):
            return True
        # 老工作簿的基线包含章节；只用于识别原版本，不导入布局。
        return any(
            layout is not None and self.exported_digest == content_digest(entry, layout)
            for layout in (entry.report_layout, self.legacy_layout)
        )


def content_digest(entry: KnowledgeEntry, legacy_layout: dict | None = None) -> str:
    # 按业务内容比较，编号和各环境独立维护的更新时间不参与摘要。
    fields = entry.model_dump(mode="json", exclude={"id", "updated_at", "report_layout"})
    if legacy_layout is not None:
        fields["report_layout"] = legacy_layout
    data = json.dumps(fields, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(data.encode("ascii")).hexdigest()


def _row_error(error: ValidationError) -> str:
    problem = error.errors(include_input=False, include_url=False)[0]
    detail = problem.get("ctx", {}).get("error")
    if detail:
        return str(detail)
    field = str(next(iter(problem["loc"]), ""))
    label = _FIELD_NAMES.get(field, field or "条目")
    return f"请核对「{label}」的内容或格式。"


def prepare_import(
    entries: list[KnowledgeEntry],
    kind: Literal["knowledge", "plan"],
    rows: list[ImportRow],
    missing_codes: set[str],
    *,
    assign_ids: bool,
) -> tuple[list[KnowledgeEntry], list[dict]]:
    if kind not in {"knowledge", "plan"}:
        raise ApplicationError("BUSINESS_KNOWLEDGE_IMPORT_KIND", "条目类型无效。", status_code=422)
    is_plan = kind == "plan"
    field_names = {
        **_FIELD_NAMES,
        "title": "方案名称" if is_plan else "标题",
        "text": "适用场景与回答说明" if is_plan else "知识内容",
        "query_policy": "取数与比较规则",
    }
    positions = {item.id: index for index, item in enumerate(entries)}
    existing_titles = {item.title for item in entries if item.batch_query_enabled == is_plan}

    def text_key(value) -> str:
        return value.strip() if isinstance(value, str) else ""

    ids = Counter(text_key(row.fields.get("id")) for row in rows)
    titles = Counter(text_key(row.fields.get("title")) for row in rows)
    planned = list(entries)
    results = []
    now = datetime.now(UTC)
    for row in rows:
        fields = row.fields
        entry_id = text_key(fields.get("id"))
        existing = entries[positions[entry_id]] if entry_id in positions else None
        title = text_key(fields.get("title", existing.title if existing else ""))
        result: dict = {"row": row.number, "title": title}
        if entry_id:
            result["id"] = entry_id
        results.append(result)
        try:
            if fields.get("id") is not None and not isinstance(fields["id"], str):
                raise ValueError("条目编号必须为文本。")
            if entry_id and ids[entry_id] > 1:
                raise ValueError("条目编号在工作簿中重复，请每个编号只保留一行。")
            if (
                existing is None
                and entry_id
                and (
                    entry_id in {".", ".."}
                    or "/" in entry_id
                    or "\\" in entry_id
                    or not entry_id.isprintable()
                )
            ):
                raise ValueError("条目编号须能作为单个路径段使用，请清除斜杠、控制字符或点路径。")
            if existing and existing.batch_query_enabled != is_plan:
                raise ValueError("条目编号属于另一种类型，请核对编号和工作表。")
            if fields.get("batch_query_enabled", is_plan) is not is_plan:
                raise ValueError("条目类型与当前工作表不一致。")
            if "updated_at" in fields:
                raise ValueError("更新时间由系统维护，请核对导入字段。")
            values = existing.model_dump() if existing else {}
            policy = fields.get("query_policy")
            if isinstance(policy, dict) and policy.keys() < QueryPolicy.model_fields.keys():
                # 简表可能仅保留部分规则列。缺列沿用目标值，保留但清空的列按默认值处理。
                prior = values.get("query_policy")
                merged = QueryPolicy.model_validate({**(prior or {}), **policy})
                keep_policy = prior is not None or merged != QueryPolicy()
                fields = {**fields, "query_policy": merged if keep_policy else None}
            item = KnowledgeEntry.model_validate(
                {
                    **values,
                    **fields,
                    "id": entry_id or str(uuid4()),
                    "batch_query_enabled": is_plan,
                }
            )
            if item == existing:
                result["action"] = "unchanged"
                continue
            changes = [
                label for field, label in field_names.items()
                if existing is not None and getattr(existing, field) != getattr(item, field)
            ]
            if (
                existing
                and not row.overwrite_target
                and not row.matches_baseline(existing)
            ):
                difference = f"Excel 中的「{'」、「'.join(changes)}」与目标内容不同。"
                overwrite = "如要采用 Excel 内容，请在本行「冲突处理」填写「覆盖目标」。"
                if row.matches_baseline(item):
                    result.update(
                        action="unchanged", message=f"{difference}本行保留目标内容。{overwrite}"
                    )
                    continue
                raise ValueError(
                    f"{difference}无法根据导出摘要确认可覆盖。请重新导出目标条目后编辑。{overwrite}"
                )
            if not entry_id and (item.title in existing_titles or titles[item.title] > 1):
                raise ValueError("无编号新增条目与同类型条目重名，请核对编号和名称。")
            missing = sorted(set(item.metric_codes) & missing_codes)
            if missing:
                raise ValueError(f"目标指标目录中没有这些编码：{'、'.join(missing)}。")
        except ValidationError as error:
            result.update(action="error", message=_row_error(error))
            continue
        except ValueError as error:
            result.update(action="error", message=str(error))
            continue

        if existing is None:
            result["action"] = "create"
            if assign_ids:
                result["id"] = item.id
            planned.append(item.model_copy(update={"updated_at": now}))
            continue
        planned[positions[entry_id]] = item.model_copy(update={"updated_at": now})
        result.update(action="update", changes=changes)
    return planned, results
