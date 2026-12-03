"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");
const sql = require("mssql");
const { CosmosClient } = require("@azure/cosmos");

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, "public");
const DATA = path.join(ROOT, "data");
const SEED_PATH = path.join(DATA, "seed.json");
const LOCAL_WRITES_PATH = path.join(DATA, "interactions.local.json");
const SESSION_COOKIE = "community360_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const ALLOWED_TYPES = new Set(["mensaje", "comentario", "reaccion", "respuesta_encuesta", "rsvp_evento"]);
const ALLOWED_CHANNELS = new Set(["telegram", "facebook", "instagram", "tiktok", "twitter/x", "discord"]);
const sessions = new Map();
const websocketClients = new Set();

function loadEnv() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index < 1) continue;
    const name = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[name] === undefined) process.env[name] = value;
  }
}
loadEnv();

class LocalStore {
  constructor() {
    if (!fs.existsSync(SEED_PATH)) {
      throw new Error("Falta data/seed.json. Ejecuta primero: python scripts/prepare_seed.py");
    }
    const seed = JSON.parse(fs.readFileSync(SEED_PATH, "utf8"));
    this.users = new Map(seed.users.map((user) => [user.id_usuario, user]));
    this.initialQuality = seed.quality;
    this.seedInteractions = new Map(seed.interactions.map((item) => [item.id_interaccion, item]));
    this.interactions = new Map(this.seedInteractions);
    this.userSource = "local-seed";
    this.interactionSource = "local-seed";
    this.sqlPool = null;
    this.cosmosClient = null;
    this.cosmosContainer = null;
    if (fs.existsSync(LOCAL_WRITES_PATH)) {
      const changes = JSON.parse(fs.readFileSync(LOCAL_WRITES_PATH, "utf8"));
      for (const id of changes.deleted || []) this.interactions.delete(id);
      for (const item of changes.upserts || []) this.interactions.set(item.id_interaccion, item);
    }
  }

  getUser(id) { return this.users.get(id) || null; }
  allUsers() { return [...this.users.values()]; }
  allInteractions() { return [...this.interactions.values()]; }

  async connectCosmos() {
    const names = ["AZURE_COSMOS_ENDPOINT", "AZURE_COSMOS_KEY"];
    const configured = names.filter((name) => Boolean(process.env[name]));
    if (configured.length === 0) {
      console.log("Interacciones desde la semilla local; Azure Cosmos DB no está configurado.");
      return;
    }
    const missing = names.filter((name) => !process.env[name]);
    if (missing.length) throw new Error(`Faltan variables para Azure Cosmos DB: ${missing.join(", ")}`);

    const databaseName = process.env.AZURE_COSMOS_DATABASE || "community360";
    const containerName = process.env.AZURE_COSMOS_CONTAINER || "interacciones";
    const partitionKeyPath = process.env.AZURE_COSMOS_PARTITION_KEY_PATH || "/id_interaccion";
    const client = new CosmosClient({ endpoint: process.env.AZURE_COSMOS_ENDPOINT, key: process.env.AZURE_COSMOS_KEY });
    const container = client.database(databaseName).container(containerName);
    try {
      const { resource: containerInfo } = await container.read();
      const partitionPaths = containerInfo?.partitionKey?.paths || [];
      if (!partitionPaths.includes(partitionKeyPath)) {
        throw new Error(`La ruta de partición configurada (${partitionKeyPath}) no coincide con la del contenedor (${partitionPaths.join(", ") || "no disponible"}).`);
      }
      const { resources } = await container.items.query({ query: "SELECT * FROM c" }).fetchAll();
      const interactions = resources.map((document) => {
        const { _rid, _self, _etag, _attachments, _ts, ...item } = document;
        if (!item.id_interaccion && item.id) item.id_interaccion = item.id;
        return item;
      }).filter((item) => item.id_interaccion);
      this.interactions = new Map(interactions.map((item) => [item.id_interaccion, item]));
      this.interactionSource = "azure-cosmos";
      this.cosmosClient = client;
      this.cosmosContainer = container;
      this.cosmosPartitionKeyPath = partitionKeyPath;
      console.log(`Interacciones cargadas desde Azure Cosmos DB: ${interactions.length} (base=${databaseName}; contenedor=${containerName}; partición=${partitionKeyPath}).`);
    } catch (error) {
      await client.dispose().catch(() => {});
      throw new Error(`No se pudo iniciar con Azure Cosmos DB. Revisa endpoint, clave, firewall, base y contenedor: ${error.message}`);
    }
  }

  cosmosDocument(item) {
    const document = {
      id: item.id_interaccion,
      id_interaccion: item.id_interaccion,
      timestamp_id: item.timestamp_id || `${item.timestamp}#${item.id_interaccion}`,
      id_usuario: item.id_usuario,
      timestamp: item.timestamp,
      canal: item.canal,
      tipo: item.tipo,
      texto: item.texto,
      tema: item.tema,
      sentimiento: item.sentimiento,
      idioma: item.idioma,
      dispositivo: item.dispositivo,
      longitud_texto: item.longitud_texto,
      reacciones_recibidas: item.reacciones_recibidas,
      etiquetas: item.etiquetas,
    };
    const user = this.getUser(item.id_usuario);
    if (user?.consentimiento_datos) {
      for (const field of ["pais", "estado", "ciudad"]) if (item[field] != null) document[field] = item[field];
      if (item.ubicacion) document.ubicacion = item.ubicacion;
    }
    return document;
  }

  async createInteraction(item) {
    if (this.cosmosContainer) {
      try { await this.cosmosContainer.items.create(this.cosmosDocument(item)); }
      catch (error) { if (error.code === 409) error.status = 409; throw error; }
    }
    this.interactions.set(item.id_interaccion, item);
    if (!this.cosmosContainer) {
      try { this.save(); }
      catch (error) { this.interactions.delete(item.id_interaccion); throw error; }
    }
  }

  async replaceInteraction(item) {
    if (this.cosmosContainer) {
      const document = this.cosmosDocument(item);
      await this.cosmosContainer.item(document.id, item.id_interaccion).replace(document);
    }
    const old = this.interactions.get(item.id_interaccion);
    this.interactions.set(item.id_interaccion, item);
    if (!this.cosmosContainer) {
      try { this.save(); }
      catch (error) { this.interactions.set(item.id_interaccion, old); throw error; }
    }
  }

  async deleteInteraction(item) {
    if (this.cosmosContainer) await this.cosmosContainer.item(item.id_interaccion, item.id_interaccion).delete();
    this.interactions.delete(item.id_interaccion);
    if (!this.cosmosContainer) {
      try { this.save(); }
      catch (error) { this.interactions.set(item.id_interaccion, item); throw error; }
    }
  }

  async connectAzureSql() {
    const names = ["AZURE_SQL_SERVER", "AZURE_SQL_DATABASE", "AZURE_SQL_USER", "AZURE_SQL_PASSWORD"];
    const configured = names.filter((name) => Boolean(process.env[name]));
    if (configured.length === 0) {
      console.log("Usuarios desde la semilla local; Azure SQL no está configurado.");
      return;
    }
    const missing = names.filter((name) => !process.env[name]);
    if (missing.length) throw new Error(`Faltan variables para Azure SQL: ${missing.join(", ")}`);

    const pool = new sql.ConnectionPool({
      server: process.env.AZURE_SQL_SERVER,
      database: process.env.AZURE_SQL_DATABASE,
      port: Number(process.env.AZURE_SQL_PORT || 1433),
      user: process.env.AZURE_SQL_USER,
      password: process.env.AZURE_SQL_PASSWORD,
      options: { encrypt: true, trustServerCertificate: false, enableArithAbort: true },
      pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
      connectionTimeout: 30000,
      requestTimeout: 30000,
    });

    try {
      await pool.connect();
      const result = await pool.request().query(`
        SELECT u.id_usuario, u.alias, u.fecha_ingreso, u.rango_edad, u.especie_fursona,
               u.interes_principal, u.plataforma_principal, u.es_artista, u.estatus,
               u.consentimiento_datos, m.mensajes_30d, m.reacciones_30d,
               m.eventos_asistidos, m.comisiones_compradas, m.sentimiento_promedio,
               m.ultima_actividad, l.pais, l.estado, l.ciudad, l.latitud, l.longitud,
               l.zona_horaria
        FROM dbo.Usuario AS u
        LEFT JOIN dbo.UsuarioMetricas AS m ON m.id_usuario = u.id_usuario
        LEFT JOIN dbo.UsuarioUbicacion AS l ON l.id_usuario = u.id_usuario
        ORDER BY u.id_usuario;
      `);
      if (result.recordset.length === 0) {
        throw new Error("Azure SQL conectó, pero dbo.Usuario está vacío. Ejecuta node scripts/seed-azure-sql.js después de crear las tablas.");
      }

      const dateOnly = (value) => value instanceof Date ? value.toISOString().slice(0, 10) : value;
      const users = result.recordset.map((row) => {
        const user = {
          id_usuario: row.id_usuario,
          alias: row.alias,
          fecha_ingreso: dateOnly(row.fecha_ingreso),
          rango_edad: row.rango_edad,
          especie_fursona: row.especie_fursona,
          interes_principal: row.interes_principal,
          plataforma_principal: row.plataforma_principal,
          es_artista: Boolean(row.es_artista),
          mensajes_30d: Number(row.mensajes_30d || 0),
          reacciones_30d: Number(row.reacciones_30d || 0),
          eventos_asistidos: Number(row.eventos_asistidos || 0),
          comisiones_compradas: Number(row.comisiones_compradas || 0),
          sentimiento_promedio: row.sentimiento_promedio == null ? null : Number(row.sentimiento_promedio),
          ultima_actividad: dateOnly(row.ultima_actividad),
          estatus: row.estatus,
          consentimiento_datos: Boolean(row.consentimiento_datos),
        };
        if (user.consentimiento_datos && [row.pais, row.estado, row.ciudad, row.latitud, row.longitud, row.zona_horaria].some((value) => value != null)) {
          user.ubicacion = {
            pais: row.pais,
            estado: row.estado,
            ciudad: row.ciudad,
            latitud: row.latitud == null ? null : Number(row.latitud),
            longitud: row.longitud == null ? null : Number(row.longitud),
            zona_horaria: row.zona_horaria,
          };
        }
        return user;
      });
      this.users = new Map(users.map((user) => [user.id_usuario, user]));
      this.userSource = "azure-sql";
      this.sqlPool = pool;
      console.log(`Usuarios y métricas cargados desde Azure SQL: ${users.length}.`);
    } catch (error) {
      await pool.close().catch(() => {});
      throw new Error(`No se pudo iniciar con Azure SQL. Revisa credenciales, firewall y las tablas del esquema: ${error.message}`);
    }
  }

  save() {
    fs.mkdirSync(DATA, { recursive: true });
    const tmp = `${LOCAL_WRITES_PATH}.tmp`;
    const current = this.interactions;
    const upserts = [...current.values()].filter((item) => {
      const original = this.seedInteractions.get(item.id_interaccion);
      return !original || JSON.stringify(original) !== JSON.stringify(item);
    });
    const deleted = [...this.seedInteractions.keys()].filter((id) => !current.has(id));
    fs.writeFileSync(tmp, JSON.stringify({ upserts, deleted }, null, 2), "utf8");
    fs.renameSync(tmp, LOCAL_WRITES_PATH);
  }

  quality() {
    const users = this.allUsers();
    const profileGeoWithoutConsent = users.filter((u) => !u.consentimiento_datos && u.ubicacion).length;
    const interactionGeoWithoutConsent = this.allInteractions().filter((item) => {
      const user = this.getUser(item.id_usuario);
      return user && !user.consentimiento_datos && [item.pais, item.estado, item.ciudad].some((value) => value != null && value !== "");
    }).length;
    return {
      ...this.initialQuality,
      interacciones_en_dashboard: this.interactions.size,
      ubicaciones_persistidas_sin_consentimiento: profileGeoWithoutConsent + interactionGeoWithoutConsent,
      geografia_perfil_sin_consentimiento: profileGeoWithoutConsent,
      geografia_interaccion_sin_consentimiento: interactionGeoWithoutConsent,
      almacenamiento: `usuarios=${this.userSource}; interacciones=${this.interactionSource}`,
    };
  }
}

const store = new LocalStore();

function json(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(body);
}

function readBody(req, maxBytes = 100_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (Buffer.byteLength(data) > maxBytes) {
        reject(Object.assign(new Error("El cuerpo supera el límite permitido."), { status: 413 }));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch { reject(Object.assign(new Error("El cuerpo debe ser JSON válido."), { status: 400 })); }
    });
    req.on("error", reject);
  });
}

function cookieValue(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function currentSession(req) {
  const token = cookieValue(req, SESSION_COOKIE);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(token);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session;
}

function isAuthenticated(req) { return Boolean(currentSession(req)); }

function cleanGeo(item, user) {
  const result = { ...item };
  if (!user?.consentimiento_datos) {
    delete result.pais;
    delete result.estado;
    delete result.ciudad;
    delete result.ubicacion;
  }
  return result;
}

function toPublicUser(user) {
  const { ubicacion, ...profile } = user;
  return profile;
}

function toPublicInteraction(item) {
  const safe = cleanGeo(item, store.getUser(item.id_usuario));
  return { ...safe, usuario_alias: store.getUser(item.id_usuario)?.alias || null };
}

function filteredInteractions({ tipo, canal, tema, search, from, to } = {}) {
  const q = (search || "").trim().toLocaleLowerCase("es");
  return store.allInteractions().filter((item) => {
    const user = store.getUser(item.id_usuario);
    if (tipo && item.tipo !== tipo) return false;
    if (canal && item.canal !== canal) return false;
    if (tema && item.tema !== tema) return false;
    if (from && item.timestamp.slice(0, 10) < from) return false;
    if (to && item.timestamp.slice(0, 10) > to) return false;
    if (q && ![item.id_interaccion, item.id_usuario, item.tema, item.tipo, item.canal, item.texto].some((v) => String(v || "").toLocaleLowerCase("es").includes(q))) return false;
    return Boolean(user);
  }).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

function countsBy(items, key) {
  const result = new Map();
  for (const item of items) {
    const value = item[key] || "sin dato";
    result.set(value, (result.get(value) || 0) + 1);
  }
  return [...result.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "es"));
}

function makeSummary(filters = {}) {
  const interactions = filteredInteractions(filters);
  const users = store.allUsers();
  const usersByStatus = countsBy(users, "estatus");
  const sentiments = interactions.filter((item) => Number.isFinite(Number(item.sentimiento))).map((item) => Number(item.sentimiento));
  const participantCounts = new Map();
  for (const item of interactions) participantCounts.set(item.id_usuario, (participantCounts.get(item.id_usuario) || 0) + 1);
  const participants = [...participantCounts.entries()].map(([id_usuario, count]) => ({
    id_usuario,
    alias: store.getUser(id_usuario)?.alias || "",
    count,
  })).sort((a, b) => b.count - a.count).slice(0, 10);
  return {
    generated_at: new Date().toISOString(),
    period: { from: filters.from || null, to: filters.to || null },
    totals: { users: users.length, interactions: interactions.length },
    users_by_status: usersByStatus,
    interactions_by_type: countsBy(interactions, "tipo"),
    interactions_by_channel: countsBy(interactions, "canal"),
    interactions_by_topic: countsBy(interactions, "tema").slice(0, 8),
    average_sentiment: sentiments.length ? Number((sentiments.reduce((a, b) => a + b, 0) / sentiments.length).toFixed(3)) : null,
    sentiment_count: sentiments.length,
    participation_by_user: participants,
    source: store.quality().almacenamiento,
  };
}

function positiveInteger(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

function stringField(value, name, maxLength, required = true) {
  if (typeof value !== "string") {
    if (!required && value == null) return null;
    throw Object.assign(new Error(`${name} debe ser texto.`), { status: 422 });
  }
  const result = value.trim();
  if (!result && required) throw Object.assign(new Error(`${name} es obligatorio.`), { status: 422 });
  if (result.length > maxLength) throw Object.assign(new Error(`${name} supera ${maxLength} caracteres.`), { status: 422 });
  return result || null;
}

function numberField(value, name, { min = -Infinity, max = Infinity, integer = false } = {}) {
  const number = value;
  if (typeof value !== "number") {
    throw Object.assign(new Error(`${name} debe enviarse como número.`), { status: 422 });
  }
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw Object.assign(new Error(`${name} debe ser ${integer ? "un entero" : "un número"} entre ${min} y ${max}.`), { status: 422 });
  }
  return number;
}

function validateInteraction(body, existing = null) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw Object.assign(new Error("El cuerpo debe ser un objeto JSON."), { status: 422 });
  }
  const merged = existing ? { ...existing, ...body } : body;
  const id_interaccion = stringField(merged.id_interaccion, "id_interaccion", 80);
  const id_usuario = stringField(merged.id_usuario, "id_usuario", 10);
  const user = store.getUser(id_usuario);
  if (!user) throw Object.assign(new Error("id_usuario no existe en el padrón; la interacción se rechazó."), { status: 422 });
  const timestamp = stringField(merged.timestamp, "timestamp", 40);
  const parsedDate = new Date(timestamp);
  if (Number.isNaN(parsedDate.getTime()) || !/(Z|[+-]\d{2}:?\d{2})$/i.test(timestamp)) {
    throw Object.assign(new Error("timestamp debe incluir zona horaria y ser ISO-8601."), { status: 422 });
  }
  const canal = stringField(merged.canal, "canal", 80).toLocaleLowerCase("es");
  const tipo = stringField(merged.tipo, "tipo", 80).toLocaleLowerCase("es");
  if (!ALLOWED_CHANNELS.has(canal)) throw Object.assign(new Error("canal no pertenece a las categorías observadas."), { status: 422 });
  if (!ALLOWED_TYPES.has(tipo)) throw Object.assign(new Error("tipo no pertenece a las categorías observadas."), { status: 422 });
  const texto = stringField(merged.texto, "texto", 20_000, false);
  const longitud_texto = numberField(merged.longitud_texto, "longitud_texto", { min: 0, max: 20_000, integer: true });
  if (texto !== null && [...texto].length !== longitud_texto) {
    throw Object.assign(new Error("longitud_texto debe coincidir con la longitud del texto."), { status: 422 });
  }
  const tags = merged.etiquetas;
  if (!Array.isArray(tags) || tags.length > 30 || tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 80)) {
    throw Object.assign(new Error("etiquetas debe ser una lista de hasta 30 textos no vacíos."), { status: 422 });
  }
  const item = {
    id_interaccion,
    id_usuario,
    timestamp: parsedDate.toISOString(),
    canal,
    tipo,
    texto,
    tema: stringField(merged.tema, "tema", 120, false)?.toLocaleLowerCase("es") || null,
    sentimiento: numberField(merged.sentimiento, "sentimiento", { min: -1, max: 1 }),
    idioma: stringField(merged.idioma, "idioma", 16).toLocaleLowerCase("es"),
    dispositivo: stringField(merged.dispositivo, "dispositivo", 80).toLocaleLowerCase("es"),
    longitud_texto,
    reacciones_recibidas: numberField(merged.reacciones_recibidas, "reacciones_recibidas", { min: 0, max: Number.MAX_SAFE_INTEGER, integer: true }),
    etiquetas: tags.map((tag) => tag.trim()),
  };
  if (user.consentimiento_datos) {
    if (merged.ubicacion && typeof merged.ubicacion === "object" && !Array.isArray(merged.ubicacion)) {
      item.ubicacion = Object.fromEntries(["pais", "estado", "ciudad"].filter((field) => typeof merged.ubicacion[field] === "string" && merged.ubicacion[field].trim()).map((field) => [field, merged.ubicacion[field].trim()]));
    }
    for (const field of ["pais", "estado", "ciudad"]) {
      const value = stringField(merged[field], field, 100, false);
      if (value !== null) item[field] = value;
    }
  }
  return item;
}

function encodeWsFrame(data, opcode = 0x1) {
  const payload = Buffer.from(data);
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function broadcast(payload) {
  const frame = encodeWsFrame(JSON.stringify(payload));
  for (const client of websocketClients) {
    if (client.destroyed || !client.writable) websocketClients.delete(client);
    else client.write(frame);
  }
}

function sendSummaryChange(event, interaction) {
  broadcast({
    type: event,
    interaction: toPublicInteraction(interaction),
    summary: makeSummary(),
    at: new Date().toISOString(),
  });
}

function sendFile(res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const file = path.resolve(PUBLIC, `.${decodeURIComponent(requested)}`);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("No encontrado");
  }
  const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml" }[path.extname(file)] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).pipe(res);
}

function parseRoute(req) {
  return new URL(req.url, `http://${req.headers.host || "localhost"}`);
}

async function handle(req, res) {
  const url = parseRoute(req);
  const route = url.pathname;
  if (!route.startsWith("/api/")) return sendFile(res, route);
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Allow": "GET, POST, PUT, DELETE, OPTIONS" });
    return res.end();
  }
  if (route === "/api/health" && req.method === "GET") {
    return json(res, 200, { status: "ok", app: "COMMUNITY 360", user_store: store.userSource, interaction_store: store.interactionSource });
  }
  if (route === "/api/auth/login" && req.method === "POST") {
    const body = await readBody(req);
    const login = String(body.login || "").trim().toLocaleLowerCase("es");
    const username = String(process.env.TEACHER_USERNAME || "lizandro.reyes").toLocaleLowerCase("es");
    const email = String(process.env.TEACHER_EMAIL || "lizandro.reyes@utmetropolitana.edu.mx").toLocaleLowerCase("es");
    const salt = process.env.TEACHER_PASSWORD_SALT || "";
    const expectedHash = process.env.TEACHER_PASSWORD_HASH || "";
    if (!salt || !/^[a-f0-9]{128}$/i.test(expectedHash)) {
      return json(res, 503, { error: "La cuenta docente aún no está configurada. Consulta README.md." });
    }
    const enteredHash = crypto.scryptSync(String(body.password || ""), salt, 64);
    const storedHash = Buffer.from(expectedHash, "hex");
    const loginValid = login === username || login === email;
    const passwordValid = storedHash.length === enteredHash.length && crypto.timingSafeEqual(storedHash, enteredHash);
    if (!loginValid || !passwordValid) return json(res, 401, { error: "Usuario o contraseña incorrectos." });
    const token = crypto.randomBytes(32).toString("hex");
    sessions.set(token, { username, expiresAt: Date.now() + SESSION_TTL_MS });
    const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
    return json(res, 200, { user: { username, email }, expires_in_seconds: SESSION_TTL_MS / 1000 }, {
      "Set-Cookie": `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
    });
  }
  if (route === "/api/auth/logout" && req.method === "POST") {
    const token = cookieValue(req, SESSION_COOKIE);
    if (token) sessions.delete(token);
    return json(res, 200, { message: "Sesión cerrada." }, { "Set-Cookie": `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0` });
  }
  if (route === "/api/auth/me" && req.method === "GET") {
    const session = currentSession(req);
    if (!session) return json(res, 401, { error: "Se requiere iniciar sesión." });
    return json(res, 200, { user: { username: session.username, email: process.env.TEACHER_EMAIL || "lizandro.reyes@utmetropolitana.edu.mx" } });
  }
  if (!isAuthenticated(req)) return json(res, 401, { error: "Se requiere iniciar sesión." });

  if (route === "/api/dashboard/summary" && req.method === "GET") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    return json(res, 200, makeSummary({ from, to }));
  }
  if (route === "/api/quality" && req.method === "GET") {
    return json(res, 200, store.quality());
  }
  if (route === "/api/users" && req.method === "GET") {
    const search = (url.searchParams.get("search") || "").trim().toLocaleLowerCase("es");
    const status = url.searchParams.get("estatus");
    const limit = positiveInteger(url.searchParams.get("limit"), 20, 100);
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const filtered = store.allUsers().filter((user) => {
      if (status && user.estatus !== status) return false;
      return !search || [user.id_usuario, user.alias, user.interes_principal, user.plataforma_principal].some((value) => String(value || "").toLocaleLowerCase("es").includes(search));
    });
    return json(res, 200, { total: filtered.length, limit, offset, items: filtered.slice(offset, offset + limit).map(toPublicUser) });
  }
  if (route === "/api/interactions" && req.method === "GET") {
    const limit = positiveInteger(url.searchParams.get("limit"), 30, 100);
    const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);
    const filtered = filteredInteractions({
      tipo: url.searchParams.get("tipo"), canal: url.searchParams.get("canal"),
      tema: url.searchParams.get("tema"), search: url.searchParams.get("search"),
      from: url.searchParams.get("from"), to: url.searchParams.get("to"),
    });
    return json(res, 200, { total: filtered.length, limit, offset, items: filtered.slice(offset, offset + limit).map(toPublicInteraction) });
  }
  if (route === "/api/interactions" && req.method === "POST") {
    const body = await readBody(req);
    const item = validateInteraction(body);
    if (store.interactions.has(item.id_interaccion)) return json(res, 409, { error: "id_interaccion ya existe." });
    await store.createInteraction(item);
    sendSummaryChange("interaction.created", item);
    return json(res, 201, { message: "Interacción creada.", item: toPublicInteraction(item) });
  }
  const interactionRoute = route.match(/^\/api\/interactions\/([^/]+)$/);
  if (interactionRoute && req.method === "PUT") {
    const id = decodeURIComponent(interactionRoute[1]);
    const old = store.interactions.get(id);
    if (!old) return json(res, 404, { error: "Interacción no encontrada." });
    const body = await readBody(req);
    const item = validateInteraction({ ...body, id_interaccion: id }, old);
    await store.replaceInteraction(item);
    sendSummaryChange("interaction.updated", item);
    return json(res, 200, { message: "Interacción actualizada.", item: toPublicInteraction(item) });
  }
  if (interactionRoute && req.method === "DELETE") {
    const id = decodeURIComponent(interactionRoute[1]);
    const old = store.interactions.get(id);
    if (!old) return json(res, 404, { error: "Interacción no encontrada." });
    await store.deleteInteraction(old);
    sendSummaryChange("interaction.deleted", old);
    return json(res, 200, { message: "Interacción eliminada.", id_interaccion: id });
  }
  return json(res, 404, { error: "Ruta no encontrada." });
}

const server = http.createServer((req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  handle(req, res).catch((error) => {
    if (res.headersSent || res.destroyed) return;
    const status = error.status || 500;
    json(res, status, { error: status === 500 ? "Ocurrió un error al procesar la solicitud." : error.message });
  });
});

server.on("upgrade", (req, socket) => {
  const url = parseRoute(req);
  if (url.pathname !== "/ws" || !isAuthenticated(req) || !req.headers["sec-websocket-key"]) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "\r\n"].join("\r\n"));
  websocketClients.add(socket);
  socket.write(encodeWsFrame(JSON.stringify({ type: "connected", at: new Date().toISOString() })));
  socket.on("data", (buffer) => {
    if (buffer.length < 2) return;
    const opcode = buffer[0] & 0x0f;
    if (opcode === 0x8) {
      websocketClients.delete(socket);
      socket.end(encodeWsFrame(Buffer.alloc(0), 0x8));
    } else if (opcode === 0x9) {
      socket.write(encodeWsFrame(buffer.subarray(2), 0x0a));
    }
  });
  socket.on("close", () => websocketClients.delete(socket));
  socket.on("error", () => websocketClients.delete(socket));
});

const port = Number(process.env.PORT || 3000);
async function startServer() {
  await store.connectAzureSql();
  await store.connectCosmos();
  server.listen(port, "0.0.0.0", () => {
    console.log(`COMMUNITY 360 disponible en http://localhost:${port}`);
    console.log(`Persistencia: usuarios=${store.userSource}; interacciones=${store.interactionSource}.`);
  });
}

startServer().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

