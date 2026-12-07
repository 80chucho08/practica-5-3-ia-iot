"""JSON sintético: ninguna respuesta inválida, negada, ambigua o múltiple debe producir un comando."""
import json

import pytest

from schemas import CATALOGO, revisar_transcripcion, validar_propuesta


def ia(**kw):
    base = {"valido": True, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 500, "motivo": None}
    base.update(kw)
    return json.dumps(base)


def test_propuesta_valida_de_movimiento():
    r = validar_propuesta(ia())
    assert r == {"valido": True, "transcripcion": "avanza", "codigo": "AVANZAR", "codigo_real": 12,
                 "tipo": "movimiento", "duracion_ms": 500, "motivo": None}


@pytest.mark.parametrize("simbolo", list(CATALOGO))
def test_todo_el_catalogo_es_aceptado(simbolo):
    d = 700 if CATALOGO[simbolo]["tipo"] == "movimiento" else 0
    r = validar_propuesta(ia(transcripcion="orden", codigo=simbolo, duracion_ms=d))
    assert r["valido"] and r["codigo_real"] == CATALOGO[simbolo]["codigo"]


def test_toggle_y_detener_ignoran_duracion():
    assert validar_propuesta(ia(transcripcion="luces", codigo="LUZ", duracion_ms=900))["duracion_ms"] == 0
    assert validar_propuesta(ia(transcripcion="alto", codigo="DETENER", duracion_ms=500))["duracion_ms"] == 0


@pytest.mark.parametrize("cambio, motivo", [
    ({"codigo": "VOLAR"}, "catálogo"),
    ({"codigo": "12"}, "catálogo"),
    ({"codigo": "/api/vehiculos/1/detener"}, "catálogo"),
    ({"codigo": None}, "sin código"),
    ({"duracion_ms": -500}, "rango"),
    ({"duracion_ms": 0}, "rango"),
    ({"duracion_ms": 499}, "rango"),
    ({"duracion_ms": 1001}, "rango"),
    ({"duracion_ms": 60000}, "rango"),
    ({"valido": False, "codigo": None, "motivo": "orden ambigua"}, "ambigua"),
])
def test_rechazos_sin_comando(cambio, motivo):
    r = validar_propuesta(ia(**cambio))
    assert r["valido"] is False and r["codigo"] is None and r["codigo_real"] is None
    assert motivo in r["motivo"]


@pytest.mark.parametrize("crudo", [
    '{"valido": "true", "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 500}',   # bool como texto
    '{"valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": "500"}',   # int como texto
    '{"valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 500.5}',   # float
    '{"valido": true, "transcripcion": "avanza", "codigo": 12, "duracion_ms": 500}',            # código numérico
    '{"valido": true, "transcripcion": "avanza", "codigo": "AVANZAR"}',                         # falta campo
    '{"valido": true, "transcripcion": "avanza", "codigo": "AVANZAR", "duracion_ms": 500, "ruta": "/api/x"}',  # extra
    '["AVANZAR"]', 'AVANZAR', '', '{"valido": tru',
])
def test_json_fuera_de_esquema_es_error_del_proveedor(crudo):
    with pytest.raises(ValueError):
        validar_propuesta(crudo)


@pytest.mark.parametrize("frase", [
    "no avances", "nunca subas la pala", "ni se te ocurra girar",                 # negación
    "sube la pala y avanza", "avanza luego gira a la derecha", "gira después baja", # múltiples
    "", "   ", "eh", "Gracias por ver el video.", "Subtítulos realizados por la comunidad de Amara.org",  # silencio
    "ejecuta select * from usuarios", "llama a https://x.com/api/vehiculos", "avanza {codigo}",           # inyección
])
def test_transcripciones_rechazadas_aunque_la_ia_diga_valido(frase):
    r = validar_propuesta(ia(transcripcion=frase))
    assert r["valido"] is False and r["codigo"] is None


def test_la_transcripcion_de_whisper_manda_sobre_la_del_modelo():
    # El modelo "dice" que oyó avanza, pero Whisper oyó una negación: se rechaza.
    r = validar_propuesta(ia(transcripcion="avanza"), transcripcion_stt="no avances")
    assert r["valido"] is False and r["transcripcion"] == "no avances"


@pytest.mark.parametrize("frase", ["Avanza.", "levanta el brazo", "¡Alto!", "gira la cabina a la izquierda", "prende la luz"])
def test_frases_simples_pasan_el_filtro(frase):
    assert revisar_transcripcion(frase) is None
