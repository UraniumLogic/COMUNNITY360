/*
  Esquema relacional para COMMUNITY 360 (Azure SQL Database).
  Ejecutar con contexto en la base Community360, no en master.
  El script puede ejecutarse más de una vez: solo crea tablas inexistentes.
*/

IF OBJECT_ID(N'dbo.Usuario', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.Usuario (
    id_usuario            nvarchar(10)  NOT NULL,
    alias                 nvarchar(80)  NOT NULL,
    fecha_ingreso         date          NOT NULL,
    rango_edad            nvarchar(40)  NULL,
    especie_fursona       nvarchar(80)  NULL,
    interes_principal     nvarchar(100) NULL,
    plataforma_principal  nvarchar(50)  NULL,
    es_artista            bit           NOT NULL,
    estatus               nvarchar(30)  NOT NULL,
    consentimiento_datos  bit           NOT NULL,
    CONSTRAINT PK_Usuario PRIMARY KEY (id_usuario),
    CONSTRAINT UQ_Usuario_alias UNIQUE (alias),
    CONSTRAINT CK_Usuario_estatus CHECK (estatus IN (N'activo', N'en_riesgo', N'inactivo'))
  );
END;

IF OBJECT_ID(N'dbo.UsuarioMetricas', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.UsuarioMetricas (
    id_usuario             nvarchar(10) NOT NULL,
    mensajes_30d           int          NOT NULL,
    reacciones_30d         int          NOT NULL,
    eventos_asistidos      int          NOT NULL,
    comisiones_compradas   int          NOT NULL,
    sentimiento_promedio   decimal(5,4) NOT NULL,
    ultima_actividad       date         NULL,
    CONSTRAINT PK_UsuarioMetricas PRIMARY KEY (id_usuario),
    CONSTRAINT FK_UsuarioMetricas_Usuario FOREIGN KEY (id_usuario)
      REFERENCES dbo.Usuario(id_usuario),
    CONSTRAINT CK_UsuarioMetricas_mensajes CHECK (mensajes_30d >= 0),
    CONSTRAINT CK_UsuarioMetricas_reacciones CHECK (reacciones_30d >= 0),
    CONSTRAINT CK_UsuarioMetricas_eventos CHECK (eventos_asistidos >= 0),
    CONSTRAINT CK_UsuarioMetricas_comisiones CHECK (comisiones_compradas >= 0),
    CONSTRAINT CK_UsuarioMetricas_sentimiento CHECK (sentimiento_promedio BETWEEN -1 AND 1)
  );
END;

IF OBJECT_ID(N'dbo.UsuarioUbicacion', N'U') IS NULL
BEGIN
  CREATE TABLE dbo.UsuarioUbicacion (
    id_usuario    nvarchar(10)  NOT NULL,
    pais          nvarchar(80)  NULL,
    estado        nvarchar(80)  NULL,
    ciudad        nvarchar(100) NULL,
    latitud       decimal(9,6)  NULL,
    longitud      decimal(9,6)  NULL,
    zona_horaria  nvarchar(80)  NULL,
    CONSTRAINT PK_UsuarioUbicacion PRIMARY KEY (id_usuario),
    CONSTRAINT FK_UsuarioUbicacion_Usuario FOREIGN KEY (id_usuario)
      REFERENCES dbo.Usuario(id_usuario),
    CONSTRAINT CK_UsuarioUbicacion_latitud CHECK (latitud BETWEEN -90 AND 90),
    CONSTRAINT CK_UsuarioUbicacion_longitud CHECK (longitud BETWEEN -180 AND 180)
  );
END;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Usuario_estatus' AND object_id = OBJECT_ID(N'dbo.Usuario'))
  CREATE INDEX IX_Usuario_estatus ON dbo.Usuario(estatus);

/* Verificación inicial: deben aparecer las tres tablas con 0 filas. */
SELECT N'Usuario' AS tabla, COUNT_BIG(*) AS filas FROM dbo.Usuario
UNION ALL SELECT N'UsuarioMetricas', COUNT_BIG(*) FROM dbo.UsuarioMetricas
UNION ALL SELECT N'UsuarioUbicacion', COUNT_BIG(*) FROM dbo.UsuarioUbicacion;

/* Control de privacidad: debe devolver 0. */
SELECT COUNT_BIG(*) AS ubicaciones_de_usuarios_sin_consentimiento
FROM dbo.UsuarioUbicacion AS l
JOIN dbo.Usuario AS u ON u.id_usuario = l.id_usuario
WHERE u.consentimiento_datos = 0;
