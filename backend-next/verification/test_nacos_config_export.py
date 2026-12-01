from pathlib import Path
from secrets import token_bytes

from ask_metric.core.config_crypto import decrypt_config_value
from ask_metric.infrastructure.config_center.bootstrap import validate_sensitive_fields
from ask_metric.infrastructure.config_center.exporter import export_configs
from ask_metric.infrastructure.config_center.nacos import (
    MODEL_DATA_ID,
    SECURITY_DATA_ID,
    decode_document,
)


def test_exported_model_references_satisfy_the_runtime_encryption_contract(tmp_path):
    resources = Path(__file__).resolve().parents[1] / "config"
    key = token_bytes(16)
    key_file = tmp_path / "key"
    key_file.write_text(key.hex())
    address = "https://model.example.invalid"
    env = tmp_path / "backend.env"
    env.write_text(
        f"ASK_METRIC_CONFIG_SM4_KEY_FILE={key_file}\n"
        "APP_ENV=test\nAPP_DATABASE_URL=sqlite:///app\nQUERY_DATABASE_URL=sqlite:///query\n"
        "JWT_SECRET=test\nSM2_PRIVATE_KEY=test\nMODEL_CHAT_API_KEY=test\n"
        f"MODEL_CHAT_BASE_URL={address}\n"
    )
    output = tmp_path / "export"
    export_configs(env, resources, output)
    security = decode_document((output / SECURITY_DATA_ID).read_text(), SECURITY_DATA_ID)
    model = decode_document((output / MODEL_DATA_ID).read_text(), MODEL_DATA_ID)
    validate_sensitive_fields(security, model, key)
    assert decrypt_config_value(security["model_chat_base_url"], key) == address
