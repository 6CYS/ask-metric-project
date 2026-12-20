"""00133 只消费公开文本和指标候选。禁止把工具报文或运行诊断直接输出。"""

import re
from datetime import UTC, datetime
from typing import Any

from ..agent import ProtocolError, ServiceError

SCENE = "cockpit"
PREFIX = f"scn_{SCENE}_"
EXTERNAL = "conv_"


def public_id(sid: object) -> str:
    if not isinstance(sid, str) or not re.fullmatch(PREFIX + "[0-9a-f]{32}", sid):
        raise ProtocolError()
    return EXTERNAL + sid[len(PREFIX) :]


def session_id(cid: object) -> str:
    if not isinstance(cid, str) or not re.fullmatch(EXTERNAL + "[0-9a-f]{32}", cid):
        raise ServiceError(404, "会话不存在")
    return PREFIX + cid[len(EXTERNAL) :]


def parse_chat(body: object) -> tuple[str | None, str]:
    invalid = ServiceError(400, "问答参数不正确", "SYS_BAD_REQUEST")
    if not isinstance(body, dict):
        raise invalid
    messages = body.get("messages")
    if not messages:
        raise ServiceError(400, "messages 不能为空", "CHAT_MESSAGES_EMPTY")
    if not isinstance(messages, list):
        raise invalid
    if len(messages) > 50:
        raise ServiceError(400, "messages 条数不能超过 50 条", "CHAT_MESSAGES_TOO_MANY")
    question = ""
    for m in messages:
        if (
            not isinstance(m, dict)
            or m.get("role") not in ("user", "assistant")
            or not isinstance(m.get("content"), str)
        ):
            raise invalid
        text = m["content"]
        if len(text) > 10000:
            raise ServiceError(400, "单条消息内容不能超过 10000 字符", "CHAT_MESSAGE_TOO_LONG")
        if m["role"] == "user":
            question = text.strip()
    if not question:
        raise invalid
    try:
        units = len(question.encode("utf-16-le")) // 2
    except UnicodeEncodeError as exc:
        raise invalid from exc
    if units > 4000:
        raise ServiceError(
            400, "问数平台当前单次提问限 4000 个 UTF-16 单元", "CHAT_MESSAGE_TOO_LONG"
        )
    # 不接受客户端传入的 userId、机构、历史回答或内部执行编号作为可信上下文。
    cid = body.get("conversationId")
    return (None if cid in ("", None) else session_id(cid)), question


def iso_time(value: object) -> str:
    # JSONL 的文件修改时间可能包含亚毫秒部分，数据库则返回整数毫秒。
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not 0 <= value <= 253402300799000
    ):
        raise ProtocolError()
    return (
        datetime.fromtimestamp(int(value) / 1000, UTC)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def messages(obj: dict[str, Any]) -> list[dict[str, Any]]:
    raw = obj.get("messages")
    if not isinstance(raw, list) or not all(isinstance(m, dict) for m in raw):
        raise ProtocolError()
    return raw


def history(obj: dict[str, Any]) -> dict[str, Any]:
    created = iso_time(obj.get("created_at"))
    rows: list[dict[str, str]] = []
    for m in messages(obj):
        if m.get("role") not in ("user", "assistant"):
            continue
        text = m.get("text")
        if not isinstance(text, str):
            raise ProtocolError()
        if text.strip():
            if m["role"] == "assistant":
                if not rows:
                    raise ProtocolError()
                if rows[-1]["role"] == "assistant":
                    rows.pop()
            rows.append(
                {
                    "role": m["role"],
                    "content": text,
                    "createdAt": iso_time(m["timestamp"])
                    if m.get("timestamp") is not None
                    else created,
                }
            )
    title = next((m["content"][:30] for m in rows if m["role"] == "user"), "问数会话")
    return {
        "id": public_id(obj.get("session_id")),
        "title": title,
        "createdAt": created,
        "updatedAt": rows[-1]["createdAt"] if rows else created,
        "messages": rows,
    }


def reask(snapshot: dict[str, Any], turn: list[dict[str, Any]]) -> dict[str, Any] | None:
    last_tool: dict[str, Any] = next((m for m in reversed(turn) if m.get("role") == "tool"), {})
    details = last_tool.get("details")
    if (
        not last_tool.get("is_error")
        and isinstance(details, dict)
        and details.get("kind") == "conversation_reply"
        and details.get("status") == "answered"
        and details.get("reply_type") == "clarification"
    ):
        choice = details.get("clarification")
        if isinstance(choice, dict) and choice.get("kind") == "metric_choice":
            names = choice.get("names")
            if (
                not isinstance(names, list)
                or len(names) < 2
                or not all(isinstance(name, str) and name.strip() for name in names)
                or not isinstance(choice.get("prompt"), str)
            ):
                raise ProtocolError()
            return {
                "type": "reask",
                "message": choice["prompt"],
                "candidates": [{"name": name, "desc": ""} for name in names],
            }
        return None
    # 仅转换当前轮仍然有效的单选指标题，其他澄清保留 Agent 原文。
    states = snapshot.get("question_states", [])
    if not isinstance(states, list):
        raise ProtocolError()
    active = [s for s in states if isinstance(s, dict) and s.get("status") == "open"]
    if len(active) != 1:
        return None
    state = active[0]
    for message in reversed(turn):
        if message.get("role") != "tool" or message.get("is_error"):
            continue
        details = message.get("details")
        if not isinstance(details, dict):
            continue
        feedback = details.get("semantic_task", details)
        if not isinstance(feedback, dict):
            continue
        questions = feedback.get("pending_questions")
        if not isinstance(questions, list):
            continue
        for q in questions:
            if (
                not isinstance(q, dict)
                or q.get("question_id") != state.get("question_id")
                or not q.get("question_id")
                or q.get("version") != state.get("version")
                or q.get("kind") != "choice"
                or q.get("selection_mode") != "single"
                or not isinstance(q.get("scope"), dict)
                or q["scope"].get("field") != "metrics"
            ):
                continue
            options = q.get("options")
            if (
                not isinstance(options, list)
                or not options
                or not isinstance(q.get("prompt"), str)
                or not all(
                    isinstance(o, dict)
                    and isinstance(o.get("label"), str)
                    and o["label"].strip()
                    and isinstance(o.get("description", ""), str)
                    for o in options
                )
            ):
                raise ProtocolError()
            if len({o["label"] for o in options}) != len(options):
                return None
            return {
                "type": "reask",
                "message": q["prompt"],
                "candidates": [
                    {"name": o["label"], "desc": o.get("description", "")} for o in options
                ],
            }
    return None


def delivery(
    snapshot: dict[str, Any], request_id: str, cid: str, *, continuing: bool
) -> list[dict[str, Any]]:
    raw = messages(snapshot)
    start = next((i for i in reversed(range(len(raw))) if raw[i].get("role") == "user"), None)
    if start is None or raw[start].get("request_id") != request_id:
        raise ProtocolError()
    turn = raw[start + 1 :]
    replies = [
        m
        for m in turn
        if m.get("role") == "assistant"
        and (
            m.get("error")
            or m.get("error_code")
            or (isinstance(m.get("text"), str) and m["text"].strip())
        )
    ]
    if not replies or replies[-1].get("error") or replies[-1].get("error_code"):
        raise ProtocolError()
    # 旧客户端只能从 done 取得编号。首轮保留完整澄清正文和编号，续问才单独发 reask。
    candidate = reask(snapshot, turn) if continuing else None
    if candidate:
        return [candidate]
    text = replies[-1].get("text")
    if not isinstance(text, str) or not text.strip():
        raise ProtocolError()
    return [{"type": "delta", "content": text}, {"type": "done", "conversationId": cid}]
