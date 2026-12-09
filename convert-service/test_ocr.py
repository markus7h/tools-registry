#!/usr/bin/env python3
"""Test des OCR-Fallbacks von pdf_to_text gegen einen Fake-OCR-Endpunkt.

Braucht poppler + weasyprint, laeuft deshalb im Container:
    docker exec -i tools-convert python - < convert-service/test_ocr.py
PDF: Seite 1 Text, Seite 2 Scan (200 ppi), Seite 3 Mini-Scan (~36 ppi).
Erwartet: nur Seite 2 geht an die OCR, Seite 3 wird mit Warnung uebersprungen.
"""
import base64, json, pathlib, struct, sys, tempfile, threading, zlib
from http.server import BaseHTTPRequestHandler, HTTPServer

sys.path.insert(0, "/app")
import server  # noqa: E402
import weasyprint  # noqa: E402


def png(w, h):  # weisses Graustufen-PNG, nur stdlib
    raw = b"".join(b"\x00" + b"\xff" * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


calls = []
auth = []


class FakeOCR(BaseHTTPRequestHandler):
    def do_POST(self):
        calls.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        auth.append(self.headers.get("Authorization"))
        out = json.dumps({"choices": [{"message": {"content": "```markdown\n# OCR-TEXT\n```"}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


srv = HTTPServer(("127.0.0.1", 0), FakeOCR)
threading.Thread(target=srv.serve_forever, daemon=True).start()
server.OCR_URL = f"http://127.0.0.1:{srv.server_port}/v1"
server.OCR_API_KEY = "test-token"

img = lambda b: "data:image/png;base64," + base64.b64encode(b).decode()
html = f"""<style>@page {{ size: A4; margin: 0 }} img {{ width: 210mm; height: 297mm; display: block }}
p {{ page-break-after: always; margin: 2cm }}</style>
<p>{"Digitaler Text mit Textebene. " * 10}</p>
<img src="{img(png(1654, 2339))}"><img src="{img(png(298, 421))}">"""
with tempfile.TemporaryDirectory() as d:
    pdf = pathlib.Path(d) / "t.pdf"
    weasyprint.HTML(string=html).write_pdf(pdf)
    data = pdf.read_bytes()
out, info = server.pdf_to_text(data, {})

pages = out.decode().split("\f")
print("Seiten:", [p[:40] for p in pages], info)
assert "Digitaler Text" in pages[0], "Textseite muss pdftotext-Text behalten"
assert pages[1] == "# OCR-TEXT", "Scan-Seite muss OCR-Text ohne ```-Rahmen tragen"
assert "OCR-TEXT" not in pages[2], "Mini-Scan darf nicht geOCRt werden"
assert info.get("X-OCR-Pages") == "2" and "Seite 3" in info.get("X-Warning", ""), info
assert len(calls) == 1 and calls[0]["chat_template_kwargs"] == {"enable_thinking": False}
assert auth == ["Bearer test-token"], "OCR-Aufruf muss das Bearer-Token aus OCR_API_KEY mitschicken"

out, info = server.pdf_to_text(data, {"ocr": ["off"]})
assert len(calls) == 1 and "OCR-TEXT" not in out.decode(), "ocr=off darf nichts an die OCR schicken"
print("OK")
