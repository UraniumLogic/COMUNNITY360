# API de COMMUNITY 360

Base URL local: `http://localhost:3000`. Salvo `/api/health` y `/api/auth/login`, las rutas requieren la cookie de sesión `community360_session`. Inicia sesión desde Postman primero; Postman guardará la cookie para las demás solicitudes. Los perfiles y métricas se cargan desde Azure SQL cuando están configuradas sus variables; las interacciones se cargan desde Azure Cosmos DB for NoSQL. Si un servicio cloud no está configurado, la aplicación usa los datos locales para desarrollo.

La API expone **11 operaciones método-ruta**. El modelo de datos acordado se conserva: usuarios y sus métricas vienen del padrón; cada interacción tiene un `id_usuario` válido; las interacciones con usuarios inexistentes se excluyen del dashboard. Antes de insertar, actualizar o responder, la API retira los campos geográficos si el usuario no consintió.

## Rutas

| Método | Ruta | Propósito | Respuestas principales |
|---|---|---|---|
| GET | `/api/health` | Revisar que el servicio esté activo y ver sus orígenes de persistencia. | `200` |
| POST | `/api/auth/login` | Validar cuenta docente y abrir sesión. | `200`, `401`, `503` |
| POST | `/api/auth/logout` | Cerrar la sesión y borrar la cookie. | `200` |
| GET | `/api/auth/me` | Confirmar la sesión activa. | `200`, `401` |
| GET | `/api/dashboard/summary` | Consultar usuarios, interacciones y agregados históricos; acepta `from` y `to`. | `200`, `401` |
| GET | `/api/quality` | Consultar conteos del perfilado y el control de privacidad. | `200`, `401` |
| GET | `/api/users` | Buscar perfiles con `search`, `estatus`, `limit` y `offset`. | `200`, `401` |
| GET | `/api/interactions` | Consultar actividad con filtros `search`, `tipo`, `canal`, `tema`, `from`, `to`, `limit` y `offset`. | `200`, `401` |
| POST | `/api/interactions` | Crear interacción válida. | `201`, `409`, `422`, `401` |
| PUT | `/api/interactions/{id_interaccion}` | Modificar una interacción existente y recalcular agregados. | `200`, `404`, `422`, `401` |
| DELETE | `/api/interactions/{id_interaccion}` | Eliminar una interacción y retirar su contribución de agregados. | `200`, `404`, `401` |

## Campos de POST y PUT

```json
{
  "id_interaccion": "ID-UNICO",
  "id_usuario": "ID-EXISTENTE",
  "timestamp": "2026-11-29T18:30:00Z",
  "canal": "discord",
  "tipo": "comentario",
  "texto": "Interacción de ejemplo",
  "tema": "arte digital",
  "sentimiento": 0.4,
  "idioma": "es",
  "dispositivo": "web",
  "longitud_texto": 22,
  "reacciones_recibidas": 0,
  "etiquetas": ["comunidad", "arte"],
  "pais": "México",
  "estado": "Jalisco",
  "ciudad": "Guadalajara"
}
```

La fecha debe tener zona horaria y seguir ISO-8601. `sentimiento` debe estar entre -1 y 1; conteos y longitud no pueden ser negativos. `longitud_texto` debe coincidir con el texto si este se envía. `canal` y `tipo` se limitan a las categorías observadas en los archivos fuente. `etiquetas` debe ser una lista de textos. `id_usuario` debe existir en el padrón. Para un usuario con consentimiento negativo, `pais`, `estado` y `ciudad` se descartan y no aparecen en la respuesta.

## WebSocket

Ruta: `ws://localhost:3000/ws` con la misma cookie de sesión. Después de una escritura válida, se emite uno de estos eventos: `interaction.created`, `interaction.updated` o `interaction.deleted`. Cada mensaje contiene el resumen recalculado. La interfaz escucha el evento y vuelve a consultar `/api/dashboard/summary`; no envía operaciones de escritura desde el navegador.

## Tres demostraciones que se deben capturar

1. Ejecuta POST desde Postman con `id_usuario` válido. La respuesta debe ser `201`; captura Postman y el dashboard actualizado sin recargar.
2. Ejecuta PUT sobre el mismo `id_interaccion`, cambia `tipo`, `canal`, `tema` o `sentimiento`, y ajusta los campos relacionados. La respuesta debe ser `200`; captura el cambio y la gráfica actualizada.
3. Ejecuta DELETE sobre ese mismo ID. La respuesta debe ser `200`; captura cómo desaparece su contribución del dashboard.

Para demostrar REST, captura un GET histórico, su código `200` y la gráfica que consume la respuesta. Las consultas de usuarios usan Azure SQL y el CRUD de interacciones usa Azure Cosmos DB cuando los servicios están configurados. En Cosmos DB el elemento guarda `id` e `id_interaccion` con el mismo identificador y la partición predeterminada `/id_interaccion`.

