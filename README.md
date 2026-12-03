# COMMUNITY 360

Interfaz y API de desarrollo para el proyecto COMMUNITY 360. Este prototipo usa los libros de datos proporcionados, aplica la relación entre usuario e interacción y respeta el consentimiento geográfico. En esta etapa todavía no se conecta a Azure SQL ni a Amazon DynamoDB.

## Requisitos

- Node.js 18 o posterior.
- Python 3.10 o posterior con `openpyxl` (`python -m pip install openpyxl`).
- Los dos libros Excel del proyecto.
- Postman para las operaciones de alta, modificación y eliminación.

## Preparación

1. Copia `.env.example` a `.env`. El preparador busca los libros en la carpeta `Downloads`; si están en otro sitio, configura `USERS_XLSX` e `INTERACTIONS_XLSX` en `.env`.
2. Genera un hash para la contraseña docente ejecutando `node scripts/hash-password.js`. Escribe en la consola la contraseña definida por los lineamientos del curso. Copia `TEACHER_PASSWORD_SALT` y `TEACHER_PASSWORD_HASH` que imprime el comando dentro de `.env`. La contraseña no se guarda en el proyecto.
3. Genera la semilla local ejecutando `python scripts/prepare_seed.py`.
4. Inicia el servidor con `node server.js` y abre `http://localhost:3000`.
5. En Postman importa `postman/Community360.postman_collection.json`. La colección mantiene la cookie de sesión obtenida al iniciar sesión. Configura `baseUrl` como `http://localhost:3000`.

El archivo `.env` se excluye del control de versiones. No compartas capturas que muestren su contenido.

## Flujo funcional

- El inicio de sesión acepta el usuario o correo docente configurado y valida la contraseña contra un hash scrypt.
- El dashboard pide los indicadores y el historial mediante rutas REST.
- El backend valida las operaciones de interacción. Solo después de guardar una operación local válida envía el evento por WebSocket.
- El dashboard recibe el evento y vuelve a consultar el resumen por REST. No incluye formularios para crear, cambiar o borrar interacciones.
- Las escrituras temporales se guardan en `data/interactions.local.json`. Es un adaptador de desarrollo; se reemplazará por Azure SQL para usuarios y métricas, y DynamoDB para interacciones.

## API

La guía `docs/API.md` describe rutas, cuerpos, códigos HTTP, campos, privacidad y las tres demostraciones Postman (POST, PUT y DELETE).

## Datos y privacidad

La semilla se construye desde los Excel fuente. Las interacciones con usuarios ausentes quedan excluidas del dashboard; la preparación registra sus cantidades en el resumen de calidad. Se retiran los campos de ubicación de usuarios sin consentimiento y sus interacciones. El dashboard actual no muestra ubicaciones.

## Integración cloud posterior

El almacenamiento local está detrás de `LocalStore` en `server.js`. Al conectar Azure SQL y DynamoDB, se conserva el contrato REST: perfiles, métricas y consentimiento se consultan en Azure; los elementos de interacción se escriben en DynamoDB después de validar `id_usuario`. Las credenciales cloud deben agregarse solo mediante variables de entorno o identidad administrada, nunca al frontend.

El esquema inicial de Azure SQL está en `scripts/azure_schema.sql`. Este archivo crea `Usuario`, `UsuarioMetricas` y `UsuarioUbicacion`; no carga filas. Ejecuta la carga cloud del ETL únicamente después de configurar también AWS.

## Despliegue en Render

El archivo `render.yaml` configura un Web Service Node en el plan gratuito, con `npm install`, `npm start` y la revisión de salud `/api/health`. En Render, crea un Blueprint y conecta este repositorio con la rama `main`. Al solicitar las variables secretas, genera los valores en tu equipo ejecutando `node scripts/hash-password.js` en una terminal interactiva y pega la sal y el hash en los campos `TEACHER_PASSWORD_SALT` y `TEACHER_PASSWORD_HASH` de Render. No los agregues al repositorio.

La aplicación incluye `data/seed.json`, por lo que puede mostrar el conjunto de demostración desplegada. Render Free usa almacenamiento temporal: las interacciones escritas en `data/interactions.local.json` se reinician cuando el servicio se duerme, reinicia o se vuelve a desplegar. El plan gratuito puede tardar alrededor de un minuto en reactivarse tras estar inactivo. Para conservar cambios de forma duradera, conecta Azure SQL y DynamoDB antes de usarla como sistema persistente.
