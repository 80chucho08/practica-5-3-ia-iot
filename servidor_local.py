"""Servidor estático para pruebas locales del frontend (no se publica en GitHub Pages).

- localhost es un contexto seguro: el navegador permite el micrófono sin HTTPS.
- Sirve la raíz del repo: abre http://localhost:3000/frontend/
- Puerto 3000 en localhost: es un origen que el CORS del backend ya autoriza (http://localhost:3000).
- MIME correcto para módulos JS y Cache-Control: no-store para no mezclar versiones de módulos.
Uso: python servidor_local.py [puerto] [host]
"""
import http.server
import sys
from functools import partial
from pathlib import Path

RAIZ = Path(__file__).resolve().parent


class Manejador(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
        ".svg": "image/svg+xml", ".json": "application/json",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    puerto = int(sys.argv[1]) if len(sys.argv) > 1 else 3000
    host = sys.argv[2] if len(sys.argv) > 2 else "localhost"
    print(f"Sirviendo {RAIZ} en http://{host}:{puerto}")
    http.server.ThreadingHTTPServer((host, puerto), partial(Manejador, directory=str(RAIZ))).serve_forever()
