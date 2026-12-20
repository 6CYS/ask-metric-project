"""在指定的联调环境运行。避免在命令行、日志中输出用户凭据和问答内容。"""

import argparse
import os
import re

import httpx
from httpx_sse import connect_sse


def required(key: str) -> str:
    value = os.getenv(key, "").strip()
    if not value:
        raise SystemExit(f"请配置 {key}")
    return value


def check_chat(client: httpx.Client) -> None:
    client.headers.update(
        {
            "AccessKey": required("COCKPIT_ACCESS_KEY"),
            "Authorization": "Bearer " + required("SCENE_USER_TOKEN"),
        }
    )
    body = {"messages": [{"role": "user", "content": required("SCENE_SMOKE_QUESTION")}]}
    answer = ""
    cid = ""
    with connect_sse(client, "POST", "cockpit/api/chat", json=body) as stream:
        stream.response.raise_for_status()
        for event in stream.iter_sse():
            data = event.json()
            if data["type"] == "delta" and not cid:
                answer += data["content"]
            elif data["type"] == "done" and not cid:
                cid = data["conversationId"]
            else:
                raise SystemExit("未取得预期的首轮回答事件")
    if not answer.strip() or not re.fullmatch("conv_[a-f0-9]{32}", cid):
        raise SystemExit("回答或会话编号缺失")
    detail = client.get(f"cockpit/api/sessions/{cid}").raise_for_status().json()["data"]
    if detail["id"] != cid or not detail["messages"]:
        raise SystemExit("未正确回读会话")
    last = detail["messages"][-1]
    if last["role"] != "assistant" or last["content"] != answer:
        raise SystemExit("历史与实际交付文本不一致")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["api", "gateway", "chat"])
    mode = parser.parse_args().mode
    if mode == "api":
        base = os.getenv("SCENE_LOCAL_URL", "http://127.0.0.1:8030")
    else:
        base = required("SCENE_GATEWAY_URL")
    with httpx.Client(base_url=base, trust_env=False, timeout=190) as client:
        if mode == "chat":
            check_chat(client)
        else:
            result = client.get("health/ready", timeout=10).raise_for_status().json()
            if result != {"status": "ready"}:
                raise SystemExit("场景服务尚未就绪")
    print(f"{mode} 检查通过")


if __name__ == "__main__":
    try:
        main()
    except (httpx.HTTPError, KeyError, ValueError, TypeError) as exc:
        raise SystemExit(f"联调未通过（{type(exc).__name__}）") from None
