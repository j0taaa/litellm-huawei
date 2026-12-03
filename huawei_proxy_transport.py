"""Keep helper credentials inside the local proxy process."""

import hashlib
import hmac
from contextvars import ContextVar
from secrets import token_urlsafe
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

_HELPER_HEADER = b"x-huawei-local-helper"
_HELPER_SECRET = token_urlsafe(32).encode("ascii")
_KEY_HEADERS = {b"authorization", b"x-litellm-api-key", b"api-key", b"x-api-key"}
_request_auth = ContextVar("huawei_request_auth", default=((), False))


class HuaweiProxyTransport:
    def __init__(self, app):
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
