"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");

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
    if (fs.existsSync(LOCAL_WRITES_PATH)) {
      const changes = JSON.parse(fs.readFileSync(LOCAL_WRITES_PATH, "utf8"));
      for (const id of changes.deleted || []) this.interactions.delete(id);
      for (const item of changes.upserts || []) this.interactions.set(item.id_interaccion, item);
    }
  }

  getUser(id) { return this.users.get(id) || null; }
  allUsers() { return [...this.users.values()]; }
  allInteractions() { return [...this.interactions.values()]; }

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
      almacenamiento: "local-temporal",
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
    return json(res, 200, { status: "ok", app: "COMMUNITY 360", persistence: "local-temporal" });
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
    store.interactions.set(item.id_interaccion, item);
    try { store.save(); } catch (error) { store.interactions.delete(item.id_interaccion); throw error; }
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
    store.interactions.set(id, item);
    try { store.save(); } catch (error) { store.interactions.set(id, old); throw error; }
    sendSummaryChange("interaction.updated", item);
    return json(res, 200, { message: "Interacción actualizada.", item: toPublicInteraction(item) });
  }
  if (interactionRoute && req.method === "DELETE") {
    const id = decodeURIComponent(interactionRoute[1]);
    const old = store.interactions.get(id);
    if (!old) return json(res, 404, { error: "Interacción no encontrada." });
    store.interactions.delete(id);
    try { store.save(); } catch (error) { store.interactions.set(id, old); throw error; }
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
server.listen(port, "0.0.0.0", () => {
  console.log(`COMMUNITY 360 disponible en http://localhost:${port}`);
  console.log("Persistencia actual: archivo local temporal; Azure SQL y DynamoDB se integrarán después.");
});
