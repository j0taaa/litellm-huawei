"""Emit selected connection defaults as NUL-separated fields for the installer."""

import json
import os
import re
import subprocess
import sys
from urllib.parse import urlsplit


def docker_json(*args):
    command = ["docker", "--host", "unix:///var/run/docker.sock", *args]
    return subprocess.run(
        command, check=True, capture_output=True, text=True,
        env={"PATH": os.environ["PATH"], "HOME": "/root"},
    ).stdout


def candidates():
    for line in docker_json("ps", "--format", "{{json .}}").splitlines():
        row = json.loads(line)
        image = re.search(r"(?:^|/)(?:litellm|litellm-huawei-litellm)(?:[:@]|$)", row["Image"])
        name = re.search(r"(?:^|[-_])litellm(?:[-_][0-9]+)?$", row["Names"])
        if image or name:
            yield row["Names"]


def host_from_url(value):
    try:
        return urlsplit(value).hostname or ""
    except ValueError:
        return ""


def select_network(container, database_url, preferred, members):
    networks = container["NetworkSettings"]["Networks"]
    if preferred:
        if preferred not in networks:
            raise ValueError("LITELLM_NETWORK is not attached to the selected proxy.")
        return preferred
    if "host" in networks:
        return "host"
    custom = [name for name in networks if name not in {"bridge", "none"}]
    db_host = host_from_url(database_url)
    for name in custom:
        if db_host and db_host in members(name):
            return name
    # Use a stable Compose name or alias when the database has external DNS.
    if custom:
        return custom[0]
    return "host" if "bridge" in networks else ""


def network_members(network):
    output = docker_json("network", "inspect", "--format", "{{json .Containers}}", network)
    containers = json.loads(output) or {}
    if not containers:
        return set()
    hosts = set()
    fmt = "{{json .NetworkSettings.Networks}}"
    for line in docker_json("inspect", "--format", fmt, *containers.keys()).splitlines():
        endpoint = json.loads(line).get(network) or {}
        hosts.update(endpoint.get("DNSNames") or endpoint.get("Aliases") or [])
        if endpoint.get("IPAddress"):
            hosts.add(endpoint["IPAddress"])
    return hosts


def connection_defaults(container, database_url, preferred, members):
    env = dict(entry.split("=", 1) for entry in container["Config"]["Env"] if "=" in entry)
    database_url = database_url or env.get("DATABASE_URL", "")
    network = select_network(container, database_url, preferred, members)
    name = container["Name"].lstrip("/")
    args = container.get("Args") or []
    port = next((arg.split("=", 1)[1] for arg in args if arg.startswith("--port=")), "")
    if "--port" in args and args.index("--port") + 1 < len(args):
        port = args[args.index("--port") + 1]
    port = port or env.get("PORT") or "4000"
    ports = (container["NetworkSettings"].get("Ports") or {}).get(f"{port}/tcp") or []
    if network == "host":
        if container["HostConfig"]["NetworkMode"] == "host":
            base = f"http://127.0.0.1:{port}"
        elif ports:
            binding = next((item for item in ports if ":" not in item["HostIp"]), ports[0])
            ip = binding["HostIp"]
            if ip in {"", "0.0.0.0", "::"}:
                ip = "127.0.0.1"
            if ":" in ip:
                ip = f"[{ip}]"
            base = f"http://{ip}:{binding['HostPort']}"
        else:
            base = ""
    else:
        base = f"http://{name}:{port}" if network else ""
    ui_url = env.get("LITELLM_UI_URL") or env.get("PROXY_BASE_URL", "").rstrip("/")
    if ui_url and not env.get("LITELLM_UI_URL"):
        ui_url += "/ui/"
    return name, network, base, env.get("LITELLM_MASTER_KEY", ""), database_url, ui_url, env.get("STORE_MODEL_IN_DB", "")


def main():
    selected, preferred = sys.argv[1:3]
    if not selected:
        print("\n".join(candidates()))
        return
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", selected):
        raise ValueError("Invalid LiteLLM container name.")
    container, = json.loads(docker_json("inspect", "--type=container", selected))
    if not container["State"]["Running"]:
        raise ValueError("The selected LiteLLM container is stopped.")
    fields = connection_defaults(container, os.environ.get("UI_DATABASE_URL", ""), preferred, network_members)
    sys.stdout.buffer.write(("\0".join(fields) + "\0").encode())


if __name__ == "__main__":
    try:
        main()
    except ValueError:
        sys.exit("Could not resolve Docker connection defaults. Check LITELLM_CONTAINER and LITELLM_NETWORK.")
    except subprocess.CalledProcessError:
        sys.exit("Could not inspect the selected Docker container or network.")
