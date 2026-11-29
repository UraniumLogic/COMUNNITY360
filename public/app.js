"use strict";

const $ = (selector) => document.querySelector(selector);
const state = { summary: null, userOffset: 0, userTotal: 0, userLimit: 20, ws: null, toastTimer: null };
const viewMeta = {
  overview: ["Panorama de comunidad", "RESUMEN"],
  users: ["Usuarios", "USUARIOS"],
  interactions: ["Interacciones", "INTERACCIONES"],
  quality: ["Calidad y privacidad", "CALIDAD Y PRIVACIDAD"],
};
const typeLabels = {
  mensaje: "Mensaje", comentario: "Comentario", reaccion: "Reacción",
  respuesta_encuesta: "Respuesta de encuesta", rsvp_evento: "Confirmación de evento",
};
const statusLabels = { activo: "Activo", en_riesgo: "En riesgo", inactivo: "Inactivo" };
const statusColors = { en_riesgo: "#bd827d", activo: "#9aa894", inactivo: "#d7bd99" };

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (response.status === 204) return null;
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `La solicitud respondió ${response.status}.`);
  return body;
}

function number(value) {
  return new Intl.NumberFormat("es-MX").format(Number(value || 0));
}

function dateLabel(value) {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : new Intl.DateTimeFormat("es-MX", { dateStyle: "medium", timeStyle: "short" }).format(d);
}

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
}

function showLogin() {
  $("#login-screen").classList.remove("hidden");
  $("#app-screen").classList.add("hidden");
  disconnectSocket();
}

function showApp() {
  $("#login-screen").classList.add("hidden");
  $("#app-screen").classList.remove("hidden");
  navigate("overview");
  connectSocket();
  refreshAll();
}

function navigate(view) {
  for (const section of document.querySelectorAll(".view-section")) section.classList.add("hidden");
  $(`#view-${view}`)?.classList.remove("hidden");
  for (const button of document.querySelectorAll(".nav-item")) button.classList.toggle("active", button.dataset.view === view);
  $("#page-title").textContent = viewMeta[view][0];
  $("#breadcrumb").textContent = viewMeta[view][1];
  if (view === "users") loadUsers();
  if (view === "interactions") loadInteractions();
  if (view === "quality") loadQuality();
}

function makeMetric(label, value, caption, icon) {
  const card = document.createElement("article");
  card.className = "metric-card";
  const top = document.createElement("div");
  top.className = "metric-top";
  const title = document.createElement("span");
  title.textContent = label;
  const glyph = document.createElement("span");
  glyph.className = "metric-icon";
  glyph.textContent = icon;
  top.append(title, glyph);
  const numberEl = document.createElement("div");
  numberEl.className = "metric-value";
  numberEl.textContent = value;
  const foot = document.createElement("div");
  foot.className = "metric-caption";
  foot.textContent = caption;
  card.append(top, numberEl, foot);
  return card;
}

function renderCards(summary) {
  const risk = summary.users_by_status.find((x) => x.label === "en_riesgo")?.count || 0;
  const sentiment = summary.average_sentiment;
  const mood = sentiment === null ? "Sin valores disponibles" : sentiment < -0.15 ? "Tendencia negativa" : sentiment > 0.15 ? "Tendencia positiva" : "Cercano al punto neutral";
  const cards = [
    makeMetric("Usuarios registrados", number(summary.totals.users), "Perfiles en el padrón", "◎"),
    makeMetric("Interacciones", number(summary.totals.interactions), "Registros con usuario válido", "✳"),
    makeMetric("En riesgo", number(risk), "Estatus reportado en el perfil", "♡"),
    makeMetric("Sentimiento promedio", sentiment === null ? "—" : Number(sentiment).toFixed(2), mood, "↗"),
  ];
  $("#overview-cards").replaceChildren(...cards);
  $("#updated-at").textContent = `Resumen consultado ${dateLabel(summary.generated_at)} · Las interacciones nuevas se actualizan en vivo.`;
}

function renderBars(target, rows, formatter = (label) => label) {
  const root = $(target);
  root.replaceChildren();
  if (!rows?.length) {
    root.append(empty("No hay datos para este filtro."));
    return;
  }
  const max = Math.max(1, ...rows.map((row) => row.count));
  for (const row of rows) {
    const line = document.createElement("div");
    line.className = "bar-row";
    const label = document.createElement("span");
    label.className = "bar-label";
    label.textContent = formatter(row.label);
    const track = document.createElement("span");
    track.className = "bar-track";
    const fill = document.createElement("span");
    fill.className = "bar-fill";
    fill.style.width = `${Math.max(3, (row.count / max) * 100)}%`;
    track.append(fill);
    const value = document.createElement("span");
    value.className = "bar-value";
    value.textContent = number(row.count);
    line.append(label, track, value);
    root.append(line);
  }
}

function renderStatus(rows) {
  const root = $("#status-chart");
  root.replaceChildren();
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  const ordered = ["en_riesgo", "activo", "inactivo"].map((status) => ({ label: status, count: rows.find((x) => x.label === status)?.count || 0 }));
  let cursor = 0;
  const segments = ordered.map((row) => {
    const start = cursor;
    cursor += total ? (row.count / total) * 100 : 0;
    return `${statusColors[row.label]} ${start}% ${cursor}%`;
  }).join(", ");
  const donut = document.createElement("div");
  donut.className = "donut-ring";
  donut.style.background = total ? `conic-gradient(${segments})` : "#eee8e0";
  const hole = document.createElement("div");
  hole.className = "donut-hole";
  const totalEl = document.createElement("strong");
  totalEl.textContent = number(total);
  const caption = document.createElement("small");
  caption.textContent = "usuarios";
  hole.append(totalEl, caption);
  donut.append(hole);
  const legend = document.createElement("div");
  legend.className = "legend";
  for (const row of ordered) {
    const line = document.createElement("div");
    line.className = "legend-row";
    const dot = document.createElement("i");
    dot.style.background = statusColors[row.label];
    const label = document.createElement("span");
    label.textContent = statusLabels[row.label];
    const count = document.createElement("b");
    count.textContent = number(row.count);
    line.append(dot, label, count);
    legend.append(line);
  }
  root.append(donut, legend);
}

function empty(message) {
  const el = document.createElement("div");
  el.className = "empty-state";
  el.textContent = message;
  return el;
}

function makeTable(headers, rows) {
  const table = document.createElement("table");
  table.className = "data-table";
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of headers) {
    const th = document.createElement("th");
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = document.createElement("tbody");
  for (const row of rows) {
    const tr = document.createElement("tr");
    for (const value of row) {
      const td = document.createElement("td");
      if (value instanceof Node) td.append(value);
      else td.textContent = value == null ? "—" : String(value);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  return table;
}

function statusBadge(status) {
  const span = document.createElement("span");
  span.className = `status-pill ${status === "en_riesgo" ? "risk" : status === "inactivo" ? "inactive" : ""}`;
  span.textContent = statusLabels[status] || status || "Sin dato";
  return span;
}

function renderParticipants(rows) {
  const target = $("#participants-table");
  if (!rows.length) return target.replaceChildren(empty("No hay interacciones para este periodo."));
  const values = rows.map((item) => {
    const person = document.createElement("div");
    person.className = "person-cell";
    const avatar = document.createElement("span");
    avatar.className = "person-mini";
    avatar.textContent = (item.alias || item.id_usuario || "?").slice(0, 1).toLocaleUpperCase("es");
    const name = document.createElement("span");
    name.textContent = item.alias || item.id_usuario;
    person.append(avatar, name);
    return [person, item.id_usuario, number(item.count)];
  });
  target.replaceChildren(makeTable(["Perfil", "ID", "Interacciones"], values));
}

function renderOverview(summary) {
  state.summary = summary;
  renderCards(summary);
  renderBars("#type-chart", summary.interactions_by_type, (label) => typeLabels[label] || label);
  renderStatus(summary.users_by_status);
  renderBars("#channel-chart", summary.interactions_by_channel);
  renderBars("#topic-chart", summary.interactions_by_topic);
  renderParticipants(summary.participation_by_user);
}

async function loadOverview() {
  const params = new URLSearchParams(new FormData($("#date-filter")));
  for (const [key, value] of [...params.entries()]) if (!value) params.delete(key);
  const summary = await api(`/api/dashboard/summary${params.size ? `?${params}` : ""}`);
  renderOverview(summary);
}

async function loadUsers() {
  const form = new FormData($("#user-filter"));
  const params = new URLSearchParams({ limit: String(state.userLimit), offset: String(state.userOffset) });
  if (form.get("search")) params.set("search", form.get("search"));
  if (form.get("estatus")) params.set("estatus", form.get("estatus"));
  const result = await api(`/api/users?${params}`);
  state.userTotal = result.total;
  $("#users-count").textContent = `${number(result.total)} perfiles encontrados`;
  $("#users-page").textContent = result.total ? `${state.userOffset + 1}–${Math.min(state.userOffset + result.items.length, result.total)} de ${number(result.total)}` : "Sin resultados";
  $("#users-prev").disabled = state.userOffset <= 0;
  $("#users-next").disabled = state.userOffset + state.userLimit >= result.total;
  if (!result.items.length) return $("#users-table").replaceChildren(empty("No se encontraron perfiles."));
  const rows = result.items.map((user) => [user.id_usuario, user.alias, user.interes_principal, user.plataforma_principal, statusBadge(user.estatus), user.consentimiento_datos ? "Sí" : "No"]);
  $("#users-table").replaceChildren(makeTable(["ID", "Alias", "Interés principal", "Plataforma", "Estatus", "Consentimiento"], rows));
}

async function loadInteractions() {
  const form = new FormData($("#interaction-filter"));
  const params = new URLSearchParams({ limit: "40", offset: "0" });
  for (const key of ["search", "tipo"]) if (form.get(key)) params.set(key, form.get(key));
  const result = await api(`/api/interactions?${params}`);
  $("#interactions-count").textContent = `${number(result.total)} interacciones válidas`;
  if (!result.items.length) return $("#interactions-table").replaceChildren(empty("No hay interacciones que coincidan con estos filtros."));
  const rows = result.items.map((item) => [
    dateLabel(item.timestamp), item.usuario_alias || item.id_usuario, item.id_usuario,
    typeLabels[item.tipo] || item.tipo, item.canal, item.tema || "—",
    item.sentimiento == null ? "—" : Number(item.sentimiento).toFixed(2),
  ]);
  $("#interactions-table").replaceChildren(makeTable(["Fecha", "Usuario", "ID usuario", "Tipo", "Canal", "Tema", "Sentimiento"], rows));
}

async function loadQuality() {
  const q = await api("/api/quality");
  const cards = [
    makeMetric("Usuarios de origen", number(q.usuarios_origen), "Perfiles revisados", "◎"),
    makeMetric("Interacciones válidas", number(q.interacciones_validas), "Con usuario existente", "✳"),
    makeMetric("Referencias huérfanas", number(q.interacciones_huerfanas), "Aisladas para revisión", "⌁"),
    makeMetric("Sin consentimiento", number(q.usuarios_sin_consentimiento), "Ubicación retirada", "♡"),
  ];
  $("#quality-cards").replaceChildren(...cards);
  const failed = q.ubicaciones_persistidas_sin_consentimiento !== 0;
  const check = $("#privacy-check");
  check.classList.toggle("fail", failed);
  check.textContent = failed ? "Revisión pendiente: se encontró ubicación en un perfil sin consentimiento." : "Revisión local correcta: ningún perfil sin consentimiento conserva ubicación en la semilla de la aplicación.";
}

async function refreshAll() {
  try {
    await loadOverview();
    if (!$("#view-users").classList.contains("hidden")) await loadUsers();
    if (!$("#view-interactions").classList.contains("hidden")) await loadInteractions();
    if (!$("#view-quality").classList.contains("hidden")) await loadQuality();
  } catch (error) {
    toast(error.message);
    if (/iniciar sesión/.test(error.message)) showLogin();
  }
}

function setLive(connected) {
  const status = $("#live-status");
  status.classList.toggle("connected", connected);
  status.classList.toggle("disconnected", !connected);
  status.querySelector("span").textContent = connected ? "En vivo" : "Reconectando";
}

let reconnectTimer = null;
function connectSocket() {
  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${protocol}//${location.host}/ws`);
  state.ws = ws;
  ws.addEventListener("open", () => setLive(true));
  ws.addEventListener("message", async (event) => {
    let message;
    try { message = JSON.parse(event.data); } catch { return; }
    if (message.type === "connected") return;
    await refreshAll();
    const action = { "interaction.created": "creó", "interaction.updated": "actualizó", "interaction.deleted": "eliminó" }[message.type];
    if (action) toast(`Se ${action} una interacción. Los indicadores se actualizaron.`);
  });
  ws.addEventListener("close", () => {
    setLive(false);
    if (!$("#app-screen").classList.contains("hidden")) reconnectTimer = setTimeout(connectSocket, 1800);
  });
  ws.addEventListener("error", () => setLive(false));
}

function disconnectSocket() {
  clearTimeout(reconnectTimer);
  if (state.ws) state.ws.close();
  state.ws = null;
  setLive(false);
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  $("#login-error").textContent = "";
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    await api("/api/auth/login", { method: "POST", body: JSON.stringify({ login: form.get("login"), password: form.get("password") }) });
    $("#login-password").value = "";
    showApp();
  } catch (error) {
    $("#login-error").textContent = error.message;
  } finally { button.disabled = false; }
});

$("#logout-button").addEventListener("click", async () => {
  try { await api("/api/auth/logout", { method: "POST", body: "{}" }); } catch { /* The cookie may already have expired. */ }
  showLogin();
});

for (const button of document.querySelectorAll(".nav-item")) button.addEventListener("click", () => navigate(button.dataset.view));
$("#date-filter").addEventListener("submit", (event) => { event.preventDefault(); loadOverview().catch((error) => toast(error.message)); });
$("#clear-dates").addEventListener("click", () => { $("#date-filter").reset(); loadOverview().catch((error) => toast(error.message)); });
$("#user-filter").addEventListener("submit", (event) => { event.preventDefault(); state.userOffset = 0; loadUsers().catch((error) => toast(error.message)); });
$("#users-prev").addEventListener("click", () => { state.userOffset = Math.max(0, state.userOffset - state.userLimit); loadUsers().catch((error) => toast(error.message)); });
$("#users-next").addEventListener("click", () => { if (state.userOffset + state.userLimit < state.userTotal) state.userOffset += state.userLimit; loadUsers().catch((error) => toast(error.message)); });
$("#interaction-filter").addEventListener("submit", (event) => { event.preventDefault(); loadInteractions().catch((error) => toast(error.message)); });

api("/api/auth/me").then(showApp).catch(showLogin);
