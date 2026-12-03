# COMMUNITY 360

Interfaz y API para el proyecto COMMUNITY 360. Los perfiles y sus métricas se leen desde Azure SQL, y las interacciones desde Azure Cosmos DB for NoSQL.

## Requisitos

- Node.js 22 o posterior.
- Python 3.10 o posterior con `openpyxl` (`python -m pip install openpyxl`).
- Los dos libros Excel del proyecto.
- Postman para las operaciones de alta, modificación y eliminación.

## Preparación

1. Ejecuta `npm install` y copia `.env.example` a `.env`. El preparador busca los libros en la carpeta `Downloads`; si están en otro sitio, configura `USERS_XLSX` e `INTERACTIONS_XLSX` en `.env`.
2. Genera un hash para la contraseña docente ejecutando `node scripts/hash-password.js`. Escribe en la consola la contraseña definida por los lineamientos del curso. Copia `TEACHER_PASSWORD_SALT` y `TEACHER_PASSWORD_HASH` que imprime el comando dentro de `.env`. La contraseña no se guarda en el proyecto.
3. Si no existe `data/seed.json`, genera la semilla de demostración con `python scripts/prepare_seed.py`.
4. Para usar Azure SQL, rellena `AZURE_SQL_SERVER`, `AZURE_SQL_DATABASE`, `AZURE_SQL_USER` y `AZURE_SQL_PASSWORD` en `.env`. Abre la base `community360` en Azure Query Editor y ejecuta `scripts/azure_schema.sql`.
5. Si las tres tablas están vacías, carga una vez los datos de demostración con `npm run seed:azure`. El comando se cancela si encuentra datos existentes para evitar duplicados. No carga interacciones.
6. Para Cosmos DB, configura `AZURE_COSMOS_ENDPOINT` y `AZURE_COSMOS_KEY` en `.env`. La base y contenedor predeterminados son `community360` y `interacciones`; la clave de partición predeterminada es `/id_interaccion`.
7. Inicia el servidor con `npm start` y abre `http://localhost:3000`. Cuando están configurados Azure SQL o Cosmos DB, el servidor carga usuarios e interacciones del servicio correspondiente; sin sus variables usa la semilla local.
8. En Postman importa `postman/Community360.postman_collection.json`. La colección mantiene la cookie de sesión obtenida al iniciar sesión. Configura `baseUrl` como `http://localhost:3000`.

El archivo `.env` se excluye del control de versiones. No compartas capturas que muestren su contenido.

## Flujo funcional

- El inicio de sesión acepta el usuario o correo docente configurado y valida la contraseña contra un hash scrypt.
- El dashboard pide los indicadores y el historial mediante rutas REST.
- El backend valida las operaciones de interacción. Solo después de guardarlas en Cosmos DB envía el evento por WebSocket.
- El dashboard recibe el evento y vuelve a consultar el resumen por REST. No incluye formularios para crear, cambiar o borrar interacciones.
- El endpoint `/api/health` indica qué origen usa para usuarios y para interacciones. En modo cloud, las altas, cambios y eliminaciones se guardan en el contenedor `interacciones` de Cosmos DB.

## API

La guía `docs/API.md` describe rutas, cuerpos, códigos HTTP, campos, privacidad y las tres demostraciones Postman (POST, PUT y DELETE).

## Datos y privacidad

La semilla se construye desde los Excel fuente. Las interacciones con usuarios ausentes quedan excluidas del dashboard; la preparación registra sus cantidades en el resumen de calidad. Se retiran los campos de ubicación de usuarios sin consentimiento y sus interacciones. El dashboard actual no muestra ubicaciones.

## Integración cloud

El adaptador de usuarios en `server.js` lee Azure SQL. El adaptador de interacciones usa Azure Cosmos DB for NoSQL y conserva el contrato REST. La cuenta es `community360-nagive-nosql`, la base `community360`, el contenedor `interacciones` y la clave de partición configurada por defecto `/id_interaccion`. La API quita metadatos internos de Cosmos (`_rid`, `_self`, `_etag`, `_attachments`, `_ts`) al cargar elementos. Las credenciales cloud deben agregarse solo mediante variables de entorno, nunca al frontend ni al repositorio.

El esquema inicial de Azure SQL está en `scripts/azure_schema.sql`. `npm run seed:azure` solo se usa si las tablas SQL están vacías; se cancela si ya contienen datos. La carga no toca Cosmos DB ni sus interacciones.

## Despliegue en Render

El archivo `render.yaml` configura un Web Service Node en el plan gratuito, con `npm install`, `npm start` y la revisión de salud `/api/health`. En Render, crea un Blueprint y conecta este repositorio con la rama `main`. Completa las variables secretas de docente, SQL y Cosmos cuando Render las solicite. En Azure SQL y Cosmos DB, autoriza las conexiones entrantes desde el servicio Render: SQL necesita reglas de firewall para su salida y Cosmos DB acepta IP o rangos CIDR permitidos. No habilites acceso amplio a todas las redes ni guardes claves en GitHub.

La aplicación incluye `data/seed.json` como respaldo local de desarrollo. En despliegue, los perfiles y métricas vienen de Azure SQL y las interacciones de Cosmos DB, por lo que las escrituras cloud sobreviven los reinicios del servicio.

