"""Крошечный статический сервер для локального запуска игры.

Запуск:  python serve.py
Затем открыть http://localhost:5173
"""

import http.server
import os
import socketserver

PORT = int(os.environ.get("PORT", "5173"))
ROOT = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_POST(self):
        # Отладочный приём скриншотов из игры (только для локальной проверки).
        from urllib.parse import urlparse, parse_qs
        url = urlparse(self.path)
        if url.path != "/__shot":
            self.send_error(404)
            return
        n = parse_qs(url.query).get("n", [""])[0]
        if not n.isdigit():
            n = ""
        import base64
        length = int(self.headers.get("Content-Length", "0"))
        data = self.rfile.read(length).decode("ascii")
        if "," in data:
            data = data.split(",", 1)[1]
        with open(os.path.join(ROOT, f"_shot{n}.jpg"), "wb") as f:
            f.write(base64.b64decode(data))
        self.send_response(204)
        self.end_headers()


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True


if __name__ == "__main__":
    with Server(("127.0.0.1", PORT), Handler) as httpd:
        print(f"Северная тропа: http://localhost:{PORT}")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
