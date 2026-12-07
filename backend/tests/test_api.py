"""Endpoint /voice/interpret con proveedor y autenticación falsos (sin red ni cuotas)."""
import pytest
from fastapi.testclient import TestClient

import main
from providers import ProveedorError, ResultadoProveedor
from seguridad import LimitadorPeticiones, NoAutorizado, Usuario

WEBM = b"\x1a\x45\xdf\xa3" + b"\x00" * 200
AUTH = {"Authorization": "Bearer token-de-prueba-123"}


class ValidadorFalso:
    def validar(self, authorization):
        if authorization != AUTH["Authorization"]:
            raise NoAutorizado("Falta el token Bearer de la API (inicia sesión)")
        return Usuario(7, "Prueba", "comprador")


class ProveedorFalso:
    def __init__(self, crudo='{"valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 500, "motivo": null}',
                 error=None, configurado=True):
        self.crudo, self.error, self._conf = crudo, error, configurado
        self.llamadas = 0

    def configurado(self): return self._conf
    def modelos(self): return {"falso": "1"}

    def _r(self, transcripcion):
        self.llamadas += 1
        if self.error:
            raise self.error
        return ResultadoProveedor(self.crudo, transcripcion, "falso-1", {"stt_ms": 5, "ia_ms": 10})

    def interpretar_audio(self, audio, mime, nombre): return self._r("avanza")
    def interpretar_texto(self, texto): return self._r(texto)


@pytest.fixture
def ctx(monkeypatch):
    monkeypatch.setattr(main.audio, "duracion_ms", lambda datos, mime: 1200)
    prov = {"groq": ProveedorFalso(), "gemini": ProveedorFalso()}
    lim = LimitadorPeticiones(100, 1000, 100)
    main.app.dependency_overrides[main.get_validador] = lambda: ValidadorFalso()
    main.app.dependency_overrides[main.get_proveedores] = lambda: prov
    main.app.dependency_overrides[main.get_limitador] = lambda: lim
    yield TestClient(main.app), prov, lim
    main.app.dependency_overrides.clear()


def enviar(client, archivo=("voz.webm", WEBM, "audio/webm;codecs=opus"), headers=AUTH, **form):
    files = {"audio": archivo} if archivo else None
    return client.post("/voice/interpret", files=files, data={"proveedor": "groq", **form}, headers=headers)


def test_audio_valido_devuelve_propuesta(ctx):
    c, prov, _ = ctx
    r = enviar(c, duracion_ms="1200")
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["valido"] and d["codigo"] == "AVANZAR" and d["codigo_real"] == 12 and d["entrada"] == "audio"
    assert d["latencia"]["total_ms"] >= 0


def test_texto_de_prueba(ctx):
    c, prov, _ = ctx
    prov["groq"].crudo = '{"valido": true, "transcripcion": "alto", "codigo": "DETENER", "duracion_ms": 0, "motivo": null}'
    r = enviar(c, archivo=None, texto="alto")
    assert r.status_code == 200 and r.json()["codigo"] == "DETENER" and r.json()["entrada"] == "texto"


def test_sin_token_401_y_no_llama_a_la_ia(ctx):
    c, prov, _ = ctx
    r = enviar(c, headers={})
    assert r.status_code == 401 and prov["groq"].llamadas == 0


@pytest.mark.parametrize("archivo, status", [
    (("voz.webm", b"\x1a\x45\xdf\xa3" + b"\x00" * (2 * 1024 * 1024), "audio/webm"), 413),  # > 2 MB
    (("voz.exe", b"MZ\x90\x00" * 50, "application/octet-stream"), 415),               # MIME no permitido
    (("voz.webm", b"MZ\x90\x00" * 50, "audio/webm"), 415),                              # firma falsa
    (("voz.webm", b"", "audio/webm"), 400),                                             # vacío
])
def test_audio_invalido(ctx, archivo, status):
    c, prov, _ = ctx
    assert enviar(c, archivo=archivo).status_code == status and prov["groq"].llamadas == 0


def test_duracion_mayor_a_8s(ctx, monkeypatch):
    c, prov, _ = ctx
    assert enviar(c, duracion_ms="12000").status_code == 400
    monkeypatch.setattr(main.audio, "duracion_ms", lambda datos, mime: 9500)
    assert enviar(c).status_code == 400 and prov["groq"].llamadas == 0


def test_audio_y_texto_a_la_vez_400(ctx):
    c, _, _ = ctx
    assert enviar(c, texto="avanza").status_code == 400


@pytest.mark.parametrize("error, status, tipo", [
    (ProveedorError("cuota", "Cuota agotada", 30), 429, "cuota"),
    (ProveedorError("timeout", "lento"), 504, "timeout"),
    (ProveedorError("proveedor", "HTTP 500"), 502, "proveedor"),
])
def test_errores_del_proveedor(ctx, error, status, tipo):
    c, prov, _ = ctx
    prov["groq"].error = error
    r = enviar(c)
    assert r.status_code == status and r.json()["detail"]["tipo"] == tipo
    if status == 429:
        assert r.headers["Retry-After"] == "30"


def test_json_invalido_del_modelo_502(ctx):
    c, prov, _ = ctx
    prov["groq"].crudo = "Claro, aquí tienes: AVANZAR"
    r = enviar(c)
    assert r.status_code == 502 and r.json()["detail"]["tipo"] == "json_invalido"


def test_codigo_inventado_se_rechaza_con_200(ctx):
    c, prov, _ = ctx
    prov["groq"].crudo = '{"valido": true, "transcripcion": "vuela", "codigo": "VOLAR", "duracion_ms": 500, "motivo": null}'
    d = enviar(c).json()
    assert d["valido"] is False and d["codigo"] is None


def test_proveedor_no_configurado_503(ctx):
    c, prov, _ = ctx
    prov["groq"]._conf = False
    assert enviar(c).status_code == 503


def test_proveedor_desconocido_422(ctx):
    c, _, _ = ctx
    assert enviar(c, proveedor="openai").status_code == 422


def test_limite_por_usuario(ctx):
    c, prov, _ = ctx
    lim = LimitadorPeticiones(2, 100, 100)
    main.app.dependency_overrides[main.get_limitador] = lambda: lim
    assert [enviar(c).status_code for _ in range(3)] == [200, 200, 429]


def test_health_sin_secretos(ctx, monkeypatch):
    c, _, _ = ctx
    monkeypatch.setenv("GROQ_API_KEY", "gsk_secreto")
    d = c.get("/voice/health").json()
    assert d["servicio"] == "ok" and "gsk_secreto" not in str(d)


def test_cors_origen_pages(ctx):
    c, _, _ = ctx
    r = c.options("/voice/interpret", headers={"Origin": "https://80chucho08.github.io", "Access-Control-Request-Method": "POST",
                                               "Access-Control-Request-Headers": "authorization"})
    assert r.headers.get("access-control-allow-origin") == "https://80chucho08.github.io"
    r = c.options("/voice/interpret", headers={"Origin": "https://malicioso.example", "Access-Control-Request-Method": "POST"})
    assert "access-control-allow-origin" not in r.headers
