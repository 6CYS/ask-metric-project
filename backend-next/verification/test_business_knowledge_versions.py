"""知识历史只访问隔离文件与临时配置库。"""

import json

from sqlalchemy import create_engine
from test_business_knowledge import URL, actor, environment  # noqa: F401

from ask_metric.api.dependencies import require_actor
from ask_metric.application.database_business_knowledge import (
    KNOWLEDGE_RESOURCE,
    import_knowledge,
    project_knowledge,
)
from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository
from ask_metric.infrastructure.db.business_knowledge import TABLES as KNOWLEDGE_TABLES
from ask_metric.infrastructure.db.configuration import TABLES


def test_file_history_is_explicitly_unavailable_and_admin_only(environment):  # noqa: F811
    client, path, app = environment
    before = path.read_bytes()
    history = client.get(f"{URL}/legacy/versions")
    assert history.status_code == 200
    assert history.json()["available"] is False
    assert history.json()["items"] == []
    assert client.get(f"{URL}/missing/versions").status_code == 404
    app.dependency_overrides[require_actor] = lambda: actor("ANALYST")
    assert client.get(f"{URL}/legacy/versions").status_code == 403
    assert path.read_bytes() == before


def test_history_deduplicates_one_entry_and_skips_invalid_versions(
    environment, tmp_path,  # noqa: F811
):
    client, path, app = environment
    engine = create_engine(f"sqlite:///{tmp_path / 'knowledge-history.db'}")
    try:
        for table in (*TABLES, *KNOWLEDGE_TABLES):
            table.create(engine)
        repo = DatabaseConfigRepository(engine)
        doc = json.loads(path.read_text())
        entry, other = doc["entries"]
        entry["report_layout"] = {"internal": "旧布局"}
        head = import_knowledge(repo, json.dumps(doc), actor="fixture")
        app.state.shared_configuration_repository = repo
        app.state.settings.business_configuration_storage = "database"

        def publish(data, *, valid=True):
            nonlocal head
            head = repo.publish(
                KNOWLEDGE_RESOURCE, json.dumps(data), expected_revision=head.revision,
                actor="test", projection=project_knowledge if valid else None,
            )

        other["text"] = "不应返回的其他内容"
        publish(doc)
        publish({"entries": [{"id": "legacy"}]}, valid=False)
        entry.update(text="修改后的方案", batch_query_enabled=True, metric_codes=["A"])
        publish(doc)
        entry["query_policy"] = {"core_metric_codes": ["A"]}
        publish(doc)
        current = client.get(URL).json()
        result = client.get(f"{URL}/legacy/versions")
        assert result.status_code == 200, result.text
        history = result.json()
        assert history["available"] is True
        assert history["revision"] == current["revision"]
        assert history["skipped"] == 1
        assert [v["version_number"] for v in history["items"]] == [4, 2]
        assert history["items"][0]["item"]["batch_query_enabled"] is True
        assert "query_policy" not in history["items"][0]["item"]
        assert "report_layout" not in result.text
        assert other["text"] not in result.text
        assert client.get(URL).json() == current
        assert repo.read(KNOWLEDGE_RESOURCE).id == head.id
    finally:
        engine.dispose()
