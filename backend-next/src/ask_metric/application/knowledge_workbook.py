"""业务知识和查询方案的可编辑 Excel 文件。表格行携带正式编号，关联和顺序可跨环境保留。"""

from __future__ import annotations

import re
from datetime import date, datetime
from io import BytesIO
from typing import Literal
from zipfile import ZipFile

import openpyxl  # type: ignore[import-untyped]

from ask_metric.application.business_knowledge import KnowledgeEntry, QueryPolicy
from ask_metric.application.knowledge_import import ImportRow, content_digest
from ask_metric.core.errors import ApplicationError

WorkbookKind = Literal["knowledge", "plan"]
MAX_WORKBOOK_BYTES = 4 * 1024 * 1024
_MAX_ENTRIES = 2000
_SHEETS = {"knowledge": "业务知识", "plan": "查询方案"}
_DATE_POLICIES = {
    "per_metric_latest": "各指标分别取最新日期",
    "common_core_snapshot": "取最近共同统计日",
}
_OLD_DATE_VALUES = {"各指标最新日": "per_metric_latest", "核心指标共同日": "common_core_snapshot"}
_TOPICS = {"loan": "贷款", "deposit": "存款"}
_COMMON = ("启用状态", "关联指标编码", "业务主题", "资料来源", "适用角色", "资料链接", "资料日期")
_PLAN_MAIN = ("方案名称", "适用场景与回答说明", "关联指标编码")
_RULE_STATUS = "取数与比较规则"
_CORE_CODES = "用于确定共同统计日的指标编码"
_RANK_CODES = "多机构比较时优先展示最低值的指标编码"
_POLICY = ("默认取数日期", "单机构取数日期", _CORE_CODES, _RANK_CODES, "成对比较指标")
_OLD_PLAN_HEADERS = {
    "适用场景与查询说明": _PLAN_MAIN[1],
    "核心指标编码": _CORE_CODES,
    "重点指标编码": _RANK_CODES,
}
_LEGACY_SECTIONS = ("方案编号", "方案名称", "章节编号", "章节名称", "章节指标编码", "展示表格")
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
    _RULE_STATUS: "此列显示导出时的规则状态。用列上方的 + 展开并编辑取数与比较规则。",
    "默认取数日期": "可填“各指标分别取最新日期”或“取最近共同统计日”。",
    _CORE_CODES: "每行一个指标编码。按共同统计日取数时使用，留空时采用全部关联指标。",
    _RANK_CODES: (
        "每行一个指标编码，最多四个。超过 20 家机构时，每个指标优先展示数值最低的五家。"
        "留空采用前四个关联指标。"
    ),
    "单机构取数日期": "可填“各指标分别取最新日期”或“取最近共同统计日”。留空沿用默认取数日期。",
    "成对比较指标": "每行一组，用竖线分隔左右两项，如 A | B。",
    "资料日期": "填写 YYYY-MM-DD 或 Excel 日期。",
}


def _invalid(message: str) -> ApplicationError:
    return ApplicationError("KNOWLEDGE_WORKBOOK_INVALID", message, status_code=422)


def _headers(kind: WorkbookKind) -> tuple[str, ...]:
    if kind == "knowledge":
        return ("条目编号", "标题", "知识内容", *_COMMON, *_IMPORT_COLUMNS)
    return (
        *_PLAN_MAIN, "启用状态", _RULE_STATUS, *_POLICY,
        "条目编号", *_COMMON[2:], *_IMPORT_COLUMNS,
    )


def _sheet(workbook, name: str, headers: tuple[str, ...]):
    sheet = workbook.create_sheet(name)
    plan = name == _SHEETS["plan"]
    sheet.freeze_panes = "B2" if plan else "C2"
    for i, title in enumerate(headers, 1):
        cell = sheet.cell(1, i, title)
        cell.fill = openpyxl.styles.PatternFill("solid", fgColor="243E55")
        cell.font = openpyxl.styles.Font(color="FFFFFF", bold=True)
        column = sheet.column_dimensions[openpyxl.utils.get_column_letter(i)]
        column.width = 48 if title in {"知识内容", _PLAN_MAIN[1]} else 23
        if plan:
            if title in {_CORE_CODES, _RANK_CODES}:
                column.width = 39
            column.hidden = title in (*_POLICY, *_COMMON[2:], *_IMPORT_COLUMNS)
            column.outlineLevel = int(column.hidden)
            column.collapsed = title in {_RULE_STATUS, "条目编号"}
        column.number_format = "@"
        tip = _TIPS.get(title)
        if tip is None and title.endswith("指标编码"):
            tip = "填写正式指标编码，每行一个；保留前导零。"
        if plan and title == "条目编号":
            tip = f"{tip} 用列上方的 + 展开资料来源、导入冲突处理等字段。"
        if tip:
            cell.comment = openpyxl.comments.Comment(tip, "Ask Metric")
    if plan:
        sheet.column_dimensions.max_outline = 1
        sheet.sheet_properties.outlinePr.summaryRight = False
    return sheet


def _append(sheet, values: list[str | None], entry_id: str | None) -> None:
    cells = []
    for column, value in enumerate(values, 1):
        if value and _XML_UNSUPPORTED.search(value):
            label = sheet.cell(1, column).value
            raise _invalid(
                f"“{sheet.title}”编号「{entry_id}」的「{label}」含 Excel 无法保存的字符，"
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
    selected = [row for row in items if bool(row.get("batch_query_enabled")) == (kind == "plan")]
    for row in selected:
        entry = KnowledgeEntry.model_validate(row)
        values = {
            "条目编号": row.get("id"),
            "方案名称" if kind == "plan" else "标题": row["title"],
            _PLAN_MAIN[1] if kind == "plan" else "知识内容": row["text"],
            "启用状态": "启用" if row["enabled"] else "停用",
            "关联指标编码": "\n".join(row["metric_codes"]),
            "业务主题": _TOPICS.get(row.get("topic") or ""),
            "资料来源": row.get("source"),
            "适用角色": row.get("role"),
            "资料链接": row.get("url"),
            "资料日期": row.get("date"),
            "导出内容摘要": content_digest(entry),
        }
        policy = entry.query_policy
        if kind == "plan" and policy is not None:
            values.update({
                _RULE_STATUS: "已配置" if policy != QueryPolicy() else None,
                "默认取数日期": _DATE_POLICIES[policy.date_policy],
                "单机构取数日期": _DATE_POLICIES.get(policy.single_org_date_policy or ""),
                _CORE_CODES: "\n".join(policy.core_metric_codes),
                _RANK_CODES: "\n".join(policy.rank_metric_codes),
                "成对比较指标": "\n".join(
                    f"{left} | {right}" for left, right in policy.compare_pairs
                ),
            })
        _append(sheet, [values.get(name) for name in headers], row.get("id"))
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
    if sheet.title == _SHEETS["plan"]:
        names = [_OLD_PLAN_HEADERS.get(name, name) for name in names]
    required = set(headers).difference(optional)
    if len(set(names)) != len(names) or set(names) - set(headers) or required - set(names):
        missing = "、".join(field for field in headers if field in required and field not in names)
        raise _invalid(f"“{sheet.title}”第 1 行列名不符，请核对模板列（{missing}）。")

    for number, cells in enumerate(rows, 2):
        where = f"“{sheet.title}”第 {number} 行"
        if number > limit + 1:
            raise _invalid(f"{where}超过本工作表行数上限，请删除多余空行或分批导入。")
        values = dict.fromkeys(names, "")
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
    if not row.get(key):
        return None
    for value, label in labels.items():
        if label == row[key]:
            return value
    raise _invalid(f"{where}「{key}」请填写{'、'.join(labels.values())}。")


def _lines(value: str) -> list[str]:
    return [line.strip() for line in value.splitlines() if line.strip()]


def _query_policy(row: dict, where: str) -> dict | None:
    if all(key in row and not row[key] for key in _POLICY):
        return None
    policy: dict = {}
    for label, field in (
        ("默认取数日期", "date_policy"), ("单机构取数日期", "single_org_date_policy"),
    ):
        if label in row:
            if row[label] in _OLD_DATE_VALUES:
                policy[field] = _OLD_DATE_VALUES[row[label]]
            else:
                default = "per_metric_latest" if field == "date_policy" else None
                policy[field] = _choice(row, label, _DATE_POLICIES, where) or default
    for label, field in ((_CORE_CODES, "core_metric_codes"), (_RANK_CODES, "rank_metric_codes")):
        if label in row:
            policy[field] = _lines(row[label])
    if "成对比较指标" in row:
        pairs = []
        for line in _lines(row["成对比较指标"]):
            pair = [item.strip() for item in line.split("|")]
            if len(pair) != 2 or not all(pair):
                raise _invalid(f"{where}「成对比较指标」每行须填两个编码，用 | 分隔。")
            pairs.append(pair)
        policy["compare_pairs"] = pairs
    return policy


def _entry(kind: WorkbookKind, row: dict, where: str) -> dict:
    title, text = _PLAN_MAIN[:2] if kind == "plan" else ("标题", "知识内容")
    for key in [title, text]:
        if not row[key]:
            raise _invalid(f"{where}「{key}」必须填写。")
    entry = {
        "title": row[title],
        "text": row[text],
        "metric_codes": _lines(row["关联指标编码"]),
        "batch_query_enabled": kind == "plan",
    }
    if row.get("条目编号"):
        entry["id"] = row["条目编号"]
    if "启用状态" in row:
        enabled = _choice(row, "启用状态", {True: "启用", False: "停用"}, where)
        if enabled is None and "id" in entry:
            raise _invalid(f"{where}「启用状态」请填写启用或停用。")
        entry["enabled"] = enabled is not False
    if "业务主题" in row:
        entry["topic"] = _choice(row, "业务主题", _TOPICS, where)
    for label, field in (
        ("资料来源", "source"), ("适用角色", "role"), ("资料链接", "url"), ("资料日期", "date"),
    ):
        if label in row:
            entry[field] = row[label] or (None if field in {"url", "date"} else "")
    if kind == "plan" and any(key in row for key in _POLICY):
        entry["query_policy"] = _query_policy(row, where)
    return entry


def _read_legacy_sections(sheet, entries: list[ImportRow]) -> None:
    # 只有带旧基线的已存条目需要还原导出时的摘要；新增、正式取数和存储均不用章节。
    layouts = {
        row.fields["id"]: row.legacy_layout for row in entries
        if row.legacy_layout is not None and row.fields.get("id")
    }
    if not layouts:
        return
    for _, row in _rows(sheet, _LEGACY_SECTIONS, _MAX_ENTRIES * 12):
        layout = layouts.get(row["方案编号"])
        if layout is not None:
            layout["sections"].append({
                "id": row["章节编号"], "title": row["章节名称"],
                "table": row["展示表格"] == "是", "metric_codes": _lines(row["章节指标编码"]),
            })


def _import_row(kind: WorkbookKind, number: int, row: dict[str, str]) -> ImportRow:
    where = f"“{_SHEETS[kind]}”第 {number} 行"
    digest = row.get("导出内容摘要")
    if digest and not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise _invalid(f"{where}「导出内容摘要」格式有误，请保留导出时的值。")
    overwrite = _choice(row, "冲突处理", {True: "覆盖目标"}, where)
    old_title = row.get("报告标题")
    return ImportRow(
        number, _entry(kind, row, where), digest or None, bool(overwrite),
        legacy_layout={"title": old_title, "sections": []} if old_title and digest else None,
    )


def decode_workbook(kind: WorkbookKind, data: bytes) -> list[ImportRow]:
    try:
        _check_archive(data)
        book = openpyxl.load_workbook(
            BytesIO(data), read_only=True, data_only=False, keep_links=False
        )
        try:
            name = _SHEETS[kind]
            legacy_plan = kind == "plan" and set(book.sheetnames) == {name, "报告章节"}
            if set(book.sheetnames) != {name} and not legacy_plan:
                raise _invalid(f"请使用「{name}」导出的工作簿，并保留原工作表。")
            optional: tuple[str, ...] = _IMPORT_COLUMNS
            headers = _headers(kind)
            if kind == "plan":
                headers = (*headers, "报告标题")
                optional = tuple(key for key in headers if key not in _PLAN_MAIN)
            rows = [
                _import_row(kind, number, row)
                for number, row in _rows(book[name], headers, _MAX_ENTRIES, optional)
            ]
            if legacy_plan:
                _read_legacy_sections(book["报告章节"], rows)
            return rows
        finally:
            book.close()
    except ApplicationError:
        raise
    except Exception as error:
        # openpyxl 解析不同损坏部件可能抛出 XML、ZIP、类型等多类异常。
        raise _invalid("无法读取 Excel 文件，请使用完整的 .xlsx 导出模板。") from error
