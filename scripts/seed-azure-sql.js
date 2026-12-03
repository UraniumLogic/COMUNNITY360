"use strict";

const fs = require("node:fs");
const path = require("node:path");
const sql = require("mssql");

const root = path.resolve(__dirname, "..");
for (const line of (fs.existsSync(path.join(root, ".env")) ? fs.readFileSync(path.join(root, ".env"), "utf8") : "").split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const index = trimmed.indexOf("=");
  if (index < 1) continue;
  const key = trimmed.slice(0, index).trim();
  let value = trimmed.slice(index + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  if (process.env[key] === undefined) process.env[key] = value;
}

function config() {
  const required = ["AZURE_SQL_SERVER", "AZURE_SQL_DATABASE", "AZURE_SQL_USER", "AZURE_SQL_PASSWORD"];
  const missing = required.filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Configura estas variables en .env: ${missing.join(", ")}`);
  return {
    server: process.env.AZURE_SQL_SERVER,
    database: process.env.AZURE_SQL_DATABASE,
    port: Number(process.env.AZURE_SQL_PORT || 1433),
    user: process.env.AZURE_SQL_USER,
    password: process.env.AZURE_SQL_PASSWORD,
    options: { encrypt: true, trustServerCertificate: false, enableArithAbort: true },
    connectionTimeout: 30000,
    requestTimeout: 30000,
  };
}

function bulkTable(name, columns, rows) {
  const table = new sql.Table(name);
  table.create = false;
  for (const [column, type, nullable] of columns) table.columns.add(column, type, { nullable });
  for (const row of rows) table.rows.add(...row);
  return table;
}

async function main() {
  const seed = JSON.parse(fs.readFileSync(path.join(root, "data", "seed.json"), "utf8"));
  const users = seed.users;
  const metrics = users.map((u) => [u.id_usuario, u.mensajes_30d, u.reacciones_30d, u.eventos_asistidos, u.comisiones_compradas, u.sentimiento_promedio, u.ultima_actividad || null]);
  const locations = users.filter((u) => u.consentimiento_datos && u.ubicacion).map((u) => [u.id_usuario, u.ubicacion.pais || null, u.ubicacion.estado || null, u.ubicacion.ciudad || null, u.ubicacion.latitud ?? null, u.ubicacion.longitud ?? null, u.ubicacion.zona_horaria || null]);

  const userTable = bulkTable("dbo.Usuario", [
    ["id_usuario", sql.NVarChar(10), false], ["alias", sql.NVarChar(80), false], ["fecha_ingreso", sql.Date, false],
    ["rango_edad", sql.NVarChar(40), true], ["especie_fursona", sql.NVarChar(80), true], ["interes_principal", sql.NVarChar(100), true],
    ["plataforma_principal", sql.NVarChar(50), true], ["es_artista", sql.Bit, false], ["estatus", sql.NVarChar(30), false], ["consentimiento_datos", sql.Bit, false],
  ], users.map((u) => [u.id_usuario, u.alias, u.fecha_ingreso, u.rango_edad || null, u.especie_fursona || null, u.interes_principal || null, u.plataforma_principal || null, Boolean(u.es_artista), u.estatus, Boolean(u.consentimiento_datos)]));
  const metricTable = bulkTable("dbo.UsuarioMetricas", [
    ["id_usuario", sql.NVarChar(10), false], ["mensajes_30d", sql.Int, false], ["reacciones_30d", sql.Int, false],
    ["eventos_asistidos", sql.Int, false], ["comisiones_compradas", sql.Int, false], ["sentimiento_promedio", sql.Decimal(5, 4), false], ["ultima_actividad", sql.Date, true],
  ], metrics);
  const locationTable = bulkTable("dbo.UsuarioUbicacion", [
    ["id_usuario", sql.NVarChar(10), false], ["pais", sql.NVarChar(80), true], ["estado", sql.NVarChar(80), true], ["ciudad", sql.NVarChar(100), true],
    ["latitud", sql.Decimal(9, 6), true], ["longitud", sql.Decimal(9, 6), true], ["zona_horaria", sql.NVarChar(80), true],
  ], locations);

  const pool = new sql.ConnectionPool(config());
  let transaction;
  try {
    await pool.connect();
    transaction = new sql.Transaction(pool);
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    const counts = await transaction.request().query("SELECT (SELECT COUNT_BIG(*) FROM dbo.Usuario) AS usuarios, (SELECT COUNT_BIG(*) FROM dbo.UsuarioMetricas) AS metricas, (SELECT COUNT_BIG(*) FROM dbo.UsuarioUbicacion) AS ubicaciones;");
    const count = counts.recordset[0];
    if (BigInt(count.usuarios) + BigInt(count.metricas) + BigInt(count.ubicaciones) !== 0n) {
      throw new Error("La carga se canceló porque alguna tabla destino ya tiene datos. No se sobrescribió nada.");
    }
    await transaction.request().bulk(userTable);
    await transaction.request().bulk(metricTable);
    await transaction.request().bulk(locationTable);
    await transaction.commit();
    transaction = null;
    console.log(`Carga completada. Usuarios: ${users.length}; métricas: ${metrics.length}; ubicaciones con consentimiento: ${locations.length}.`);
    console.log("Las interacciones no se cargaron en Azure SQL; siguen fuera de esta carga.");
  } catch (error) {
    if (transaction) await transaction.rollback().catch(() => {});
    throw error;
  } finally {
    await pool.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`No se completó la carga: ${error.message}`);
  process.exitCode = 1;
});

