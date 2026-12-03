"""Install the Huawei request hooks against the pinned LiteLLM proxy image."""

from pathlib import Path
from shutil import copyfile
from sysconfig import get_path


def insert_after(path, anchor, insertion):
    source = path.read_text()
    if source.count(anchor) != 1:
        raise RuntimeError(f"Expected exactly one Huawei request hook anchor in {path.name}")
    path.write_text(source.replace(anchor, anchor + "\n" + insertion))


site_packages = Path(get_path("purelib"))
proxy = site_packages / "litellm" / "proxy"
copyfile("/tmp/huawei_proxy_transport.py", site_packages / "huawei_proxy_transport.py")
insert_after(
    proxy / "proxy_server.py",
    "app.add_middleware(GZipBufferedResponseMiddleware)",
    "from huawei_proxy_transport import HuaweiProxyTransport\napp.add_middleware(HuaweiProxyTransport)",
)
insert_after(
    proxy / "litellm_pre_call_utils.py",
    "    data.update(_normalized_metadata_by_field)",
    "    from huawei_proxy_transport import strip_reserved_metadata\n"
    "    for _client_bucket in _normalized_metadata_by_field.values():\n"
    "        strip_reserved_metadata(_client_bucket)",
)
