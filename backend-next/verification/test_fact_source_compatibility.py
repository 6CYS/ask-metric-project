"""按生产表的 15 列结构回放查询。机构和指标已脱敏，冲突样本仅用于隔离回归。"""

import pytest
from sqlalchemy import create_engine
from sqlglot import parse_one

from ask_metric.application.result_processing import process_query_result
from ask_metric.core.config import Settings
from ask_metric.domain.query_execution import QueryPlanner
from ask_metric.domain.semantics import LogicalDSL
from ask_metric.infrastructure.query.inceptor import InceptorDataSourceAdapter
from ask_metric.infrastructure.query.sql_builder import sql_builder_from_settings
from test_query_defaults import run_result


DAY = "2026-01-31"
RANK_METRIC = "TEST_FORMAL_RANK"
DIRECT = {"sit_fact_increment_field": None, "sit_batch_order": None}


@pytest.fixture
def database():
    engine = create_engine("sqlite://")
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE TABLE source_daily (etl_md5 TEXT, sys_tm TEXT, data_dt DATE, "
                "corpt_no TEXT, org_no TEXT, org_nm TEXT, org_hier_code TEXT, sprr_org_no TEXT, "
                "indcr_no TEXT, indcr_nm TEXT, indcvl TEXT, etl_job TEXT, etl_date DATE, "
                "orig_indcr_nm TEXT, orig_indcr_no TEXT)"
            )
        yield engine
    finally:
        engine.dispose()


def insert_daily(engine, rows):
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "INSERT INTO source_daily (data_dt, indcr_no, org_no, indcvl) VALUES (?, ?, ?, ?)",
            [(DAY, RANK_METRIC, org, value) for org, value in rows],
        )


def plan_for(shape="metric_value", *, orgs=("subject",), ops=(), options=None):
    dsl = LogicalDSL.model_validate({
        "task": "metric_query", "metrics": [RANK_METRIC], "orgs": list(orgs),
        "time": {"start": DAY, "end": DAY}, "ops": list(ops), "options": options or {},
    })
    return QueryPlanner(dialect="inceptor").build(dsl, shape, ordinal_metric_codes=[RANK_METRIC])


def query(engine, plan, *, table="source_daily", **config):
    settings = Settings(
        _env_file=None, query_database_dialect="inceptor", sit_sql_dialect="hive",
        sit_fact_table=table, **config,
    )
    builder = sql_builder_from_settings(settings)
    # SQLite 执行同一份查询树，仅转换 CAST、RLIKE 等方言写法。
    sql = parse_one(builder.build(plan), read=builder.output_dialect).sql(dialect="sqlite")
    return InceptorDataSourceAdapter(engine).execute_readonly(
        sql=sql, parameters=plan.parameters
    ).rows


def test_reported_rank_and_absent_comparison_date(database):
    insert_daily(database, [("subject", "29"), ("outside_scope", "1")])
    plan = plan_for("metric_period_compare", ops=[{"type": "period_compare", "method": "custom"}],
                    options={"base_date": "2025-01-31"})
    rows = query(database, plan, **DIRECT)
    assert [(row["org_code"], row["period"], row["metric_value"], row["metric_increment"])
            for row in rows] == [("subject", "current", 29, None)]
    [comparison], _ = process_query_result(plan, rows)
    assert comparison["status"] == "base_missing"
    assert comparison["base_value"] is comparison["difference"] is comparison["change_rate"] is None


@pytest.mark.parametrize(("raw_values", "expected"), [
    (["29", "29.00"], [(29, 0)]),
    (["0"], [(0, 0)]),
    ([None, "", "-999.999", "无效"], []),
])
def test_daily_values_are_deduplicated_after_numeric_cleaning(database, raw_values, expected):
    insert_daily(database, [("subject", value) for value in raw_values])
    rows = query(database, plan_for(), **DIRECT)
    assert [(row["metric_value"], row["fact_conflict"]) for row in rows] == expected


@pytest.mark.parametrize("second_value", ["30", None, "", "-999.999", "无效"])
def test_conflicting_daily_values_do_not_reach_answer(database, second_value):
    insert_daily(database, [("subject", "29"), ("subject", second_value)])
    plan = plan_for()
    rows = query(database, plan, **DIRECT)
    assert len(rows) == 1 and rows[0]["fact_conflict"]
    result = run_result(rows, plan=plan)
    assert not result.rows and not result.facts
    assert result.evidence["data_conflict_notices"]


def test_conflict_outside_top_n_prevents_reporting_unverified_ranking(database):
    insert_daily(database, [("subject", "1"), ("peer", "29"), ("peer", None)])
    plan = plan_for("metric_ranking", orgs=["subject", "peer"],
                    ops=[{"type": "ranking", "order": "desc", "top_n": 1}])
    rows = query(database, plan, **DIRECT)
    assert [(row["org_code"], row["rank_data_conflict"]) for row in rows] == [("subject", 1)]
    result = run_result(rows, plan=plan)
    assert not result.rows and not result.facts
    assert result.evidence["ranking"][0]["data_conflict"]


@pytest.mark.parametrize(("with_increment", "with_batch", "expected_increment"), [
    (True, False, 3),
    (False, True, None),
    (True, True, 3),
])
def test_optional_columns_and_legacy_defaults(database, with_increment, with_batch,
                                             expected_increment):
    config = {}
    with database.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE legacy_facts AS SELECT * FROM source_daily")
        if with_increment:
            connection.exec_driver_sql("ALTER TABLE legacy_facts ADD COLUMN indcvl_incrrng TEXT")
        else:
            config["sit_fact_increment_field"] = None
        if with_batch:
            connection.exec_driver_sql("ALTER TABLE legacy_facts ADD COLUMN btch_seq_no INTEGER")
            connection.exec_driver_sql(
                "INSERT INTO legacy_facts (data_dt, indcr_no, org_no, indcvl, etl_date, "
                "btch_seq_no) VALUES (?, ?, 'subject', ?, ?, ?)",
                [(DAY, RANK_METRIC, "99", "2026-10-01", 9),
                 (DAY, RANK_METRIC, "19", "2026-11-16", 1),
                 (DAY, RANK_METRIC, "29", "2026-11-16", 2)],
            )
        else:
            config["sit_batch_order"] = None
            connection.exec_driver_sql(
                "INSERT INTO legacy_facts (data_dt, indcr_no, org_no, indcvl) "
                "VALUES (?, ?, 'subject', '29')", (DAY, RANK_METRIC),
            )
        if with_increment:
            connection.exec_driver_sql(
                "UPDATE legacy_facts SET indcvl_incrrng = CASE WHEN indcvl = '29' "
                "THEN '3' ELSE '8' END"
            )
    rows = query(database, plan_for(), table="legacy_facts", **config)
    assert [(row["metric_value"], row["metric_increment"], row["fact_conflict"])
            for row in rows] == [(29, expected_increment, 0)]
