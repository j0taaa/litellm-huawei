"""Keep helper credentials inside the local proxy process."""

import hashlib
import hmac
import os
from contextvars import ContextVar
from secrets import token_bytes
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

_HELPER_HEADER = b"x-huawei-local-helper"
_PROCESS_SECRET = token_bytes(32)


def proxy_secret(purpose):
    salt = os.environ.get("LITELLM_SALT_KEY")
    source = salt.encode("utf-8") if salt else _PROCESS_SECRET
    return hmac.digest(source, ("huawei-litellm/" + purpose).encode("ascii"), "sha256")


_HELPER_SECRET = proxy_secret("local-helper").hex().encode("ascii")
stream_pricer = None


def price_stream_response(result, details, start_time):
    if stream_pricer is not None:
        stream_pricer(result, details, start_time)


def proxy_metadata(data):
    field = "litellm_metadata" if isinstance(data.get("litellm_metadata"), dict) else "metadata"
    if not isinstance(data.get(field), dict):
        data[field] = {}
    return data[field]

_KEY_HEADERS = {b"authorization", b"x-litellm-api-key", b"api-key", b"x-api-key"}
_request_auth = ContextVar("huawei_request_auth", default=((), False))


class HuaweiProxyTransport:
    def __init__(self, app):
        if not os.environ.get("LITELLM_SALT_KEY"):
            raise RuntimeError("LITELLM_SALT_KEY is required for Huawei proxy workers")
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = scope["headers"]
        helper_headers = [value for name, value in headers if name == _HELPER_HEADER]
        internal = len(helper_headers) == 1 and hmac.compare_digest(helper_headers[0], _HELPER_SECRET)
        credentials = tuple(value.decode("latin-1") for name, value in headers if name in _KEY_HEADERS)
        if helper_headers:
            scope = {**scope, "headers": [(name, value) for name, value in headers if name != _HELPER_HEADER]}
        token = _request_auth.set((credentials, internal))
        try:
            await self.app(scope, receive, send)
        finally:
            _request_auth.reset(token)


def is_internal_helper():
    return _request_auth.get()[1]


def authenticated_bearer(identity):
    """Match a request credential against the identity already validated by LiteLLM."""
    if not isinstance(identity, str) or not identity.isascii():
        return None
    for header in _request_auth.get()[0]:
        prefix, _, value = header.partition(" ")
        credential = value if prefix.lower() == "bearer" else header
        if credential and credential.isascii():
            token_hash = hashlib.sha256(credential.encode("ascii")).hexdigest()
            if hmac.compare_digest(token_hash, identity):
                return credential
    return None


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, "Unexpected local helper redirect", headers, fp)


_LOCAL_OPENER = build_opener(ProxyHandler({}), _NoRedirect())


def open_helper_request(request, *, timeout):
    url = urlsplit(request.full_url)
    if url.scheme != "http" or url.netloc not in {"127.0.0.1:4000", "localhost:4000", "[::1]:4000"}:
        raise ValueError("helper URL must target the local LiteLLM listener")
    request.add_header(_HELPER_HEADER.decode("ascii"), _HELPER_SECRET.decode("ascii"))
    return _LOCAL_OPENER.open(request, timeout=timeout)


def strip_reserved_metadata(value):
    """Remove reserved fields from a client-supplied metadata tree."""
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            for name in list(item):
                if isinstance(name, str) and name.lower().startswith("huawei_"):
                    del item[name]
                else:
                    pending.append(item[name])
        elif isinstance(item, list):
            pending.extend(item)
