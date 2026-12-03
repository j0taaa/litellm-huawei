"""Local synthetic MaaS endpoint for the isolated regression stack."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import json
import time
import uuid

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(Path("/mock/catalog.json").read_bytes())

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        cached = 0 if "uncached" in str(request.get("messages", [])) else 500
        usage = {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100,
                 "prompt_tokens_details": {"cached_tokens": cached}}
        base = {"id": "chatcmpl-" + uuid.uuid4().hex, "created": int(time.time()), "model": request["model"]}
        self.send_response(200)
        if request.get("stream"):
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for choices, extra in [
                ([{"delta": {"role": "assistant", "content": "Hello"}, "finish_reason": None, "index": 0}], {}),
                ([{"delta": {}, "finish_reason": "stop", "index": 0}], {}),
                ([], {"usage": usage}),
            ]:
                item = {**base, "object": "chat.completion.chunk", "choices": choices, **extra}
                self.wfile.write(b"data: " + json.dumps(item).encode() + b"\n\n")
            self.wfile.write(b"data: [DONE]\n\n")
        else:
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({**base, "object": "chat.completion", "usage": usage,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": "Hello"}, "finish_reason": "stop"}]}).encode())
if __name__ == "__main__":
    ThreadingHTTPServer(("", 8080), Handler).serve_forever()
