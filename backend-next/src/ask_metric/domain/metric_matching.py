"""指标名称归一化；目录识别统一由 application.metric_candidates 完成。"""

from __future__ import annotations

import re
import unicodedata

_STRIPPED = r"[\s,，。！？?：:；;、（）()【】\[\]「」『』“”\"'`]"
# 仅在中文指标名中把口径分隔符视为标点，机构和编码仍走原有匹配规则。
_METRIC_SEPARATOR = re.compile(r"(?<=[\u3400-\u9fff])[_＿](?=[\u3400-\u9fff])")


def normalize_semantic_text(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text).lower()
    return re.sub(_STRIPPED + "+", "", normalized)


def _normalize_with_index(text: str) -> tuple[str, list[int]]:
    normalized_chars: list[str] = []
    index_map: list[int] = []
    for index, character in enumerate(text):
        value = unicodedata.normalize("NFKC", character).lower()
        for normalized_character in value:
            if re.match(_STRIPPED, normalized_character):
                continue
            normalized_chars.append(normalized_character)
            index_map.append(index)
    return "".join(normalized_chars), index_map


def normalize_metric_name(text: str) -> str:
    return normalize_semantic_text(_METRIC_SEPARATOR.sub(" ", text))


def normalize_metric_question(text: str) -> tuple[str, list[int]]:
    # 用等长空格保留原问中的位置，供口径冲突校验和候选回显使用。
    return _normalize_with_index(_METRIC_SEPARATOR.sub(" ", text))
