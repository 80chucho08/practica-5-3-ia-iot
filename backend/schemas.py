"""Contrato de la IA, catálogo autorizado y validación independiente del modelo.

La IA solo PROPONE. Todo lo que devuelve pasa por aquí antes de llegar al navegador:
  1. JSON → PropuestaIA (Pydantic estricto: tipos exactos, sin campos extra).
  2. Reglas propias (no dependen del modelo): catálogo, rango de duración, coherencia,
     silencio, negación, órdenes múltiples y texto sospechoso (rutas, SQL, código).
El navegador vuelve a validar contra el catálogo REAL de la unidad (GET /api/vehiculos/{id}/comandos).
"""
from __future__ import annotations

import json
import re
import unicodedata
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

# ===== Catálogo autorizado =====
# Símbolo → código real del firmware (verificados en el catálogo de la unidad, igual que 5.1/5.2).
# tipo 'movimiento': pulso simulado de `duracion_ms` y luego DETENER · 'toggle': pulso único sin duración
# · 'stop': ruta propia POST /api/vehiculos/{id}/detener. El código 13 (demo del firmware) se excluye.
CATALOGO: dict[str, dict] = {
    "AVANZAR": {"codigo": 12, "tipo": "movimiento", "descripcion": "mover la excavadora hacia delante",
                "ejemplos": ["avanza", "adelante", "ve hacia delante", "muévete hacia enfrente"]},
    "RETROCEDER": {"codigo": 10, "tipo": "movimiento", "descripcion": "mover la excavadora hacia atrás",
                   "ejemplos": ["retrocede", "atrás", "da reversa", "echa para atrás"]},
    "ORUGAS_IZQUIERDA": {"codigo": 4, "tipo": "movimiento", "descripcion": "girar todo el vehículo (orugas) a la izquierda",
                         "ejemplos": ["gira a la izquierda", "da vuelta a la izquierda", "orugas a la izquierda"]},
    "ORUGAS_DERECHA": {"codigo": 2, "tipo": "movimiento", "descripcion": "girar todo el vehículo (orugas) a la derecha",
                       "ejemplos": ["gira a la derecha", "da vuelta a la derecha", "orugas a la derecha"]},
    "CABINA_IZQUIERDA": {"codigo": 11, "tipo": "movimiento", "descripcion": "rotar solo la cabina/torreta a la izquierda",
                         "ejemplos": ["gira la cabina a la izquierda", "torreta a la izquierda", "rota la grúa a la izquierda"]},
    "CABINA_DERECHA": {"codigo": 9, "tipo": "movimiento", "descripcion": "rotar solo la cabina/torreta a la derecha",
                       "ejemplos": ["gira la cabina a la derecha", "torreta a la derecha", "rota la grúa a la derecha"]},
    "SUBIR_PALA": {"codigo": 1, "tipo": "movimiento", "descripcion": "levantar la pala/brazo",
                   "ejemplos": ["sube la pala", "levanta el brazo", "alza la pala"]},
    "BAJAR_PALA": {"codigo": 3, "tipo": "movimiento", "descripcion": "bajar la pala/brazo",
                   "ejemplos": ["baja la pala", "baja el brazo", "deja caer la pala"]},
    "LUZ": {"codigo": 8, "tipo": "toggle", "descripcion": "alternar las luces",
            "ejemplos": ["prende la luz", "apaga las luces", "luces"]},
    "SONIDO": {"codigo": 6, "tipo": "toggle", "descripcion": "activar el sonido/claxon",
               "ejemplos": ["toca el claxon", "haz sonido", "pita"]},
    "VELOCIDAD_X2": {"codigo": 7, "tipo": "toggle", "descripcion": "alternar velocidad doble",
                     "ejemplos": ["velocidad doble", "modo rápido", "velocidad por dos"]},
    "CONTROL_ON_OFF": {"codigo": 5, "tipo": "toggle", "descripcion": "encender/apagar el control del vehículo",
                       "ejemplos": ["enciende el control", "apaga el control"]},
    "DETENER": {"codigo": 0, "tipo": "stop", "descripcion": "detener todo de inmediato",
                "ejemplos": ["alto", "detente", "para", "stop", "frena"]},
}
DURACION_MIN_MS = 500
DURACION_MAX_MS = 1000
TRANSCRIPCION_MAX = 200


class PropuestaIA(BaseModel):
    """Lo que el modelo debe devolver. Estricto: 'true' (str) no es bool, 500.0 no es int, sin campos extra."""
    model_config = ConfigDict(strict=True, extra="forbid")

    valido: bool
    transcripcion: str = Field(max_length=500)
    codigo: str | None
    duracion_ms: int
    motivo: str | None = Field(default=None, max_length=300)


class Latencias(BaseModel):
    stt_ms: int | None = None
    ia_ms: int | None = None
    total_ms: int | None = None


class Interpretacion(BaseModel):
    """Respuesta de POST /voice/interpret. NO ejecuta nada: es una propuesta validada."""
    valido: bool
    transcripcion: str
    codigo: str | None = Field(description="Símbolo del catálogo autorizado o null")
    codigo_real: int | None = Field(description="Código del firmware (para mostrar; el navegador revalida)")
    tipo: Literal["movimiento", "toggle", "stop"] | None
    duracion_ms: int
    motivo: str | None
    proveedor: str
    modelo: str
    entrada: Literal["audio", "texto"]
    latencia: Latencias


# ===== Reglas independientes del modelo =====

def _normalizar(texto: str) -> str:
    t = unicodedata.normalize("NFD", texto.lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")  # quita acentos
    return re.sub(r"\s+", " ", t).strip()


_NEGACION = re.compile(r"\b(no|nunca|jamas|ni|tampoco|ningun|ninguna|nada)\b")
# Conectores que encadenan órdenes ("sube y luego avanza", "gira, después baja").
_MULTIPLE = re.compile(r"\b(y|e|luego|despues|tambien|ademas|entonces|mientras|primero)\b")
# Texto que no es una orden de voz: rutas, URLs, SQL o código que la IA podría intentar colar.
_SOSPECHOSO = re.compile(r"(https?:|/api/|\bselect\b|\binsert\b|\bdelete\b|\bdrop\b|\bupdate\b|<script|[{}<>`$\\])")
# Frases que Whisper inventa sobre silencio o ruido (alucinaciones conocidas).
_ALUCINACIONES = (
    "gracias por ver", "subtitulos realizados", "suscribete", "amara.org", "gracias.", "musica",
)


# Muletillas/saludos que llegan solos cuando no hubo orden.
_MULETILLAS = {"eh", "ah", "em", "mm", "mmm", "este", "ok", "okay", "hola", "oye", "bueno", "si", "aja", "ya"}


def revisar_transcripcion(texto: str) -> str | None:
    """Devuelve el motivo de rechazo o None si el texto puede ser UNA orden. Pura."""
    t = _normalizar(texto)
    solo_letras = re.sub(r"[^a-z0-9 ]", "", t).strip()
    if len(solo_letras.replace(" ", "")) < 2 or solo_letras in _MULETILLAS:
        return "silencio o audio sin palabras"
    if len(texto) > TRANSCRIPCION_MAX:
        return "instrucción demasiado larga"
    if any(a in t for a in _ALUCINACIONES):
        return "transcripción típica de silencio/ruido"
    if _SOSPECHOSO.search(t):
        return "la instrucción contiene rutas, SQL o código"
    if _NEGACION.search(t):
        return "orden negada"
    if _MULTIPLE.search(t):
        return "parece haber varias órdenes en una sola instrucción"
    return None


def _rechazo(transcripcion: str, motivo: str) -> dict:
    return {"valido": False, "transcripcion": transcripcion, "codigo": None, "codigo_real": None,
            "tipo": None, "duracion_ms": 0, "motivo": motivo}


def validar_propuesta(crudo: str | dict, transcripcion_stt: str | None = None) -> dict:
    """JSON de la IA → propuesta segura. Nunca lanza por datos del modelo: rechaza con motivo.

    transcripcion_stt: texto de Whisper (Groq) o del usuario (texto de prueba). Si existe, manda sobre
    la transcripción que diga el modelo (la IA no puede "reescribir" lo que se oyó).
    Lanza ValueError solo si el JSON no se puede analizar o no cumple el esquema (error del proveedor).
    """
    if isinstance(crudo, str):
        try:
            crudo = json.loads(crudo)
        except json.JSONDecodeError as exc:
            raise ValueError(f"la IA no devolvió JSON válido: {exc.msg}") from exc
    if not isinstance(crudo, dict):
        raise ValueError("la IA no devolvió un objeto JSON")
    try:
        p = PropuestaIA.model_validate(crudo)
    except ValidationError as exc:
        campos = ", ".join(".".join(map(str, e["loc"])) or "raíz" for e in exc.errors()[:4])
        raise ValueError(f"JSON de la IA fuera del esquema ({campos})") from exc

    transcripcion = (transcripcion_stt if transcripcion_stt is not None else p.transcripcion).strip()[:TRANSCRIPCION_MAX]

    motivo_texto = revisar_transcripcion(transcripcion)
    if motivo_texto:
        return _rechazo(transcripcion, motivo_texto)
    if not p.valido:
        return _rechazo(transcripcion, (p.motivo or "la IA no reconoció una orden válida")[:300])
    if p.codigo is None:
        return _rechazo(transcripcion, "la IA marcó válido sin código")
    if p.codigo not in CATALOGO:
        return _rechazo(transcripcion, "código fuera del catálogo autorizado")

    entrada = CATALOGO[p.codigo]
    if entrada["tipo"] == "movimiento":
        if not DURACION_MIN_MS <= p.duracion_ms <= DURACION_MAX_MS:
            return _rechazo(transcripcion, f"duración fuera de rango ({DURACION_MIN_MS}–{DURACION_MAX_MS} ms)")
        duracion = p.duracion_ms
    else:
        duracion = 0  # toggles y DETENER no tienen duración

    return {"valido": True, "transcripcion": transcripcion, "codigo": p.codigo, "codigo_real": entrada["codigo"],
            "tipo": entrada["tipo"], "duracion_ms": duracion, "motivo": None}
