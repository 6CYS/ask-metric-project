"""从受治理查询快照解析数据引用；在应用库事务内校验权限并保存计算证据。"""

import json
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from hashlib import sha256
from uuid import uuid4

from ask_metric.application.ports import PermissionDeniedError
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.calculation import (
    CalculationError,
    CalculationRequest,
    Quantity,
    decimal_value,
    evaluate_expression,
    quantity,
    validate_constant,
)
from ask_metric.domain.query_execution import UnsupportedQueryError, json_safe
from ask_metric.domain.value_presentation import money_reply_fields
from ask_metric.infrastructure.db.models import ChatMessage


def build_calculation_facts(task_id: str, rows: list[dict], catalog: dict) -> list[dict]:
    """仅为精确原始数值分配引用；不把浮点、空值和旧舍入数据包装为可信值。"""
    facts = []
    metrics = {item["code"]: item for item in catalog.get("metrics", [])}
    organizations = catalog.get("organizations", [])
    # MySQL 旧取值模板仅返回机构名；只能用本次正式目录中的唯一同名项补齐编码。
    # 不用模型猜测，也不在同名机构间取第一项。
    codes_by_name: dict[str, set[str]] = {}
    for organization in organizations:
        codes_by_name.setdefault(organization["name"], set()).add(organization["code"])
    for index, row in enumerate(rows):
        metric = metrics.get(row.get("metric_code"))
        if not metric:
            continue
        raw = metric.get("value_policy") == "source_raw_v1"
        org_code = row.get("org_code")
        if not org_code:
            org_name = row.get("org_name")
            if org_name is None:
                continue
            candidates = codes_by_name.get(org_name, set())
            if len(candidates) != 1:
                continue
            org_code = next(iter(candidates))
        for field in ("metric_value", "current_value", "base_value"):
            if row.get(field) is None:
                continue
            try:
                value = decimal_value(row[field])
            except CalculationError:
                continue
            facts.append(
                {
                    "fact_id": f"fact:{task_id}:{index}:{field}",
                    "task_id": task_id,
                    "field": field,
                    "value": str(value),
                    "unit": metric.get("unit"),
                    **{key: metric[key] for key in ("source_metric_code", "value_basis")
                       if key in metric},
                    **({"value_policy": metric["value_policy"]} if raw else {}),
                    **({"value_encoding": metric["value_encoding"]}
                       if metric.get("value_encoding") else {}),
                    **money_reply_fields(value, metric.get("unit")),
                    "metric_code": metric["code"],
                    "metric_name": metric["name"],
                    "org_name": row.get("org_name"),
                    "org_code": org_code,
                    "date": json_safe(
                        row.get("stat_date")
                        or row.get("base_date" if field == "base_value" else "current_date")
                    ),
                }
            )
    return facts


@dataclass(frozen=True)
class AmountBasis:
    unit: str
    by_variable: dict[str, str | None]

    def validate(self, variables: list[str]) -> None:
        # 同批可分别核算同比、环比，只有参与同一公式的取值口径必须一致。
        bases = {self.by_variable.get(name) for name in variables}
        if len(bases) != 1 or not all(bases):
            raise ApplicationError(
                "ANALYSIS_CALCULATION_SOURCE", "同一公式内的取值口径须明确且一致。", status_code=422
            )


class CalculationApplicationService:
    def __init__(self, execution_service):
        self.execution_service = execution_service
        self.uow_factory = execution_service.uow_factory

    def calculate(
        self, payload: CalculationRequest, actor, request_id: str, *,
        comparable_metric_codes: frozenset[str] = frozenset(),
        verified_encodings: dict[str, str] | None = None,
        amount: AmountBasis | None = None,
    ) -> dict:
        try:
            return self._calculate(
                payload, actor, request_id, comparable_metric_codes, verified_encodings,
                amount=amount,
            )
        except CalculationError as exc:
            raise ApplicationError("CALCULATION_INVALID", str(exc), status_code=422) from exc
        except PermissionDeniedError as exc:
            raise ApplicationError(
                "CALCULATION_FORBIDDEN", "当前无权访问参与计算的数据。", status_code=403
            ) from exc
        except UnsupportedQueryError as exc:
            raise ApplicationError(
                "CALCULATION_CATALOG_CHANGED", "目录已变化，请重新查询。", status_code=422
            ) from exc

    def _calculate(
        self, payload: CalculationRequest, actor, request_id: str,
        comparable_metric_codes: frozenset[str] = frozenset(),
        verified_encodings: dict[str, str] | None = None,
        amount: AmountBasis | None = None,
    ) -> dict:
        amount_unit = amount.unit if amount else None
        snapshots = payload.source_policy == "conversation_snapshots"
        if snapshots:
            question = payload.user_question
            if not question or not question.strip():
                raise ApplicationError(
                    "CALCULATION_QUESTION_REQUIRED",
                    "快照计算必须绑定本次用户问题。",
                    status_code=422,
                )
        else:
            question = ""
        if len({item.name for item in payload.expressions}) != len(payload.expressions):
            raise CalculationError("计算结果名称不能重复。")
        if set(payload.constants) & set(payload.bindings):
            raise CalculationError("常数和数据变量名称不能重复。")
        if (set(payload.constants) | set(payload.bindings)) & {"sum", "avg", "min", "max", "abs"}:
            raise CalculationError("变量名称不能覆盖数学函数。")
        fingerprint_data = payload.model_dump()
        if amount_unit:
            # 测算口径只由问数入口签发，不能与通用计算共用幂等回执。
            fingerprint_data["amount_unit"] = amount_unit
        fingerprint = sha256(
            json.dumps(
                [fingerprint_data, sorted(comparable_metric_codes)]
                if comparable_metric_codes else fingerprint_data,
                sort_keys=True, ensure_ascii=False,
            ).encode()
        ).hexdigest()
        # 消息主键按会话和请求键定位；来源任务只归档证据，不能改变幂等检查范围。
        message_id = "calculation:" + sha256(
            json.dumps([payload.conversation_id, request_id], ensure_ascii=False).encode()
        ).hexdigest()
        with self.uow_factory() as uow:
            # 与删除和同会话计算共用行锁；计算不访问模型或查询库，事务时长有界。
            conversation = uow.conversations.get_owned_for_update(
                payload.conversation_id, actor.user_id or ""
            )
            if conversation is None:
                raise ApplicationError(
                    "CALCULATION_CONTEXT_NOT_FOUND", "会话已删除或无权访问。", status_code=404
                )
            tasks = {}
            inputs = {}
            values = {}
            questions = set()
            sources = {}
            for name, binding in payload.bindings.items():
                parts = binding.fact_id.split(":")
                if len(parts) != 4 or parts[0] != "fact":
                    raise CalculationError("数据引用无效，请重新查询。")
                task_id = parts[1]
                if task_id not in tasks:
                    task = uow.tasks.get_owned_for_update(task_id, actor.user_id or "")
                    if task is None or task.conversation_id != payload.conversation_id:
                        raise ApplicationError(
                            "CALCULATION_SOURCE_UNAVAILABLE",
                            "数据引用不存在或不属于当前会话，请选择本会话的查询结果。",
                            status_code=422,
                        )
                    state = task.state_json or {}
                    context = state.get("channel_context", {}).get("calculation_context", {})
                    if not snapshots and context.get("scope_id") != payload.scope_id:
                        raise CalculationError(
                            "只能计算当前提问或当前待澄清任务的数据。请按本轮机构、指标、日期"
                            "重新查询，再使用新回执的 fact_id 计算；历史回读不会变成本轮取数。"
                        )
                    if task.status != "SUCCEEDED":
                        raise ApplicationError(
                            "CALCULATION_SOURCE_NOT_READY", "查询尚未成功，不能用于计算。",
                            status_code=422,
                        )
                    if task.expires_at and task.expires_at.replace(tzinfo=UTC) <= datetime.now(UTC):
                        raise ApplicationError(
                            "CALCULATION_SOURCE_EXPIRED",
                            "所选历史结果已过期，无法沿用当时的原值；需要重新查询后计算。",
                            status_code=422,
                        )
                    artifact = state.get("result_artifact") or {}
                    result = artifact.get("result") or {}
                    if result.get("truncated"):
                        raise ApplicationError(
                            "CALCULATION_SOURCE_INCOMPLETE",
                            "查询结果已截断，不能据此计算完整结果，请补齐查询结果。",
                            status_code=422,
                        )
                    if (result.get("evidence") or {}).get("missing_metric_notice"):
                        raise ApplicationError(
                            "CALCULATION_SOURCE_INCOMPLETE",
                            "查询缺少部分指标数据，请补齐后再计算，不把缺失值当零。",
                            status_code=422,
                        )
                    original_dsl = artifact.get("logical_dsl")
                    if not original_dsl:
                        raise CalculationError("查询结果缺少证据，请重新查询。")
                    authorized, current_metrics, _ = self.execution_service._authorize_query(
                        uow=uow, actor=actor, logical_dsl=original_dsl, strict_codes=True
                    )
                    if set(authorized.orgs) != set(original_dsl.get("orgs") or []):
                        raise CalculationError("查询结果权限范围已变化，请重新查询。")
                    tasks[task_id] = (task, result, {item.code: item for item in current_metrics})
                    questions.add(context.get("user_question", ""))
                    sources[task_id] = {
                        "task_id": task_id,
                        "result_id": artifact.get("result_id") or f"result:{task_id}",
                        "source_scope_id": context.get("scope_id"),
                        "historical": context.get("scope_id") != payload.scope_id,
                    }
                _, result, metric_catalog = tasks[task_id]
                fact = next(
                    (
                        item
                        for item in result.get("facts", [])
                        if item.get("fact_id") == binding.fact_id
                    ),
                    None,
                )
                if fact is None:
                    raise ApplicationError(
                        "CALCULATION_FACT_UNAVAILABLE",
                        "所选快照中找不到对应的精确原始数值，请重新读取指定结果。",
                        status_code=422,
                    )
                current_metric = metric_catalog.get(fact.get("metric_code"))
                if current_metric is None:
                    raise CalculationError("指标单位或启用状态已变化，请重新查询后计算。")
                inputs[name] = deepcopy(fact)
                raw_identity = None
                if fact.get("value_policy") == "source_raw_v1":
                    if (fact.get("source_metric_code")
                            != getattr(current_metric, "source_metric_code", None)
                            or fact.get("value_basis")
                            != getattr(current_metric, "value_basis", None)):
                        raise CalculationError("正式指标来源或口径已变化，请重新查询。")
                    raw_identity = json.dumps([
                        fact["metric_code"], fact.get("source_metric_code"),
                        fact.get("value_basis"),
                    ], ensure_ascii=False)
                    if fact["metric_code"] in comparable_metric_codes:
                        # 正式关系仅由治理模块传入，HTTP/模型请求不开放此参数。
                        raw_identity = json.dumps(["approved_relation",
                                                   sorted(comparable_metric_codes)])
                elif fact.get("value_encoding") and fact.get("unit") in {"%", "％"}:
                    current_unit = current_metric.unit or current_metric.catalog_percent_unit
                    if current_unit not in {"%", "％"}:
                        raise CalculationError("指标单位已变化，请重新查询后计算。")
                elif (getattr(current_metric, "value_policy", "catalog_units_v1")
                      != "source_raw_v1"
                      and current_metric.unit != fact.get("unit")):
                    raise CalculationError("指标单位已变化，请重新查询后计算。")
                encoding = fact.get("value_encoding")
                verified = (verified_encodings or {}).get(fact["metric_code"])
                if encoding and verified and verified != encoding:
                    raise CalculationError("比例编码已变化，请重新查询后计算。")
                if verified:
                    inputs[name]["value_encoding"] = verified
                values[name] = quantity(fact["value"], fact.get("unit"), raw_identity=raw_identity,
                                        value_encoding=encoding or verified)
            if not snapshots and len(questions) != 1:
                raise CalculationError("数据必须来自同一个明确的用户问题。")
            # 新计算可组合多轮快照，系数只从本轮原文核验，不能借用历史问题中的数字。
            if not snapshots:
                question = questions.pop()
            for name, constant in payload.constants.items():
                values[name] = Quantity(
                    validate_constant(constant.source_text, constant.value, question)
                )
                inputs[name] = {"kind": "user_constant", **constant.model_dump()}
            # 重试仍先复核数据和当前权限，不能直接用幂等命中绕过授权。
            # 此时已持有会话行锁；并发同键请求在前一事务提交后读取同一消息。
            saved_message = uow.messages.get(message_id, payload.conversation_id)
            replay = saved_message.payload if saved_message else None
            if replay:
                if replay["fingerprint"] != fingerprint:
                    raise ApplicationError(
                        "CALCULATION_CONFLICT", "同一请求不能更换计算内容。", status_code=409
                    )
                replayed_result: dict = replay["result"]
                return replayed_result
            anchor = tasks[sorted(tasks)[0]][0]
            saved = list((anchor.state_json or {}).get("calculations", []))
            if len(saved) >= 50:
                raise CalculationError("当前任务计算记录已达上限，请重新提问。")
            results = []
            for expression in payload.expressions:
                result = evaluate_expression(expression, values, amount_unit=amount_unit)
                if amount:
                    amount.validate(result["variables"])
                selected = [
                    inputs[name] for name in result["variables"] if name in payload.bindings
                ]
                if any(not fact.get("org_code") or not fact.get("date") for fact in selected):
                    raise CalculationError("数据缺少机构或日期证据，请重新查询。")
                if (
                    payload.scope_policy in {"same_org_date", "cross_date"}
                    and len({f["org_code"] for f in selected}) > 1
                ):
                    raise CalculationError("参与计算的机构不同，请明确跨机构计算口径。")
                if (
                    payload.scope_policy in {"same_org_date", "cross_org"}
                    and len({f["date"] for f in selected}) > 1
                ):
                    raise CalculationError("参与计算的日期不同，请明确跨日期计算口径。")
                # 回复金额复用查询的展示规则；计算原值、原单位及来源保持不变。
                result.update(money_reply_fields(decimal_value(result["value"]), result["unit"]))
                if not set(result["variables"]) & set(payload.bindings):
                    raise CalculationError("每个表达式必须引用查询数据。")
                results.append(result)
            # 引用完整性是双向的：声明了却未被任何表达式使用的变量/常数一律拒绝，
            # 不给"夹带无关参数做形式合规"留口子。
            unused = (set(payload.bindings) | set(payload.constants)) - set().union(
                *(set(item["variables"]) for item in results)
            )
            if unused:
                raise CalculationError(f"声明的变量或常数未被任何表达式引用：{sorted(unused)}。")
            response = {
                "calculation_id": str(uuid4()),
                "status": "succeeded",
                "scope_id": payload.scope_id,
                "source_policy": payload.source_policy,
                "sources": list(sources.values()),
                "task_id": anchor.id,
                "results": results,
                "scope_policy": payload.scope_policy,
                **({"amount_unit": amount_unit} if amount_unit else {}),
                "public_answer": "\n".join(
                    f"计算结果「{item['label']}」（{item['expression']}）："
                    f"{item['display_value']}{item['unit']}。" for item in results
                ),
                "inputs": inputs,
                "precision": 60,
                "rounding": "ROUND_HALF_UP",
                "created_at": datetime.now(UTC).isoformat(),
            }
            saved.append({"request_id": request_id, "fingerprint": fingerprint, "result": response})
            # 重新赋值 JSON 使 ORM 感知更改；不覆盖结果快照，也不修改原始数值。
            anchor.state_json = {**anchor.state_json, "calculations": saved}
            uow.messages.add(
                ChatMessage(
                    id=message_id,
                    conversation_id=conversation.id,
                    task_id=anchor.id,
                    role="assistant",
                    content="计算完成。",
                    payload={"kind": "calculation_result", "request_id": request_id,
                             "fingerprint": fingerprint, "result": response},
                    created_at=datetime.now(UTC),
                )
            )
            uow.commit()
            return response
