"""Build a privacy-filtered local seed from the provided Excel workbooks."""
from __future__ import annotations

import json
import os
from datetime import date, datetime, timezone
from pathlib import Path

from openpyxl import load_workbook

ROOT = Path(__file__).resolve().parents[1]
DOWNLOADS = Path.home() / "Downloads"
USERS_PATH = Path(os.getenv("USERS_XLSX", DOWNLOADS / "comunidad_virtual_usuarios.xlsx"))
INTERACTIONS_PATH = Path(os.getenv("INTERACTIONS_XLSX", DOWNLOADS / "comunidad_virtual_1000_interacciones.xlsx"))
OUT = ROOT / "data" / "seed.json"
ALLOWED_STATUS = {"en_riesgo", "activo", "inactivo"}
ALLOWED_CHANNELS = {"telegram", "facebook", "instagram", "tiktok", "twitter/x", "discord"}
ALLOWED_TYPES = {"mensaje", "comentario", "reaccion", "respuesta_encuesta", "rsvp_evento"}


def text(v):
    if v is None:
        return None
    s = str(v).strip()
    return s or None


def as_bool(v):
    if isinstance(v, bool):
        return v
    if text(v) is None:
        raise ValueError("booleano vacío")
    value = str(v).strip().casefold()
    if value in {"si", "sí", "yes", "true", "1"}:
        return True
    if value in {"no", "false", "0"}:
        return False
    raise ValueError(f"booleano inválido: {v}")


def number(v, integer=False, optional=False):
    if v is None or (isinstance(v, str) and not v.strip()):
        if optional:
            return None
        raise ValueError("número vacío")
    n = float(v)
    if not (float("-inf") < n < float("inf")):
        raise ValueError("número no finito")
    if integer:
        if not n.is_integer():
            raise ValueError(f"se esperaba entero: {v}")
        return int(n)
    return n


def date_iso(v, optional=False):
    if v is None:
        if optional:
            return None
        raise ValueError("fecha vacía")
    if isinstance(v, datetime):
        return v.date().isoformat()
    if isinstance(v, date):
        return v.isoformat()
    raw = str(v).strip()
    for pattern in ("%Y-%m-%d", "%d/%m/%Y", "%Y/%m/%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(raw, pattern).date().isoformat()
        except ValueError:
            pass
    return datetime.fromisoformat(raw.replace("Z", "+00:00")).date().isoformat()


def timestamp_iso(v):
    dt = v if isinstance(v, datetime) else datetime.fromisoformat(str(v).strip().replace("Z", "+00:00"))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def workbook(path, expected_headers):
    if not path.exists():
        raise FileNotFoundError(f"No se encuentra el Excel: {path}. Configure USERS_XLSX o INTERACTIONS_XLSX.")
    book = load_workbook(path, read_only=True, data_only=True)
    sheet = book.active
    iterator = sheet.iter_rows(values_only=True)
    headers = [text(x) for x in next(iterator)]
    if headers != expected_headers:
        raise ValueError(f"Las columnas no coinciden en {path.name}: {headers}")
    data = [dict(zip(headers, row)) for row in iterator]
    book.close()
    return data


def main():
    users_headers = ["id_usuario", "alias", "fecha_ingreso", "pais", "estado", "ciudad", "latitud", "longitud", "zona_horaria", "rango_edad", "especie_fursona", "interes_principal", "plataforma_principal", "es_artista", "mensajes_30d", "reacciones_30d", "eventos_asistidos", "comisiones_compradas", "sentimiento_promedio", "ultima_actividad", "estatus", "consentimiento_datos"]
    interaction_headers = ["id_interaccion", "id_usuario", "timestamp", "canal", "tipo", "texto", "tema", "sentimiento", "idioma", "pais", "estado", "ciudad", "dispositivo", "longitud_texto", "reacciones_recibidas", "etiquetas"]
    user_rows = workbook(USERS_PATH, users_headers)
    interaction_rows = workbook(INTERACTIONS_PATH, interaction_headers)

    users = []
    by_id = {}
    seen_alias = set()
    for i, row in enumerate(user_rows, start=2):
        uid, alias = text(row["id_usuario"]), text(row["alias"])
        if not uid or not alias:
            raise ValueError(f"Falta id_usuario o alias en usuarios, fila {i}")
        if uid in by_id or alias.casefold() in seen_alias:
            raise ValueError(f"Identificador o alias duplicado en usuarios, fila {i}")
        consent = as_bool(row["consentimiento_datos"])
        status = text(row["estatus"]).casefold()
        if status not in ALLOWED_STATUS:
            raise ValueError(f"Estatus no reconocido en fila {i}: {status}")
        counts = {key: number(row[key], integer=True) for key in ("mensajes_30d", "reacciones_30d", "eventos_asistidos", "comisiones_compradas")}
        if any(value < 0 for value in counts.values()):
            raise ValueError(f"Conteo negativo en usuario, fila {i}")
        profile_sentiment = number(row["sentimiento_promedio"])
        if not -1 <= profile_sentiment <= 1:
            raise ValueError(f"sentimiento_promedio fuera de rango en fila {i}")
        user = {
            "id_usuario": uid,
            "alias": alias,
            "fecha_ingreso": date_iso(row["fecha_ingreso"]),
            "rango_edad": text(row["rango_edad"]),
            "especie_fursona": text(row["especie_fursona"]),
            "interes_principal": text(row["interes_principal"]),
            "plataforma_principal": text(row["plataforma_principal"]),
            "es_artista": as_bool(row["es_artista"]),
            **counts,
            "sentimiento_promedio": profile_sentiment,
            "ultima_actividad": date_iso(row["ultima_actividad"], optional=True),
            "estatus": status,
            "consentimiento_datos": consent,
        }
        if consent:
            # This dev seed retains location only for consenting profiles.
            location = {
                key: text(row[key]) for key in ("pais", "estado", "ciudad", "zona_horaria")
            }
            location.update({key: number(row[key], optional=True) for key in ("latitud", "longitud")})
            if location["latitud"] is not None and not -90 <= location["latitud"] <= 90:
                raise ValueError(f"Latitud fuera de rango en fila {i}")
            if location["longitud"] is not None and not -180 <= location["longitud"] <= 180:
                raise ValueError(f"Longitud fuera de rango en fila {i}")
            if any(value is not None for value in location.values()):
                user["ubicacion"] = location
        users.append(user)
        by_id[uid] = user
        seen_alias.add(alias.casefold())

    counts = {}
    accepted = []
    orphaned = 0
    seen_interactions = set()
    for i, row in enumerate(interaction_rows, start=2):
        iid, uid = text(row["id_interaccion"]), text(row["id_usuario"])
        if not iid or iid in seen_interactions:
            raise ValueError(f"id_interaccion vacío o repetido en fila {i}")
        seen_interactions.add(iid)
        if uid not in by_id:
            orphaned += 1
            continue
        channel = text(row["canal"]).casefold()
        interaction_type = text(row["tipo"]).casefold()
        if channel not in ALLOWED_CHANNELS:
            raise ValueError(f"Canal no reconocido en fila {i}: {channel}")
        if interaction_type not in ALLOWED_TYPES:
            raise ValueError(f"Tipo no reconocido en fila {i}: {interaction_type}")
        sentiment = number(row["sentimiento"])
        if not -1 <= sentiment <= 1:
            raise ValueError(f"sentimiento fuera del rango en fila {i}")
        if not by_id[uid]["consentimiento_datos"]:
            geo = {}
        else:
            geo = {key: text(row[key]) for key in ("pais", "estado", "ciudad") if text(row[key]) is not None}
        tags = text(row["etiquetas"])
        item = {
            "id_interaccion": iid,
            "id_usuario": uid,
            "timestamp": timestamp_iso(row["timestamp"]),
            "canal": channel,
            "tipo": interaction_type,
            "texto": text(row["texto"]),
            "tema": text(row["tema"]).casefold() if text(row["tema"]) else None,
            "sentimiento": sentiment,
            "idioma": text(row["idioma"]).casefold(),
            "dispositivo": text(row["dispositivo"]).casefold(),
            "longitud_texto": number(row["longitud_texto"], integer=True),
            "reacciones_recibidas": number(row["reacciones_recibidas"], integer=True),
            "etiquetas": [part.strip() for part in tags.split("|") if part.strip()] if tags else [],
            **geo,
        }
        if item["texto"] is not None and len(item["texto"]) != item["longitud_texto"]:
            raise ValueError(f"longitud_texto no coincide en fila {i}")
        if item["longitud_texto"] < 0 or item["reacciones_recibidas"] < 0:
            raise ValueError(f"Conteo negativo en interacción, fila {i}")
        accepted.append(item)
    status_counts = {}
    for user in users:
        status_counts[user["estatus"]] = status_counts.get(user["estatus"], 0) + 1
    without_consent = [u["id_usuario"] for u in users if not u["consentimiento_datos"]]
    counts = {
        "usuarios_origen": len(user_rows),
        "usuarios_validos": len(users),
        "interacciones_origen": len(interaction_rows),
        "interacciones_validas": len(accepted),
        "interacciones_huerfanas": orphaned,
        "usuarios_sin_consentimiento": len(without_consent),
        "ubicaciones_de_usuarios_sin_consentimiento": 0,
        "usuarios_por_estatus": status_counts,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"users": users, "interactions": accepted, "quality": counts}, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(counts, ensure_ascii=False, indent=2))
    print(f"Semilla local creada: {OUT}")


if __name__ == "__main__":
    main()
