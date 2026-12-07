"""Servicio auxiliar de IA — Práctica 5.3 (independiente de las 21 APIs de vehiculo_iot_api).

Rutas (nuevas, propias de este servicio; NO pertenecen a las 21 APIs):
  GET  /voice/health      diagnóstico sin secretos (proveedores configurados, ffprobe/ffmpeg)
  POST /voice/interpret   audio (≤ 2 MB, ≤ 8 s) o texto de prueba → propuesta JSON validada
Documentación interactiva: /voice/docs (no choca con /docs de la API principal detrás del mismo dominio).

La propuesta NUNCA se ejecuta aquí: el navegador la muestra, el usuario la confirma y solo entonces se
envía con los contratos REST existentes. Ejecutar:  uvicorn main:app --host 127.0.0.1 --port 8001
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import time
from typing import Annotated, Literal

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

load_dotenv()  # .env junto a main.py (solo en el servidor; está en .gitignore)

import audio  # noqa: E402
from providers import GeminiProvider, GroqProvider, Proveedor, ProveedorError  # noqa: E402
from schemas import Interpretacion, validar_propuesta  # noqa: E402
from seguridad import LimitadorPeticiones, NoAutorizado, Usuario, ValidadorToken  # noqa: E402

log = logging.getLogger("voz")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

API_BASE = os.getenv("API_BASE", "https://vehiculo-iot-itp.duckdns.org")
TIMEOUT_IA_S = float(os.getenv("TIMEOUT_IA_S", "15"))
ORIGENES = [o.strip() for o in os.getenv(
    "CORS_ORIGENES", "https://80chucho08.github.io,http://localhost:3000,http://127.0.0.1:3000").split(",") if o.strip()]

app = FastAPI(
    title="Servicio auxiliar de voz · Vehículo IoT (Práctica 5.3)",
    version="1.0.0",
    description="Interpreta UNA orden de voz en español y devuelve una PROPUESTA validada contra el catálogo "
                "autorizado. No ejecuta comandos ni accede a RDS. Autenticación: Bearer de la API existente.",
    docs_url="/voice/docs", redoc_url=None, openapi_url="/voice/openapi.json",
)
app.add_middleware(
    CORSMiddleware, allow_origins=ORIGENES, allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Accept"], expose_headers=["Retry-After"], allow_credentials=False,
)

# ===== Dependencias (inyectables en pruebas) =====
_validador = ValidadorToken(API_BASE)
_limitador = LimitadorPeticiones.desde_entorno()
_proveedores: dict[str, Proveedor] = {
    "groq": GroqProvider(TIMEOUT_IA_S),
    "gemini": GeminiProvider(TIMEOUT_IA_S, convertir_wav=audio.a_wav),
}


def get_validador() -> ValidadorToken:
    return _validador


def get_limitador() -> LimitadorPeticiones:
    return _limitador


def get_proveedores() -> dict[str, Proveedor]:
    return _proveedores


async def usuario_actual(
    authorization: Annotated[str | None, Header()] = None,
    validador: ValidadorToken = Depends(get_validador),
) -> Usuario:
    try:
        return await asyncio.to_thread(validador.validar, authorization)
    except NoAutorizado as exc:
        raise HTTPException(exc.status, {"tipo": "auth", "mensaje": str(exc)}) from exc


def _error(status: int, tipo: str, mensaje: str, retry_after: int | None = None) -> JSONResponse:
    headers = {"Retry-After": str(retry_after)} if retry_after else None
    return JSONResponse({"detail": {"tipo": tipo, "mensaje": mensaje}}, status_code=status, headers=headers)


@app.get("/voice/health", tags=["diagnóstico"])
def health(proveedores: dict[str, Proveedor] = Depends(get_proveedores)) -> dict:
    """Sin autenticación y sin secretos: solo dice qué está configurado."""
    return {
        "servicio": "ok",
        "proveedores": {n: {"configurado": p.configurado(), "modelos": p.modelos()} for n, p in proveedores.items()},
        "ffprobe": audio.ffprobe_disponible(),
        "ffmpeg": audio.ffmpeg_disponible(),
        "limites": {"max_bytes": audio.MAX_BYTES, "max_duracion_ms": audio.MAX_DURACION_MS},
    }


@app.post(
    "/voice/interpret", response_model=Interpretacion, tags=["voz"],
    responses={400: {}, 401: {}, 413: {}, 415: {}, 422: {}, 429: {"description": "Límite propio o cuota del proveedor"},
               502: {"description": "Respuesta inválida del proveedor"}, 503: {}, 504: {"description": "Timeout de IA"}},
)
async def interpret(
    request: Request,
    proveedor: Annotated[Literal["groq", "gemini"], Form()] = "groq",
    audio_archivo: Annotated[UploadFile | None, File(alias="audio", description="Grabación (webm/ogg/mp4/wav…)")] = None,
    texto: Annotated[str | None, Form(max_length=200, description="Texto de PRUEBA (sin micrófono)")] = None,
    duracion_ms: Annotated[int | None, Form(ge=0, le=60000, description="Duración medida por el navegador")] = None,
    usuario: Usuario = Depends(usuario_actual),
    limitador: LimitadorPeticiones = Depends(get_limitador),
    proveedores: dict[str, Proveedor] = Depends(get_proveedores),
):
    t0 = time.perf_counter()
    largo = request.headers.get("content-length")
    if largo and largo.isdigit() and int(largo) > audio.MAX_BYTES + 64 * 1024:
        return _error(413, "audio", "petición mayor a 2 MB")
    if (audio_archivo is None) == (texto is None):
        return _error(400, "entrada", "envía exactamente uno: 'audio' o 'texto'")

    espera = limitador.registrar(usuario.id_usuario)
    if espera is not None:
        return _error(429, "limite", f"Demasiadas solicitudes; espera {espera} s", espera)

    p = proveedores[proveedor]
    if not p.configurado():
        return _error(503, "config", f"El proveedor {proveedor} no está configurado en el servidor")

    try:
        if audio_archivo is not None:
            datos = await audio_archivo.read(audio.MAX_BYTES + 1)
            await audio_archivo.close()
            mime = audio.validar(datos, audio_archivo.content_type)
            if duracion_ms is not None and duracion_ms > audio.MAX_DURACION_MS + audio.TOLERANCIA_MS:
                return _error(400, "audio", "la grabación supera 8 s")
            real = await asyncio.to_thread(audio.duracion_ms, datos, mime)
            if real is not None and real > audio.MAX_DURACION_MS + audio.TOLERANCIA_MS:
                return _error(400, "audio", f"la grabación dura {real} ms (máximo 8 s)")
            nombre = f"voz.{audio.EXTENSION[mime]}"
            res = await asyncio.wait_for(asyncio.to_thread(p.interpretar_audio, datos, mime, nombre), TIMEOUT_IA_S + 5)
            if res.duracion_audio_s is not None and res.duracion_audio_s * 1000 > audio.MAX_DURACION_MS + audio.TOLERANCIA_MS:
                return _error(400, "audio", "la grabación supera 8 s")
            del datos  # no se conserva el audio
            entrada = "audio"
        else:
            limpio = re.sub(r"[\x00-\x1f\x7f]", " ", texto).strip()
            if not limpio:
                return _error(400, "entrada", "texto vacío")
            res = await asyncio.wait_for(asyncio.to_thread(p.interpretar_texto, limpio), TIMEOUT_IA_S + 5)
            entrada = "texto"
    except audio.AudioInvalido as exc:
        return _error(exc.status, "audio", str(exc))
    except asyncio.TimeoutError:
        return _error(504, "timeout", f"La IA no respondió en {int(TIMEOUT_IA_S)} s")
    except ProveedorError as exc:
        status = {"cuota": 429, "timeout": 504, "config": 503}.get(exc.tipo, 502)
        log.warning("proveedor=%s usuario=%s error=%s", proveedor, usuario.id_usuario, exc.tipo)
        return _error(status, exc.tipo, str(exc), exc.retry_after)

    try:
        propuesta = validar_propuesta(res.crudo, res.transcripcion)
    except ValueError as exc:
        return _error(502, "json_invalido", str(exc))

    total = int((time.perf_counter() - t0) * 1000)
    # Registro mínimo: sin audio y sin transcripción (pueden ser datos personales).
    log.info("proveedor=%s usuario=%s entrada=%s valido=%s codigo=%s total_ms=%s",
             proveedor, usuario.id_usuario, entrada, propuesta["valido"], propuesta["codigo"], total)
    return {**propuesta, "proveedor": proveedor, "modelo": res.modelo, "entrada": entrada,
            "latencia": {**res.latencia, "total_ms": total}}
