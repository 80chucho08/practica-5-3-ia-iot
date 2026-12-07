"""Autenticación y límite de peticiones del servicio auxiliar.

Autenticación: el navegador envía el MISMO token Bearer que obtuvo en POST /api/auth/login de la API
existente. Aquí se valida preguntándole a esa API (GET /api/auth/yo). Así no hay un secreto nuevo que
compartir ni se modifica ningún contrato de las 21 APIs. El resultado se guarda en memoria poco tiempo
(solo un hash del token, nunca el token en claro).
"""
from __future__ import annotations

import hashlib
import os
import time
from collections import deque
from dataclasses import dataclass

import httpx


@dataclass(frozen=True)
class Usuario:
    id_usuario: int
    nombre: str
    rol: str


class NoAutorizado(Exception):
    def __init__(self, mensaje: str, status: int = 401):
        super().__init__(mensaje)
        self.status = status


class ValidadorToken:
    def __init__(self, api_base: str, cache_s: float | None = None, timeout_s: float | None = None, transport=None):
        # La API en EC2 puede tardar varios segundos (instancia recién encendida, créditos de CPU): margen amplio.
        cache_s = float(os.getenv("CACHE_SESION_S", "120")) if cache_s is None else cache_s
        timeout_s = float(os.getenv("TIMEOUT_SESION_S", "8")) if timeout_s is None else timeout_s
        self.url = f"{api_base.rstrip('/')}/api/auth/yo"
        self.cache_s = cache_s
        self.timeout_s = timeout_s
        self.transport = transport  # inyectable en pruebas
        self._cache: dict[str, tuple[float, Usuario]] = {}

    def validar(self, authorization: str | None) -> Usuario:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise NoAutorizado("Falta el token Bearer de la API (inicia sesión)")
        token = authorization[7:].strip()
        if len(token) < 10 or len(token) > 4096:
            raise NoAutorizado("Token con formato inválido")
        clave = hashlib.sha256(token.encode()).hexdigest()
        ahora = time.monotonic()
        guardado = self._cache.get(clave)
        if guardado and guardado[0] > ahora:
            return guardado[1]
        r = None
        for intento in range(2):  # un reintento si la API tarda o la conexión falla
            try:
                with httpx.Client(timeout=self.timeout_s, transport=self.transport) as c:
                    r = c.get(self.url, headers={"Authorization": f"Bearer {token}", "Accept": "application/json"})
                break
            except httpx.TimeoutException as exc:
                if intento == 1:
                    raise NoAutorizado(f"La API tardó más de {self.timeout_s:.0f} s en verificar la sesión", 503) from exc
            except httpx.HTTPError as exc:
                if intento == 1:
                    raise NoAutorizado("No se pudo conectar con la API para verificar la sesión", 503) from exc
        if r.status_code in (401, 403):
            raise NoAutorizado("Sesión inválida o vencida en la API")
        if r.status_code != 200:
            raise NoAutorizado(f"La API respondió HTTP {r.status_code} al verificar la sesión", 503)
        try:
            d = r.json()
            usuario = Usuario(int(d["id_usuario"]), str(d.get("nombre", "")), str(d["rol"]))
        except (ValueError, KeyError, TypeError) as exc:
            raise NoAutorizado("Respuesta de sesión inesperada", 503) from exc
        if len(self._cache) > 500:
            self._cache = {k: v for k, v in self._cache.items() if v[0] > ahora}
        self._cache[clave] = (ahora + self.cache_s, usuario)
        return usuario


class LimitadorPeticiones:
    """Ventanas deslizantes en memoria: por usuario (minuto y día) y global (protege la cuota gratuita)."""

    def __init__(self, por_minuto: int, por_dia: int, global_por_minuto: int, reloj=time.monotonic):
        self.por_minuto = por_minuto
        self.por_dia = por_dia
        self.global_por_minuto = global_por_minuto
        self.reloj = reloj
        self._usuarios: dict[int, deque] = {}
        self._global: deque = deque()

    @classmethod
    def desde_entorno(cls) -> "LimitadorPeticiones":
        return cls(int(os.getenv("LIMITE_POR_MINUTO", "8")), int(os.getenv("LIMITE_POR_DIA", "150")),
                   int(os.getenv("LIMITE_GLOBAL_POR_MINUTO", "15")))

    def registrar(self, id_usuario: int) -> int | None:
        """Devuelve None si se permite, o los segundos de espera sugeridos si se excede."""
        ahora = self.reloj()
        g = self._global
        while g and g[0] <= ahora - 60:
            g.popleft()
        u = self._usuarios.setdefault(id_usuario, deque())
        while u and u[0] <= ahora - 86400:
            u.popleft()
        ultimo_minuto = sum(1 for t in u if t > ahora - 60)
        if len(u) >= self.por_dia:
            return int(u[0] + 86400 - ahora) + 1
        if ultimo_minuto >= self.por_minuto:
            recientes = [t for t in u if t > ahora - 60]
            return int(recientes[0] + 60 - ahora) + 1
        if len(g) >= self.global_por_minuto:
            return int(g[0] + 60 - ahora) + 1
        u.append(ahora)
        g.append(ahora)
        return None
