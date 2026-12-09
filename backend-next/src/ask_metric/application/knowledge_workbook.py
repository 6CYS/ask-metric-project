"""业务知识和查询方案的可编辑 Excel 文件。表格行携带正式编号，关联和顺序可跨环境保留。"""

from __future__ import annotations

import re
from collections import defaultdict
from datetime import date, datetime
from io import BytesIO
from typing import Literal
from zipfile import ZipFile

import openpyxl  # type: ignore[import-untyped]

from ask_metric.application.business_knowledge import KnowledgeEntry
from ask_metric.application.knowledge_import import ImportRow, content_digest
from ask_metric.core.errors import ApplicationError

WorkbookKind = Literal["knowledge", "plan"]
MAX_WORKBOOK_BYTES = 4 * 1024 * 1024
_MAX_ENTRIES = 2000
_SHEETS = {"knowledge": "业务知识", "plan": "查询方案"}
_DATE_POLICIES = {
    "per_metric_latest": "各指标最新日",
    "common_core_snapshot": "核心指标共同日",
}
_TOPICS = {"loan": "贷款", "deposit": "存款"}
_COMMON = ("启用状态", "关联指标编码", "业务主题", "资料来源", "适用角色", "资料链接", "资料日期")
_POLICY = ("默认取数日期", "单机构取数日期", "核心指标编码", "重点指标编码", "成对比较指标")
_SECTIONS = ("方案编号", "方案名称", "章节编号", "章节名称", "章节指标编码", "展示表格")
_IMPORT_COLUMNS = ("导出内容摘要", "冲突处理")
_XML_UNSUPPORTED = re.compile(r"[\x00-\x08\x0b-\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
_TIPS = {
    "导出内容摘要": "系统用于核对离线编辑前的业务内容，请保留原值。",
    "冲突处理": (
        "默认保留目标中已更新、在 Excel 中未修改的行。双方都修改时会提示冲突。"
        "确认使用本行内容覆盖相同编号的目标条目时，填写“覆盖目标”。"
    ),
    "条目编号": "复制导出行新增时，清空该行编号。更新或迁移原条目时，保留编号。",
    "启用状态": "填“启用”或“停用”。无编号的新条目留空时默认启用。",
    "业务主题": "可选：贷款、存款。",
    "默认取数日期": "可填“各指标最新日”或“核心指标共同日”。",
    "单机构取数日期": "留空时沿用方案默认日期。",
    "成对比较指标": "每行一组，用竖线分隔左右两项，如 A | B。",
    "资料日期": "填写 YYYY-MM-DD 或 Excel 日期。",
    "报告标题": "编制报告时填写，并在“报告章节”工作表按顺序填写章节。",
    "方案编号": "复制方案新增时，本页也要清空复制行的方案编号，并填写主表中新方案的唯一名称。",
    "展示表格": "填“是”或“否”。",
}


def _invalid(message: str) -> ApplicationError:
    return ApplicationError("KNOWLEDGE_WORKBOOK_INVALID", message, status_code=422)


def _headers(kind: WorkbookKind) -> tuple[str, ...]:
    if kind == "knowledge":
        return ("条目编号", "标题", "知识内容", *_COMMON, *_IMPORT_COLUMNS)
    return (
        "条目编号",
        "方案名称",
        "适用场景与查询说明",
        *_COMMON,
        *_POLICY,
        "报告标题",
        *_IMPORT_COLUMNS,
    )


def _sheet(workbook, name: str, headers: tuple[str, ...]):
    sheet = workbook.create_sheet(name)
    sheet.freeze_panes = "C2"
    for i, title in enumerate(headers, 1):
        cell = sheet.cell(1, i, title)
        cell.fill = openpyxl.styles.PatternFill("solid", fgColor="243E55")
        cell.font = openpyxl.styles.Font(color="FFFFFF", bold=True)
        column = sheet.column_dimensions[openpyxl.utils.get_column_letter(i)]
        column.width = 48 if title in {"知识内容", "适用场景与查询说明"} else 23
        column.number_format = "@"
        tip = _TIPS.get(title)
        if title.endswith("指标编码"):
            tip = "填写正式指标编码，每行一个；保留前导零。"
        if tip:
            cell.comment = openpyxl.comments.Comment(tip, "Ask Metric")
    return sheet


def _append(sheet, values: list[str | None]) -> None:
    cells = []
    for column, value in enumerate(values, 1):
        if value and _XML_UNSUPPORTED.search(value):
            label = sheet.cell(1, column).value
            raise _invalid(
                f"“{sheet.title}”编号「{values[0]}」的「{label}」含 Excel 无法保存的字符，"
                "请在系统中修正后重新导出。"
            )
        cell = openpyxl.cell.WriteOnlyCell(sheet, value)
        if value is not None:
            # 用户原文可以由等号开头。导出为字面文本，Excel 打开时保持原文。
            cell.data_type = "s"
        cell.number_format = "@"
        cell.alignment = openpyxl.styles.Alignment(vertical="top", wrap_text=True)
        cells.append(cell)
    sheet.append(cells)


def encode_workbook(kind: WorkbookKind, items: list[dict]) -> bytes:
    book = openpyxl.Workbook()
    book.remove(book.active)
    headers = _headers(kind)
    sheet = _sheet(book, _SHEETS[kind], headers)
    sections = _sheet(book, "报告章节", _SECTIONS) if kind == "plan" else None
    selected = [row for row in items if bool(row.get("batch_query_enabled")) == (kind == "plan")]
    for row in selected:
        values = [
            row.get("id"),
            row["title"],
            row["text"],
            "启用" if row["enabled"] else "停用",
            "\n".join(row["metric_codes"]),
            _TOPICS.get(row.get("topic") or ""),
            row.get("source"),
            row.get("role"),
            row.get("url"),
            row.get("date"),
        ]
        if sections is not None:
            policy = row.get("query_policy") or {}
            layout = row.get("report_layout") or {}
            values.extend(
                [
                    _DATE_POLICIES.get(policy.get("date_policy") or ""),
                    _DATE_POLICIES.get(policy.get("single_org_date_policy") or ""),
                    "\n".join(policy.get("core_metric_codes", [])),
                    "\n".join(policy.get("rank_metric_codes", [])),
                    "\n".join(
                        f"{left} | {right}" for left, right in policy.get("compare_pairs", [])
                    ),
                    layout.get("title"),
                ]
            )
            for section in layout.get("sections", []):
                _append(
                    sections,
                    [
                        row.get("id"),
                        row["title"],
                        section["id"],
                        section["title"],
                        "\n".join(section["metric_codes"]),
                        "是" if section["table"] else "否",
                    ],
                )
        values.extend([content_digest(KnowledgeEntry.model_validate(row)), None])
        _append(sheet, values)
    for page in book.worksheets:
        page.auto_filter.ref = page.dimensions
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def _check_archive(data: bytes) -> None:
    if len(data) > MAX_WORKBOOK_BYTES:
        raise _invalid("Excel 文件大小超过 4 MiB。")
    with ZipFile(BytesIO(data)) as archive:
        parts = archive.infolist()
        if len(parts) > 256 or sum(item.file_size for item in parts) > 32 * 1024 * 1024:
            raise _invalid("Excel 文件解压后过大，请减少文件内容。")
        for item in parts:
            name = item.filename.lower()
            if name.startswith(("xl/externallinks/", "xl/embeddings/")) or "vbaproject" in name:
                raise _invalid("请使用不含宏、嵌入对象或外部工作簿引用的 xlsx 文件。")


def _rows(sheet, headers: tuple[str, ...], limit: int, optional: tuple[str, ...] = ()):
    # Excel 文档的预估尺寸可能过大或过小，按实际单元格和行数校验。
    sheet.reset_dimensions()
    rows = iter(sheet.rows)
    first = next(rows, ())
    names = [cell.value for cell in first]
    while names and names[-1] is None:
        names.pop()
    if not names or any(not isinstance(name, str) for name in names):
        raise _invalid(f"“{sheet.title}”第 1 行列名不完整，请保留导出模板的列。")
    required = set(headers).difference(optional)
    if len(set(names)) != len(names) or set(names) - set(headers) or required - set(names):
        missing = "、".join(field for field in headers if field in required and field not in names)
        raise _invalid(f"“{sheet.title}”第 1 行列名不符，请核对模板列（{missing}）。")

    for number, cells in enumerate(rows, 2):
        where = f"“{sheet.title}”第 {number} 行"
        if number > limit + 1:
            raise _invalid(f"{where}超过本工作表行数上限，请删除多余空行或分批导入。")
        values = dict.fromkeys(headers, "")
        for index, cell in enumerate(cells):
            value = cell.value
            if value is None:
                continue
            if index >= len(names):
                raise _invalid(f"{where}在模板列之外含有内容。")
            name = names[index]
            if cell.data_type == "f":
                raise _invalid(f"{where}「{name}」含公式，请粘贴为值。")
            if name == "资料日期" and isinstance(value, date):
                value = (value.date() if isinstance(value, datetime) else value).isoformat()
            if not isinstance(value, str) or cell.data_type == "e":
                raise _invalid(f"{where}「{name}」须为文本，请按导出格式填写。")
            values[name] = value.strip()
        if any(values.values()):
            yield number, values


def _choice(row: dict, key: str, labels: dict, where: str):
    if not row[key]:
        return None
    for value, label in labels.items():
        if label == row[key]:
            return value
    raise _invalid(f"{where}「{key}」请填写{'、'.join(labels.values())}。")


def _lines(value: str) -> list[str]:
    return [line.strip() for line in value.splitlines() if line.strip()]


def _entry(kind: WorkbookKind, row: dict, where: str) -> dict:
    title, text = _headers(kind)[1:3]
    for key in [title, text]:
        if not row[key]:
            raise _invalid(f"{where}「{key}」必须填写。")
    enabled = _choice(row, "启用状态", {True: "启用", False: "停用"}, where)
    if enabled is None and row["条目编号"]:
        raise _invalid(f"{where}「启用状态」请填写启用或停用。")
    entry = {
        "title": row[title],
        "text": row[text],
        "enabled": enabled is not False,
        "topic": _choice(row, "业务主题", _TOPICS, where),
        "source": row["资料来源"],
        "role": row["适用角色"],
        "url": row["资料链接"] or None,
        "date": row["资料日期"] or None,
        "metric_codes": _lines(row["关联指标编码"]),
        "batch_query_enabled": kind == "plan",
    }
    if row["条目编号"]:
        entry["id"] = row["条目编号"]
    if kind == "plan":
        entry["report_layout"] = (
            {"title": row["报告标题"], "sections": []} if row["报告标题"] else None
        )
        entry["query_policy"] = None
        if any(row[key] for key in _POLICY):
            pairs = []
            for line in _lines(row["成对比较指标"]):
                pair = [item.strip() for item in line.split("|")]
                if len(pair) != 2 or not all(pair):
                    raise _invalid(f"{where}「成对比较指标」每行须填两个编码，用 | 分隔。")
                pairs.append(pair)
            entry["query_policy"] = {
                "date_policy": _choice(row, "默认取数日期", _DATE_POLICIES, where)
                or "per_metric_latest",
                "single_org_date_policy": _choice(row, "单机构取数日期", _DATE_POLICIES, where),
                "core_metric_codes": _lines(row["核心指标编码"]),
                "rank_metric_codes": _lines(row["重点指标编码"]),
                "compare_pairs": pairs,
            }
    return entry


def _attach_sections(sheet, entries: list[ImportRow]) -> None:
    by_id = {row.fields["id"]: row.fields for row in entries if row.fields.get("id")}
    by_title: dict[str, list[dict]] = defaultdict(list)
    for source_row in entries:
        by_title[source_row.fields["title"]].append(source_row.fields)
    for number, row in _rows(sheet, _SECTIONS, _MAX_ENTRIES * 12):
        where = f"“报告章节”第 {number} 行"
        if row["方案编号"]:
            entry = by_id.get(row["方案编号"])
        else:
            matches = by_title[row["方案名称"]]
            entry = matches[0] if len(matches) == 1 else None
        if entry is None or not entry["report_layout"]:
            raise _invalid(f"{where}未匹配到主表中已填写报告标题的唯一方案，请核对方案编号或名称。")
        table = _choice(row, "展示表格", {True: "是", False: "否"}, where)
        if not row["章节编号"] or not row["章节名称"] or table is None:
            raise _invalid(f"{where}请完整填写章节编号、章节名称及展示表格。")
        entry["report_layout"]["sections"].append(
            {
                "id": row["章节编号"],
                "title": row["章节名称"],
                "table": table,
                "metric_codes": _lines(row["章节指标编码"]),
            }
        )


def _import_row(kind: WorkbookKind, number: int, row: dict[str, str]) -> ImportRow:
    where = f"“{_SHEETS[kind]}”第 {number} 行"
    digest = row["导出内容摘要"]
    if digest and not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise _invalid(f"{where}「导出内容摘要」格式有误，请保留导出时的值。")
    overwrite = _choice(row, "冲突处理", {True: "覆盖目标"}, where)
    return ImportRow(number, _entry(kind, row, where), digest or None, bool(overwrite))


def decode_workbook(kind: WorkbookKind, data: bytes) -> list[ImportRow]:
    try:
        _check_archive(data)
        book = openpyxl.load_workbook(
            BytesIO(data), read_only=True, data_only=False, keep_links=False
        )
        try:
            name = _SHEETS[kind]
            sheets = {name, "报告章节"} if kind == "plan" else {name}
            if set(book.sheetnames) != sheets:
                raise _invalid(f"请使用「{name}」导出的工作簿，并保留原工作表。")
            rows = [
                _import_row(kind, number, row)
                for number, row in _rows(book[name], _headers(kind), _MAX_ENTRIES, _IMPORT_COLUMNS)
            ]
            if kind == "plan":
                _attach_sections(book["报告章节"], rows)
            return rows
        finally:
            book.close()
    except ApplicationError:
        raise
    except Exception as error:
        # openpyxl 解析不同损坏部件可能抛出 XML、ZIP、类型等多类异常。
        raise _invalid("无法读取 Excel 文件，请使用完整的 .xlsx 导出模板。") from error
