"""关系工作簿只生成逐行预览，发布仍走单条关系编辑器及服务端版本校验。"""

from collections import Counter, defaultdict
from collections.abc import Iterator, Sequence
from io import BytesIO
from typing import Any

import openpyxl  # type: ignore[import-untyped]

from ask_metric.application.metric_relationships import creates_cycle
from ask_metric.application.workbook_io import open_workbook
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.semantics import MetricCatalogItem

_MANAGED = "指标关系"
_TREE = "指标下钻关系"
_FIELDS = ("关系编号", "主指标编号", "关系类型", "关联指标编号", "状态", "关系说明", "关系版本")
_TREE_FIELDS = (
    "indicator_code",
    "indicator_name",
    "tree_level",
    "category_code",
    "category_name",
    "subcategory_code",
    "subcategory_name",
    "parent_indicator_code",
    "parent_indicator_name",
    "dept",
)
_INVALID = "METRIC_RELATION_WORKBOOK_INVALID"


def _invalid(message: str) -> ApplicationError:
    return ApplicationError(_INVALID, message, status_code=422)


def _check_version(revision: str, snapshot: dict) -> None:
    if revision != snapshot["revision"]:
        raise ApplicationError(
            "METRIC_RELATION_CONFLICT", "关系版本已变化，请刷新并重新导出。", status_code=409
        )


def encode_relationships(snapshot: dict) -> bytes:
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = _MANAGED
    sheet.freeze_panes = "B2"
    sheet.append(_FIELDS)
    for index, width in enumerate((28, 36, 20, 42, 16, 52, 24), 1):
        sheet.column_dimensions[openpyxl.utils.get_column_letter(index)].width = width
    for row in snapshot["items"]:
        if not row["editable"] or row["origin"] != "managed":
            continue
        values = (
            row["id"],
            row["parent"],
            row["kind"],
            "\n".join(row["children"]),
            row["status"],
            row["source"],
            snapshot["revision"],
        )
        cells = []
        for value in values:
            cell = openpyxl.cell.WriteOnlyCell(sheet, value)
            # 关系说明可包含以等号开头的公式描述，按文本写入。
            cell.data_type = "s"
            cell.number_format = "@"
            cell.alignment = openpyxl.styles.Alignment(vertical="top", wrap_text=True)
            cells.append(cell)
        sheet.append(cells)
    if sheet.max_row == 1:
        # 仅有只读关系时，也要让首条新增沿用导出时的版本。
        sheet.cell(row=2, column=_FIELDS.index("关系版本") + 1, value=snapshot["revision"])
        for cell in sheet[2]:
            cell.number_format = "@"
    sheet.auto_filter.ref = sheet.dimensions
    output = BytesIO()
    book.save(output)
    return output.getvalue()


def _rows(sheet: Any, columns: tuple[str, ...]) -> Iterator[tuple[int, dict[str, str], str]]:
    sheet.reset_dimensions()
    rows = iter(sheet.rows)
    headers = [cell.value for cell in next(rows, ())]
    while headers and headers[-1] is None:
        headers.pop()
    if len(headers) != len(columns) or set(headers) != set(columns):
        raise _invalid(f"“{sheet.title}”第 1 行列名不符，请核对原表列名。")
    for number, cells in enumerate(rows, 2):
        if number > 2001:
            raise _invalid("单次最多预览 2,000 行，请删除多余空行或分批导入。")
        row = dict.fromkeys(headers, "")
        error = ""
        for index, cell in enumerate(cells):
            if cell.value is None:
                continue
            if index >= len(headers):
                error = "表头以外的列含有内容，请核对。"
                break
            key = headers[index]
            if cell.data_type in ("f", "e"):
                error = f"「{key}」含公式或错误，请粘贴为值。"
                break
            if key == "tree_level" and cell.data_type == "n":
                continue
            if not isinstance(cell.value, str):
                error = f"「{key}」须为文本。"
                break
            row[key] = cell.value.strip()
        if error or any(row.values()):
            yield number, row, error


def _managed_rows(sheet: Any, snapshot: dict) -> Iterator[dict]:
    for number, row, error in _rows(sheet, _FIELDS):
        if error:
            yield {"number": number, "error": error}
            continue
        if not row["关系版本"]:
            yield {"number": number, "error": "缺少关系版本，请复制同一导出表中的关系版本。"}
            continue
        _check_version(row["关系版本"], snapshot)
        if not any(row[key] for key in _FIELDS if key != "关系版本"):
            continue
        yield {
            "number": number,
            "item": {
                **({"id": row["关系编号"]} if row["关系编号"] else {}),
                "parent": row["主指标编号"],
                "kind": row["关系类型"],
                "children": row["关联指标编号"].splitlines(),
                "status": row["状态"],
                "source": row["关系说明"],
            },
        }


def _tree_rows(sheet: Any, snapshot: dict, catalog: Sequence[MetricCatalogItem]) -> Iterator[dict]:
    rows = list(_rows(sheet, _TREE_FIELDS))
    names = {metric.code: metric.name for metric in catalog}
    counts = Counter(row["indicator_code"] for _, row, _ in rows)
    existing: dict[str, set[str]] = defaultdict(set)
    for item in snapshot["items"]:
        if item["status"] != "retired" and item["kind"] in {"classification", "composition"}:
            existing[item["parent"]].update(item["children"])
    edges = {parent: children.copy() for parent, children in existing.items()}
    # 原表按每个子指标一行表达，保留行号与单条关系，不把同一父项下的分类推为完整组成。
    results: list[dict] = []
    for number, row, error in rows:
        code = row["indicator_code"]
        parent = row["parent_indicator_code"]
        result: dict = {"number": number}
        results.append(result)
        if error:
            result["error"] = error
        elif not code or code not in names or (parent and parent not in names):
            result["error"] = f"指标不存在或已停用，请核对 {parent} → {code}。"
        elif counts[code] != 1:
            result["error"] = f"指标编号 {code} 在下钻表中重复。"
        elif not parent:
            if row["parent_indicator_name"]:
                result["error"] = "填写了父指标名称，缺少父指标编号。"
            else:
                result["note"] = f"{code} 为顶层指标，无父子关系。"
        elif counts[parent] != 1:
            result["error"] = f"父指标 {parent} 在下钻表内缺失或不唯一。"
        elif code in existing.get(parent, set()):
            result["note"] = f"{parent} → {code} 已有分类或组成关系，保留现状。"
        else:
            edges.setdefault(parent, set()).add(code)
            result["item"] = {
                "parent": parent,
                "children": [code],
                "kind": "classification",
                "status": "draft",
                "source": f"指标下钻关系第 {number} 行，仅作分类，未确认完整互斥。",
            }
            if (
                names[code] != row["indicator_name"]
                or names[parent] != row["parent_indicator_name"]
            ):
                result["note"] = "文件名称与正式目录不一致，请按编码核对父子指标。"
    for result in results:
        item = result.get("item")
        if item and creates_cycle(item["parent"], item["children"], edges):
            del result["item"]
            result["error"] = "文件内或合并现有层级后形成循环，请核对父指标。"
        yield result


def preview_relationships(
    data: bytes, revision: str, snapshot: dict, catalog: Sequence[MetricCatalogItem]
) -> dict:
    _check_version(revision, snapshot)
    with open_workbook(data, _INVALID) as book:
        sheets = set(book.sheetnames)
        if sheets == {_MANAGED}:
            rows = list(_managed_rows(book[_MANAGED], snapshot))
        elif sheets in ({_TREE}, {_TREE, "字段说明"}):
            rows = list(_tree_rows(book[_TREE], snapshot, catalog))
        else:
            raise _invalid("请使用指标关系导出文件或含「指标下钻关系」的业务工作簿。")
    return {"revision": revision, "rows": rows}
