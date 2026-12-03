import importlib.util
from pathlib import Path

import pytest


spec = importlib.util.spec_from_file_location(
    "existing_discover", Path(__file__).resolve().parents[1] / "scripts/existing-discover.py"
)
discover = importlib.util.module_from_spec(spec)
spec.loader.exec_module(discover)


@pytest.fixture
def proxy():
    return {
        "Name": "/compose-litellm-1",
        "Args": ["--config", "/app/config.yaml", "--port=4200"],
        "Config": {"Env": [
            "DATABASE_URL=postgresql://litellm:fixture@database:5432/litellm",
            "LITELLM_MASTER_KEY=fixture-key",
            "PROXY_BASE_URL=https://gateway.example.test/",
            "STORE_MODEL_IN_DB=True",
        ]},
        "HostConfig": {"NetworkMode": "application"},
        "NetworkSettings": {
            "Networks": {"ingress": {}, "application": {}},
            "Ports": {"4200/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8080"}]},
        },
    }


def test_discovers_db_network_and_container_port(proxy):
    hosts = {"ingress": {"caddy"}, "application": {"database"}}
    assert discover.connection_defaults(proxy, "", "", hosts.__getitem__) == (
        "compose-litellm-1",
        "application",
        "http://compose-litellm-1:4200",
        "fixture-key",
        "postgresql://litellm:fixture@database:5432/litellm",
        "https://gateway.example.test/ui/",
        "True",
    )


def test_explicit_network_and_db_override(proxy):
    result = discover.connection_defaults(proxy, "postgresql://other.example.test/db", "ingress", None)
    assert result[1] == "ingress"
    assert result[4] == "postgresql://other.example.test/db"
    with pytest.raises(ValueError):
        discover.select_network(proxy, "", "unknown", None)


def test_default_bridge_uses_published_port(proxy):
    proxy["NetworkSettings"]["Networks"] = {"bridge": {}}
    assert discover.connection_defaults(proxy, "", "", None)[1:3] == ("host", "http://127.0.0.1:8080")
    proxy["NetworkSettings"]["Ports"] = None
    assert discover.connection_defaults(proxy, "", "", None)[2] == ""


def test_host_network_uses_the_proxy_port(proxy):
    proxy["HostConfig"]["NetworkMode"] = "host"
    proxy["NetworkSettings"]["Networks"] = {"host": {}}
    assert discover.connection_defaults(proxy, "", "", None)[1:3] == ("host", "http://127.0.0.1:4200")
