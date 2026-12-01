from pathlib import Path
from secrets import token_bytes
from types import SimpleNamespace

from ask_metric.core.config_crypto import decrypt_config_value
from ask_metric.infrastructure.config_center.bootstrap import (
    CenterSettings,
    merge_business_documents,
    validate_sensitive_fields,
)
from ask_metric.infrastructure.config_center.exporter import export_configs
from ask_metric.infrastructure.config_center.nacos import (
    DATASOURCE_DATA_ID,
    MODEL_DATA_ID,
    RUNTIME_DATA_ID,
    SECURITY_DATA_ID,
    decode_document,
)


def test_exported_security_document_roundtrips_credentials_and_sso_mapping(tmp_path, monkeypatch):
    resources = Path(__file__).resolve().parents[1] / "config"
    key = token_bytes(16)
    key_file = tmp_path / "key"
    key_file.write_text(key.hex())
    monkeypatch.setenv("ASK_METRIC_CONFIG_SM4_KEY_FILE", str(key_file))
    address = "https://model.example.invalid"
    env = tmp_path / "backend.env"
    env.write_text(
        f"ASK_METRIC_CONFIG_SM4_KEY_FILE={key_file}\n"
        "APP_ENV=test\nAPP_DATABASE_URL=sqlite:///app\nQUERY_DATABASE_URL=sqlite:///query\n"
        "JWT_SECRET=test\nSM2_PRIVATE_KEY=test\nMODEL_CHAT_API_KEY=test\n"
        f"MODEL_CHAT_BASE_URL={address}\n"
        'SSO_ORG_CODE_MAPPING={"001":"010"}\n'
    )
    output = tmp_path / "export"
    export_configs(env, resources, output)

    def read_document(data_id):
        return decode_document((output / data_id).read_text(), data_id)

    security = read_document(SECURITY_DATA_ID)
    assert "sso_org_code_mapping" in security
    assert all("sso_org_code_mapping" not in read_document(doc)
               for doc in (RUNTIME_DATA_ID, DATASOURCE_DATA_ID))
    model = read_document(MODEL_DATA_ID)
    validate_sensitive_fields(security, model, key)
    assert decrypt_config_value(security["model_chat_base_url"], key) == address
    values = merge_business_documents(SimpleNamespace(read_json=read_document), model)
    assert CenterSettings(**values).sso_org_code_mapping == {"001": "010"}
