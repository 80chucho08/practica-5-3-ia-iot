import httpx
import pytest

from seguridad import LimitadorPeticiones, NoAutorizado, ValidadorToken


def transporte(status, body=None):
    llamadas = []

    def handler(request):
        llamadas.append(request.headers.get("authorization"))
        return httpx.Response(status, json=body or {})
    return httpx.MockTransport(handler), llamadas


def test_token_valido_y_cache():
    t, llamadas = transporte(200, {"id_usuario": 3, "nombre": "Ana", "rol": "comprador", "email": "a@b.c"})
    v = ValidadorToken("https://api.example", transport=t)
    u = v.validar("Bearer abcdefghijk")
    assert u.id_usuario == 3 and v.validar("Bearer abcdefghijk") == u and len(llamadas) == 1


@pytest.mark.parametrize("header", [None, "", "Basic xyz", "Bearer corto"])
def test_token_ausente_o_malformado(header):
    t, llamadas = transporte(200)
    with pytest.raises(NoAutorizado):
        ValidadorToken("https://api.example", transport=t).validar(header)
    assert llamadas == []


def test_token_rechazado_por_la_api():
    t, _ = transporte(401, {"detail": "x"})
    with pytest.raises(NoAutorizado) as e:
        ValidadorToken("https://api.example", transport=t).validar("Bearer abcdefghijk")
    assert e.value.status == 401


def test_limitador_minuto_y_global():
    reloj = [0.0]
    lim = LimitadorPeticiones(2, 10, 3, reloj=lambda: reloj[0])
    assert lim.registrar(1) is None and lim.registrar(1) is None
    assert lim.registrar(1) is not None            # 3.ª del usuario 1 en el mismo minuto
    assert lim.registrar(2) is None                 # 3.ª global
    assert lim.registrar(3) is not None             # global agotado
    reloj[0] = 61
    assert lim.registrar(1) is None
