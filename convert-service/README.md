# convert-service (Teil B)

Zustandsloser Konvertier-Dienst: bündelt die schweren Helfer (Chromium, LibreOffice,
WeasyPrint, pandoc, poppler) in **einem** Container, damit die tools-registry-Clients nur `curl`
brauchen. Aufruf: rohe Datei im Request-Body → fertige Datei im Response-Body.

## Endpunkte

| Methode & Pfad | Body rein | Antwort | Query-Parameter |
|---|---|---|---|
| `GET /health` | – | `ok` | – |
| `POST /html_to_pdf` | HTML | PDF | `theme=none\|magic3`, `landscape=true\|false`, `wait_ms=<int>` |
| `POST /md_to_pdf` | Markdown | PDF | `design=collana\|magicM\|magic3` |
| `POST /docx_to_pdf` | .docx | PDF | – (Metadaten in `X-Converter`, `X-Warning`) |
| `POST /pdf_to_text` | PDF | Text (Seiten durch `\f` getrennt) | `layout=true\|false`, `ocr=auto\|force\|off` (OCR-Seiten in `X-OCR-Pages`, Probleme in `X-Warning`) |

Nicht-200 → Klartext-Fehler im Body. `theme=magic3` injiziert das magic3-Theme (hell, grüner
Akzent #388E3C) + setzt gängige dunkle Theme-Variablen hell; Mermaid wird per Headless-Chromium
gerendert (CDN-geladenes Mermaid braucht Internet im Container).

## Konfiguration (Env)

| Variable | Default | Wirkung |
|---|---|---|
| `PORT` / `HOST` | `3458` / `0.0.0.0` | Listen-Adresse |
| `CONVERT_TOKEN` | – | gesetzt → alle POSTs verlangen `Authorization: Bearer <token>` |
| `CONVERT_MAX_BODY` | `104857600` | Body-Limit in Bytes (100 MB) |
| `CONVERT_TIMEOUT` | `120` | Per-Request-Timeout in Sekunden |
| `CHROME_BIN` | `/usr/bin/chromium` | Chromium-Pfad |
| `OCR_URL` | – (Compose: `http://myai:8090/v1`) | OpenAI-kompatibler Endpunkt von OCRia-1; leer = kein OCR-Fallback |
| `OCR_MODEL` / `OCR_TIMEOUT` | `ocria-1` / `300` | Modellname, Timeout je Seite in s |
| `OCR_MIN_CHARS` | `50` | Seite mit weniger Zeichen (ohne Leerraum) gilt als Scan |
| `OCR_MIN_PPI` | `100` | Bilder darunter werden nicht geOCRt (OCRia-1 erfindet dort Text) |
| `OCR_MAX_PAGES` | `30` | Obergrenze OCR-Seiten je PDF |

### OCR-Fallback (`pdf_to_text`)

Seiten ohne Textebene (Scans) rendert der Dienst mit 200 DPI und schickt sie an **OCRia-1**
(LlamaIndex, 4B-Vision-OCR, läuft als `ocria-1` auf myai, siehe llm-stack). Die Seite kommt dann als
Markdown zurück, Tabellen als HTML. Etwa 10–30 s pro Seite. Ist der Endpunkt nicht erreichbar (myai
schläft 23–06 Uhr), bleibt der pdftotext-Text, und `X-Warning` sagt warum. Digitale PDFs laufen
unverändert über pdftotext. `ocria_prompt.txt` ist der System-Prompt aus `llamaindex/OCRia-1-GGUF`.
Lizenz von OCRia-1: frei unter 2 Mio. $ Umsatz/Finanzierung, nicht für LlamaParse-Konkurrenzprodukte.

Test gegen einen Fake-OCR-Endpunkt (braucht poppler + weasyprint, daher im Container):
`docker exec -i tools-convert python - < convert-service/test_ocr.py`

## Lokal bauen & testen

```bash
docker build -t tools-convert:latest convert-service/
docker run --rm -p 3458:3458 tools-convert:latest
curl -s localhost:3458/health                                            # → ok
curl -s --data-binary @doc.html "localhost:3458/html_to_pdf?theme=magic3&wait_ms=6000" -o out.pdf
```

Regressionstest für Tabellen über mehrere Seiten (braucht `pdftotext`):

```bash
python3 convert-service/test_tables.py http://localhost:3458
```

Deploy auf den zentralen Host: zusammen mit der Registry per `../deploy-registry.sh` (siehe Haupt-README).

> **Sicherheit:** nur im vertrauenswürdigen LAN binden, nie öffentlich. `CONVERT_TOKEN` setzen.
