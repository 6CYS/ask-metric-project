"""将旧专题的执行策略一次性迁入现场查询方案。"""

from __future__ import annotations

import argparse
import json
from pathlib import Path


def migrate_document(document: dict, legacy: dict) -> dict:
    topics = {topic["id"]: topic for topic in legacy["topics"]}
    codes = {key: metric["code"] for key, metric in legacy["metrics"].items()}

    # 旧执行器对同时关联这两个正式指标的方案隐式统计反向变动，包含自定义报告方案。
    opposite_pair = [codes.get(key) for key in ("revenue_yoy", "management_expense_yoy")]

    def migrated(entry: dict) -> dict:
        topic = topics.get(entry["id"])
        if not entry.get("batch_query_enabled") or entry.get("query_policy") is not None:
            return entry
        linked = set(entry["metric_codes"])

        has_opposite_pair = all(code is not None and code in linked for code in opposite_pair)
        if not topic and not has_opposite_pair:
            return entry

        def linked_codes(keys: list[str]) -> list[str]:
            return [codes[key] for key in keys if codes[key] in linked]

        topic = topic or {}
        core = linked_codes(topic.get("core_keys", []))
        policy = {
            "date_policy": topic["date_policy"] if core else "per_metric_latest",
            "core_metric_codes": core,
            "rank_metric_codes": linked_codes(topic.get("rank_keys", [])),
            "compare_pairs": [
                [codes[left], codes[right]]
                for left, right in topic.get("compare_pairs", [])
                if codes[left] in linked and codes[right] in linked
            ],
        }
        if has_opposite_pair and opposite_pair not in policy["compare_pairs"]:
            policy["compare_pairs"].append(opposite_pair)
        if single := topic.get("single_org_date_policy"):
            policy["single_org_date_policy"] = single
        return {**entry, "query_policy": policy}

    return {**document, "entries": [migrated(entry) for entry in document["entries"]]}


def main() -> None:
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url

    from ask_metric.application.business_knowledge import KnowledgeDocument
    from ask_metric.application.database_business_knowledge import (
        KNOWLEDGE_RESOURCE,
        project_knowledge,
    )
    from ask_metric.configuration_migration import load_environment
    from ask_metric.infrastructure.config_center.bootstrap import load_settings
    from ask_metric.infrastructure.configuration_repository import (
        DatabaseConfigRepository,
        serialize_document,
    )

    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--env", type=Path, help="目标应用库的后端环境文件")
    source.add_argument("--knowledge-file", type=Path, help="文件模式的现场业务知识")
    parser.add_argument("--legacy-file", type=Path, help="文件模式的旧版专题文件")
    parser.add_argument("--output", type=Path, help="文件模式迁移结果，仅创建新文件")
    parser.add_argument("--database-name", help="数据库写入时核对目标库")
    parser.add_argument("--apply-revision", help="发布到应用库，须提供预检显示的业务知识版本摘要")
    args = parser.parse_args()
    if args.knowledge_file:
        if not args.legacy_file or not args.output or args.apply_revision or args.database_name:
            parser.error("文件模式须同时提供 --legacy-file 和 --output")
        document = json.loads(args.knowledge_file.read_text(encoding="utf-8"))
        legacy = json.loads(args.legacy_file.read_text(encoding="utf-8"))
        migrated = migrate_document(document, legacy)
        KnowledgeDocument.model_validate(migrated)
        with args.output.open("x", encoding="utf-8") as output:
            output.write(serialize_document(migrated))
        return
    if args.output or args.legacy_file:
        parser.error("数据库模式直接读取现场已发布的两个配置版本")
    load_environment(args.env.resolve(), args.env.resolve().parent)
    settings = load_settings(validate_business_configuration=False)
    if settings.business_configuration_storage != "database":
        parser.error("此环境未启用数据库模式")
    url = make_url(settings.app_database_url)
    if args.apply_revision and (not args.database_name or args.database_name != url.database):
        parser.error("发布时须用 --database-name 确认目标库名")
    engine = create_engine(url, pool_pre_ping=True)
    try:
        store = DatabaseConfigRepository(engine)
        live = store.read_many([KNOWLEDGE_RESOURCE, "inquiry-topics"])
        current = live[KNOWLEDGE_RESOURCE]
        document = current.document()
        migrated = migrate_document(document, live["inquiry-topics"].document())
        KnowledgeDocument.model_validate(migrated)
        changed = [
            new["id"]
            for old, new in zip(document["entries"], migrated["entries"], strict=True)
            if old != new
        ]
        print(
            json.dumps(
                {
                    "host": url.host,
                    "port": url.port,
                    "database": url.database,
                    "revision": current.revision,
                    "plans_to_migrate": changed,
                },
                ensure_ascii=False,
            )
        )
        if args.apply_revision:
            if current.revision != args.apply_revision:
                parser.error("业务知识版本已变化，请重新预检")
            if changed:
                result = store.publish(
                    KNOWLEDGE_RESOURCE,
                    serialize_document(migrated),
                    expected_revision=current.revision,
                    actor="query-policy-migration",
                    projection=project_knowledge,
                )
                print(
                    json.dumps(
                        {"published_version": result.version_number, "revision": result.revision}
                    )
                )
    finally:
        engine.dispose()


if __name__ == "__main__":
    main()
