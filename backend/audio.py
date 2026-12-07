"""Validación del audio recibido: tamaño, MIME permitido, firma real del archivo y duración.

No se guarda nada: el audio vive en memoria durante la petición (y, solo si hace falta medir o
convertir, en un archivo temporal que se borra al terminar).
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile

MAX_BYTES = 2 * 1024 * 1024        # 2 MB
MAX_DURACION_MS = 8000             # 8 s (+ tolerancia por el contenedor)
TOLERANCIA_MS = 600

# MIME que produce MediaRecorder en Chrome/Edge/Firefox/Android (webm/ogg) y Safari (mp4),
# más formatos comunes para pruebas manuales en /voice/docs.
EXTENSION = {
    "audio/webm": "webm", "audio/ogg": "ogg", "audio/mp4": "mp4", "audio/m4a": "m4a", "audio/x-m4a": "m4a",
    "audio/aac": "aac", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/wav": "wav", "audio/x-wav": "wav",
    "audio/wave": "wav", "audio/flac": "flac",
}
_ALIAS = {"audio/x-wav": "audio/wav", "audio/wave": "audio/wav", "audio/mp3": "audio/mpeg", "audio/x-m4a": "audio/m4a"}


class AudioInvalido(Exception):
    def __init__(self, mensaje: str, status: int = 400):
        super().__init__(mensaje)
        self.status = status


def normalizar_mime(content_type: str | None) -> str:
    """'audio/webm;codecs=opus' → 'audio/webm'. Lanza AudioInvalido si no está permitido."""
    base = (content_type or "").split(";")[0].strip().lower()
    if base not in EXTENSION:
        raise AudioInvalido(f"MIME no permitido: {base or 'vacío'}", 415)
    return _ALIAS.get(base, base)


def firma_coincide(datos: bytes, mime: str) -> bool:
    """Comprueba los bytes mágicos: el Content-Type no basta (lo decide el cliente)."""
    h = datos[:16]
    if mime == "audio/webm":
        return h.startswith(b"\x1a\x45\xdf\xa3")                     # EBML (Matroska/WebM)
    if mime == "audio/ogg":
        return h.startswith(b"OggS")
    if mime in ("audio/mp4", "audio/m4a"):
        return h[4:8] == b"ftyp"                                       # ISO BMFF
    if mime == "audio/wav":
        return h.startswith(b"RIFF") and h[8:12] == b"WAVE"
    if mime == "audio/flac":
        return h.startswith(b"fLaC")
    if mime == "audio/mpeg":
        return h.startswith(b"ID3") or (len(h) > 1 and h[0] == 0xFF and (h[1] & 0xE0) == 0xE0)
    if mime == "audio/aac":
        return len(h) > 1 and h[0] == 0xFF and (h[1] & 0xF0) == 0xF0  # ADTS
    return False


def validar(datos: bytes, content_type: str | None) -> str:
    if not datos:
        raise AudioInvalido("audio vacío")
    if len(datos) > MAX_BYTES:
        raise AudioInvalido("audio mayor a 2 MB", 413)
    mime = normalizar_mime(content_type)
    if not firma_coincide(datos, mime):
        raise AudioInvalido(f"el contenido no corresponde a {mime}", 415)
    return mime


def _binario(nombre: str) -> str | None:
    """Ruta del ejecutable: primero FFMPEG_DIR (útil en Windows Server), luego el PATH."""
    carpeta = os.getenv("FFMPEG_DIR", "").strip()
    if carpeta:
        encontrado = shutil.which(nombre, path=carpeta)
        if encontrado:
            return encontrado
    return shutil.which(nombre)


def ffprobe_disponible() -> bool:
    return _binario("ffprobe") is not None


def ffmpeg_disponible() -> bool:
    return _binario("ffmpeg") is not None


def _temporal(datos: bytes, ext: str) -> str:
    fd, ruta = tempfile.mkstemp(suffix=f".{ext}")
    with os.fdopen(fd, "wb") as f:
        f.write(datos)
    return ruta


def duracion_ms(datos: bytes, mime: str) -> int | None:
    """Duración real con ffprobe (None si no está instalado o no la puede leer)."""
    if not ffprobe_disponible():
        return None
    ruta = _temporal(datos, EXTENSION.get(mime, "bin"))
    try:
        r = subprocess.run(
            [_binario("ffprobe"), "-v", "error", "-show_entries", "format=duration", "-of", "json", ruta],
            capture_output=True, timeout=5, check=False,
        )
        valor = json.loads(r.stdout or b"{}").get("format", {}).get("duration")
        if valor in (None, "N/A"):
            # WebM de MediaRecorder no trae duración en la cabecera: se decodifica para medirla.
            r = subprocess.run(
                [_binario("ffprobe"), "-v", "error", "-show_entries", "packet=pts_time", "-select_streams", "a:0",
                 "-of", "csv=p=0", ruta], capture_output=True, timeout=5, check=False)
            tiempos = [float(x) for x in r.stdout.decode().split() if x.replace(".", "", 1).isdigit()]
            return int(max(tiempos) * 1000) if tiempos else None
        return int(float(valor) * 1000)
    except (subprocess.TimeoutExpired, ValueError, OSError):
        return None
    finally:
        os.unlink(ruta)


def a_wav(datos: bytes, mime: str) -> bytes | None:
    """Convierte a WAV mono 16 kHz (para Gemini cuando el MIME original no es compatible)."""
    if not ffmpeg_disponible():
        return None
    entrada = _temporal(datos, EXTENSION.get(mime, "bin"))
    salida = entrada + ".wav"
    try:
        r = subprocess.run([_binario("ffmpeg"), "-v", "error", "-y", "-i", entrada, "-ac", "1", "-ar", "16000", salida],
                           capture_output=True, timeout=10, check=False)
        if r.returncode != 0:
            return None
        with open(salida, "rb") as f:
            return f.read()
    except (subprocess.TimeoutExpired, OSError):
        return None
    finally:
        for ruta in (entrada, salida):
            if os.path.exists(ruta):
                os.unlink(ruta)
