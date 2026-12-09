import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.application.result_enrichment import CatalogResultEnricher
from ask_metric.infrastructure.db.models import MetricSynonym, MetricTerm
from ask_metric.infrastructure.semantic.catalogs import SqlAlchemyMetricCatalogRepository


@pytest.mark.parametrize("has_unit_column", [True, False])
def test_catalog_provides_percentage_unit_for_source_rules_only(tmp_path, has_unit_column):
    engine = create_engine(f"sqlite:///{tmp_path / 'catalog.db'}")
    MetricTerm.__table__.create(engine)
    MetricSynonym.__table__.create(engine)
    with engine.begin() as connection:
        connection.execute(MetricTerm.__table__.insert(), [
            {"metric_code": code, "metric_name": code, "unit": unit}
            for code, unit in [("rate", "%"), ("share", "％"), ("amount", "元"), ("rank", "名")]
        ])
        if not has_unit_column:
            connection.exec_driver_sql("ALTER TABLE metric_terms DROP COLUMN unit")
    with engine.begin() as connection:
        connection.exec_driver_sql("UPDATE metric_terms SET enabled=0 WHERE metric_code='rank'")
    with Session(engine) as session:
        repository = SqlAlchemyMetricCatalogRepository(session)
        full = repository.list_enabled(refresh=True)
        selected = repository.list_enabled_matching(codes=[item.code for item in full], names=[])
        assert repository.list_disabled()[0].unit == ("名" if has_unit_column else None)
        for items in (full, selected):
            assert {item.code: item.catalog_percent_unit for item in items} == {
                "rate": "%" if has_unit_column else None,
                "share": "％" if has_unit_column else None,
                "amount": None,
            }
            for item in items:
                assert "catalog_percent_unit" not in item.model_dump()
            semantics = MetricSemantics(items, secret="test", actor_id="test", topics={},
                                        fact_percent_rule=("ads_report.sil_ai_cnnctr", "ratio"))
            expected_encoding = "ratio" if has_unit_column else None
            assert semantics.descriptor("rate")["value_encoding"] == expected_encoding
            assert semantics.descriptor("amount")["value_encoding"] is None
    rows = CatalogResultEnricher(lambda: Session(engine)).enrich([
        {"metric_code": "amount", "unit": "亿元", "value_encoding": "ratio"},
    ])
    assert rows[0]["unit"] == ("元" if has_unit_column else None)
    assert "value_encoding" not in rows[0]
