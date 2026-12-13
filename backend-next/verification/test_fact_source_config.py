from functools import partial

import httpx
import pytest
from pydantic import ValidationError

from ask_metric.core.config import Settings
from ask_metric.core.config_crypto import encrypt_config_value
from ask_metric.infrastructure.config_center import bootstrap
from ask_metric.infrastructure.config_center.nacos import (
    DATASOURCE_DATA_ID,
    RUNTIME_DATA_ID,
    SECURITY_DATA_ID,
    NacosConfigStore,
)


@pytest.mark.parametrize(
    ("config", "increment", "order"),
    [
        ("", "indcvl_incrrng", "etl_date DESC, btch_seq_no DESC"),
        ("SIT_FACT_INCREMENT_FIELD=\n", None, "etl_date DESC, btch_seq_no DESC"),
        ("SIT_BATCH_ORDER=\n", "indcvl_incrrng", None),
        ("SIT_FACT_INCREMENT_FIELD=\nSIT_BATCH_ORDER=\n", None, None),
    ],
)
def test_optional_fact_columns_follow_backend_env(monkeypatch, tmp_path, config, increment, order):
    monkeypatch.delenv("SIT_FACT_INCREMENT_FIELD", raising=False)
    monkeypatch.delenv("SIT_BATCH_ORDER", raising=False)
    env_file = tmp_path / "backend.env"
    env_file.write_text(config, encoding="utf-8")

    settings = Settings(_env_file=env_file)

    assert settings.sit_fact_increment_field == increment
    assert settings.sit_batch_order == order


@pytest.mark.parametrize(
    ("dialect", "table", "column", "expected"),
    [
        ("inceptor", "ads_report.sil_ai_cnnctr", "indcvl", ("ads_report.sil_ai_cnnctr", "ratio")),
        ("inceptor", "ads_lake.sil_ai_cnnctr", "indcvl", None),
        ("inceptor", "ads_report.sil_ai_cnnctr", "other_value", None),
        ("mysql", "ads_report.sil_ai_cnnctr", "indcvl", None),
    ],
)
def test_fact_percent_rule_follows_the_queried_value_column(dialect, table, column, expected):
    settings = Settings(
        _env_file=None,
        query_database_dialect=dialect,
        sit_fact_table=table,
        sit_fact_value_field=column,
        sit_fact_percent_encoding={"ads_report.sil_ai_cnnctr": "ratio"},
    )
    assert settings.fact_percent_rule == expected


def test_fact_percent_encoding_is_unknown_without_a_source_rule(monkeypatch):
    monkeypatch.delenv("SIT_FACT_PERCENT_ENCODING", raising=False)
    settings = Settings(_env_file=None, query_database_dialect="inceptor",
                        sit_fact_table="ads_report.sil_ai_cnnctr")
    assert settings.fact_percent_rule is None


def test_fact_percent_rule_can_be_overridden_in_backend_env(tmp_path, monkeypatch):
    monkeypatch.delenv("SIT_FACT_PERCENT_ENCODING", raising=False)
    env_file = tmp_path / "backend.env"
    env_file.write_text('SIT_FACT_PERCENT_ENCODING={"local.metric_facts":"percent"}\n')
    settings = Settings(_env_file=env_file, query_database_dialect="inceptor",
                        sit_fact_table="local.metric_facts")
    assert settings.fact_percent_rule == ("local.metric_facts", "percent")


def test_nacos_null_values_disable_fact_columns_until_keys_are_removed(monkeypatch, tmp_path):
    key = b"0123456789abcdef"
    key_file = tmp_path / "sm4.key"
    key_file.write_text(key.hex(), encoding="utf-8")
    monkeypatch.setenv("ASK_METRIC_CONFIG_SM4_KEY_FILE", str(key_file))
    monkeypatch.setenv("NACOS_CONFIG_ENABLED", "true")
    monkeypatch.setenv("NACOS_SERVER_ADDR", "http://nacos.example.invalid")
    monkeypatch.setenv("NACOS_USERNAME", "")
    monkeypatch.setenv("NACOS_PASSWORD", "")
    monkeypatch.setenv("BUSINESS_CONFIGURATION_STORAGE", "database")
    monkeypatch.setenv("MODEL_CONFIGURATION_STORAGE", "inherit")
    monkeypatch.setenv("SIT_FACT_TABLE", "local.metric_facts")
    monkeypatch.setenv("SIT_FACT_INCREMENT_FIELD", "old_increment_column")
    monkeypatch.setenv("SIT_BATCH_ORDER", "etl_date ASC, btch_seq_no ASC")
    baseline = f"app_database_url: '{encrypt_config_value('sqlite://', key)}'\n"
    new_fact_config = (
        "sit_fact_table: ads_report.sil_ai_cnnctr\n"
        "query_database_dialect: inceptor\n"
        "sit_fact_percent_encoding:\n  ads_report.sil_ai_cnnctr: percent\n"
        "sit_fact_increment_field: null\n"
        "sit_batch_order: null\n"
    )
    documents = {
        RUNTIME_DATA_ID: "app_env: test\n",
        DATASOURCE_DATA_ID: baseline + new_fact_config,
        SECURITY_DATA_ID: "{}\n",
    }

    def respond(request):
        content = documents[request.url.params["dataId"]]
        return httpx.Response(200, json={"code": 0, "data": {"content": content}})

    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(
        bootstrap, "NacosConfigStore", partial(NacosConfigStore, transport=transport)
    )

    settings = bootstrap.load_settings(validate_business_configuration=False)
    assert settings.sit_fact_table == "ads_report.sil_ai_cnnctr"
    assert settings.fact_percent_rule == ("ads_report.sil_ai_cnnctr", "percent")
    assert settings.sit_fact_increment_field is None
    assert settings.sit_batch_order is None

    documents[DATASOURCE_DATA_ID] = baseline
    restored = bootstrap.load_settings(validate_business_configuration=False)
    assert restored.sit_fact_table == "ads_lake.adm_rmt_pub_gnrl_drv_indcr_tab"
    assert restored.fact_percent_rule is None
    assert restored.sit_fact_increment_field == "indcvl_incrrng"
    assert restored.sit_batch_order == "etl_date DESC, btch_seq_no DESC"


@pytest.mark.parametrize(
    ("field", "value", "message"),
    [
        ("sit_fact_increment_field", "f.increment", "SQL identifiers"),
        ("sit_fact_value_field", "", "SQL identifiers"),
        ("sit_batch_order", "etl_date DESC", "two safe field/direction pairs"),
        ("sit_batch_order", "data_dt DESC, btch_seq_no DESC", "must match snapshot"),
    ],
)
def test_explicit_fact_fields_still_require_valid_identifiers_and_order(field, value, message):
    with pytest.raises(ValidationError, match=message):
        Settings(_env_file=None, **{field: value})
