"""对管理页新写入的参数做约束，读取和保留历史厂商参数时不改变原值。"""

from ask_metric.application.agent_runtime_configuration import AgentRuntimeDocument
from ask_metric.core.errors import ApplicationError

_RESERVED_FIELDS = {
    "model",
    "messages",
    "inputs",
    "input",
    "stream",
    "stream_options",
    "tools",
    "functions",
    "function_call",
    "max_tokens",
    "max_completion_tokens",
    "n",
    "headers",
    "base_url",
    "api_key",
    "apikey",
    "authorization",
}
_FORBIDDEN_HEADER = {
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "cookie",
    "set-cookie",
    "accept",
    "accept-encoding",
    "content-type",
    "proxy-authorization",
    "proxy-connection",
    "forwarded",
    "origin",
    "referer",
}


def _invalid(message: str) -> ApplicationError:
    return ApplicationError("AGENT_MODEL_DRAFT_INVALID", message, status_code=422)


def _check_nested(value: object) -> None:
    if isinstance(value, dict):
        for key, item in value.items():
            if key.casefold() in {
                "__proto__",
                "constructor",
                "prototype",
                "access_token",
                "password",
                "secret_key",
                "x-api-key",
                "api-key",
                "proxy-authorization",
            }:
                raise _invalid("扩展参数含有保留字段或凭据。")
            _check_nested(item)
    elif isinstance(value, list):
        for item in value:
            _check_nested(item)


def validate_agent_draft(
    draft: AgentRuntimeDocument, current: AgentRuntimeDocument, new_key: str
) -> None:
    model = draft.model
    if model.apiKeyEnv != current.model.apiKeyEnv:
        raise _invalid("不能手动更换密钥引用，请刷新后重新填写 API Key。")
    if not new_key and model.baseUrl.rstrip("/") != current.model.baseUrl.rstrip("/"):
        raise _invalid("模型服务地址已改变，请为新地址填写 API Key。")
    if new_key and (
        not new_key.isascii()
        or not new_key.isprintable()
        or " " in new_key
        or len(new_key) > 4096
        or new_key.startswith("ENC[")
    ):
        raise _invalid("请输入有效的模型 API Key，不能包含空白字符或已加密的密文。")
    if len(new_key) >= 8 and new_key in draft.model_dump_json():
        raise _invalid("模型参数中包含了 API Key，请只在专用输入框中填写。")
    if (
        len(model.userMessageSuffix) > 4096
        and model.userMessageSuffix != current.model.userMessageSuffix
    ):
        raise _invalid("消息后缀不能超过 4096 个字符。")
    if not model.name.strip() or not model.name.isprintable() or len(model.name) > 512:
        raise _invalid("请填写有效的模型名称。")
    header = model.authHeader.lower()
    if (
        header in _FORBIDDEN_HEADER
        or header.startswith("x-forwarded-")
        or len(header) > 128
        or len(model.authPrefix) > 128
        or not model.authPrefix.isascii()
        or not model.authPrefix.isprintable()
    ):
        raise _invalid("请检查认证头名称及认证前缀，不能覆盖 HTTP 协议保留头。")
    limits = (
        (draft.modelFirstResponseTimeoutMs, current.modelFirstResponseTimeoutMs, 600000),
        (draft.modelStreamIdleTimeoutMs, current.modelStreamIdleTimeoutMs, 600000),
        (draft.modelRetry.maxRetries, current.modelRetry.maxRetries, 5),
        (draft.modelRetry.baseDelayMs, current.modelRetry.baseDelayMs, 60000),
    )
    if any(value != previous and value > limit for value, previous, limit in limits):
        raise _invalid("超时最多 600 秒，重试最多 5 次，初始间隔最多 60 秒。")

    extra = model.extraBody
    if _RESERVED_FIELDS.intersection(k.lower() for k in extra):
        raise _invalid("扩展参数不能覆盖模型、消息、流式协议、工具或输出预算。")
    _check_nested(extra)
    old = current.model.extraBody

    def changed(field: str) -> bool:
        return field in extra and (
            field not in old
            or type(extra[field]) is not type(old[field])
            or extra[field] != old[field]
        )

    for field, limit in (("temperature", 2), ("top_p", 1)):
        if not changed(field) or (field == "temperature" and extra[field] is None):
            continue
        value = extra[field]
        if type(value) not in (float, int) or not 0 <= value <= limit:
            raise _invalid(f"{field} 应为 0 到 {limit} 之间的数字。")
    if changed("top_k") and (type(extra["top_k"]) is not int or extra["top_k"] < 1):
        raise _invalid("Top K 应为正整数。")
    if changed("reasoning_effort"):
        effort = extra["reasoning_effort"]
        if not isinstance(effort, str) or not effort.strip() or len(effort) > 64:
            raise _invalid("请检查思考强度的取值。")
    if changed("tool_choice") and extra["tool_choice"] != "auto":
        raise _invalid("工具选择由问数流程管理，仅允许显式设置 tool_choice 为 auto。")
    if changed("store") and extra["store"] is not False:
        raise _invalid("不能通过扩展参数请求模型服务保存问数内容。")
    if changed("enable_thinking") and type(extra["enable_thinking"]) is not bool:
        raise _invalid("enable_thinking 应为布尔值。")
    template = extra.get("chat_template_kwargs", {})
    if (
        changed("chat_template_kwargs")
        and isinstance(template, dict)
        and "enable_thinking" in template
        and type(template["enable_thinking"]) is not bool
    ):
        raise _invalid("chat_template_kwargs.enable_thinking 应为布尔值。")
    if changed("thinking"):
        thinking = extra["thinking"]
        if not isinstance(thinking, dict) or thinking.get("type") not in (
            "enabled",
            "disabled",
            "auto",
            "adaptive",
        ):
            raise _invalid("请检查 thinking.type 模式。")
