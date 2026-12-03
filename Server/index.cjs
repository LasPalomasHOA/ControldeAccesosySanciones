const path = require('path');
const fs = require('fs');

// Cargar .env en modo silencioso sin banners de consola
const envPathRoot = path.resolve(__dirname, '../.env');
const envPathServer = path.resolve(__dirname, '.env');

if (fs.existsSync(envPathRoot)) {
  require('dotenv').config({ path: envPathRoot, quiet: true });
} else if (fs.existsSync(envPathServer)) {
  require('dotenv').config({ path: envPathServer, quiet: true });
} else {
  require('dotenv').config({ quiet: true });
}

const express = require('express');
const cors = require('cors');
const compression = require('compression');
const db = require('./models/index.cjs');
const { seedDatabase } = require('./seedData.cjs');
const { UPLOADS_DIR, resolveFotoToDataUrl } = require('./utils/imageHandler.cjs');

const app = express();
const PORT = process.env.PORT || 5000;

// Cabeceras HTTP de Seguridad (Equivalente Helmet)
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' https:; frame-ancestors 'self';"
  );
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Configuración de CORS Restringida
const allowedOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:8443',
  'http://127.0.0.1:8443',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
];

if (process.env.APP_URL) {
  allowedOrigins.push(process.env.APP_URL);
}
if (process.env.VERCEL_URL) {
  allowedOrigins.push(`https://${process.env.VERCEL_URL}`);
}
if (process.env.CORS_ORIGINS) {
  process.env.CORS_ORIGINS.split(',').map(s => s.trim()).filter(Boolean).forEach(o => allowedOrigins.push(o));
}

app.use(cors({
  origin: (origin, callback) => {
    // Permitir peticiones sin origen (same-origin, proxies internos)
    if (!origin) return callback(null, true);

    const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
    const isLocalOrigin = !isProd && (origin.startsWith('http://localhost:') || origin.startsWith('http://127.0.0.1:'));
    const isVercelProject = origin.endsWith('.vercel.app') && (
      origin.includes('las-palomas') ||
      origin.includes('controldeacceso') ||
      (process.env.VERCEL_URL && origin.includes(process.env.VERCEL_URL))
    );
    const isAllowed = allowedOrigins.includes(origin) || isVercelProject || isLocalOrigin;

    if (isAllowed) {
      return callback(null, true);
    }
    return callback(new Error('Acceso bloqueado por política CORS: origen no autorizado.'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Seed-Secret', 'X-Confirm-Force-Wipe']
}));

// Rate limiting global para la API
const { apiRateLimiter } = require('./middlewares/rateLimiter.cjs');
const { requireAuth } = require('./middlewares/auth.cjs');
app.use('/api', apiRateLimiter);

app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Directorios posibles para resolver archivos estáticos de uploads
const staticUploadsDirs = [
  path.join(__dirname, 'uploads'),
  path.join(process.cwd(), 'Server', 'uploads'),
  path.join(process.cwd(), 'public', 'uploads'),
  path.join('/tmp', 'uploads')
];

staticUploadsDirs.forEach(dir => {
  if (fs.existsSync(dir)) {
    app.use('/uploads', requireAuth, express.static(dir));
  }
});

// Ruta explícita GET /uploads/:filename protegida por autenticación
app.get('/uploads/:filename', requireAuth, (req, res, next) => {
  const filename = path.basename(req.params.filename);
  for (const dir of staticUploadsDirs) {
    const fullPath = path.join(dir, filename);
    if (fs.existsSync(fullPath)) {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.sendFile(fullPath);
    }
  }
  next();
});

// Gestión de conexión e inicialización de BD (memoizada para Serverless y Standalone)
let dbInitPromise = null;
let isDbReady = false;
let dbError = null;

async function ensureDbInit() {
  if (isDbReady) return;
  if (dbInitPromise) return dbInitPromise;

  dbInitPromise = (async () => {
    try {
      let connected = false;
      let lastErr = null;
      for (let intento = 1; intento <= 3; intento++) {
        try {
          await db.sequelize.authenticate();
          connected = true;
          break;
        } catch (authErr) {
          lastErr = authErr;
          console.warn(`Intento ${intento}/3 de conexión a Supabase falló (${authErr.message}). Reintentando...`);
          if (intento < 3) {
            await new Promise(r => setTimeout(r, 2000));
          }
        }
      }
      if (!connected) {
        throw lastErr || new Error('No se pudo conectar a la base de datos tras 3 intentos.');
      }
      console.log('✅ Conexión a base de datos Supabase / PostgreSQL verificada.');

      // Estructura de tablas y migraciones DDL (solo si se especifica explícitamente RUN_MIGRATIONS=true)
      if (process.env.RUN_MIGRATIONS === 'true') {
        try {
          const schemaName = process.env.DB_SCHEMA || 'control_acceso';
          await db.sequelize.query(`
            ALTER TABLE IF EXISTS "${schemaName}"."usuarios" 
            ADD COLUMN IF NOT EXISTS "foto_url" TEXT;
          `).catch(() => {});

          await db.sequelize.query(`
            ALTER TABLE IF EXISTS "${schemaName}"."bitacora_accesos" 
            ALTER COLUMN "id_vehiculo" DROP NOT NULL;
          `).catch(() => {});

          await db.sequelize.query(`
            ALTER TABLE IF EXISTS "${schemaName}"."bitacora_accesos" 
            ALTER COLUMN "id_corbatin" DROP NOT NULL;
          `).catch(() => {});

          await db.sequelize.query(`
            ALTER TABLE IF EXISTS "${schemaName}"."vehiculos" 
            ADD COLUMN IF NOT EXISTS "eliminado" BOOLEAN DEFAULT FALSE;
          `).catch(() => {});

          await db.sequelize.query(`
            ALTER TABLE IF EXISTS "${schemaName}"."reglamentos" 
            ADD COLUMN IF NOT EXISTS "contenido_texto" TEXT;
          `).catch(() => {});

          await db.sequelize.query(`
            ALTER TABLE IF EXISTS "${schemaName}"."reglamentos" 
            ADD COLUMN IF NOT EXISTS "contenido_secciones" JSONB;
          `).catch(() => {});

          await db.sequelize.query(`
            CREATE TABLE IF NOT EXISTS "${schemaName}"."visitantes" (
              "id" BIGSERIAL PRIMARY KEY,
              "nombre_conductor" VARCHAR(200) NOT NULL,
              "marca" VARCHAR(100) NOT NULL,
              "modelo" VARCHAR(100) NOT NULL,
              "año" VARCHAR(10) DEFAULT '',
              "placas" VARCHAR(30) NOT NULL,
              "color" VARCHAR(60) DEFAULT '',
              "corbatin_num" INTEGER NOT NULL,
              "destino" VARCHAR(255),
              "pasajeros" INTEGER DEFAULT 0,
              "observaciones" TEXT,
              "id_usuario" BIGINT,
              "id_bitacora" BIGINT,
              "fecha" DATE,
              "hora_entrada" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
              "hora_salida" TIMESTAMP WITH TIME ZONE,
              "created_at" TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
              "updated_at" TIMESTAMP WITH TIME ZONE DEFAULT NOW()
            );
          `).catch(() => {});

          // Asegurar todas las columnas en la tabla "visitantes" (plural)
          const columnasVisitantes = [
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "id" BIGSERIAL;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "nombre_conductor" VARCHAR(200) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "marca" VARCHAR(100) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "modelo" VARCHAR(100) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "año" VARCHAR(10) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "anio" VARCHAR(10) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "placas" VARCHAR(30) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "color" VARCHAR(60) DEFAULT '';`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "corbatin_num" INTEGER DEFAULT 1;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "destino" VARCHAR(255);`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "pasajeros" INTEGER DEFAULT 0;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "observaciones" TEXT;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "id_usuario" BIGINT;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "id_bitacora" BIGINT;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "fecha" DATE;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "hora_entrada" TIMESTAMP WITH TIME ZONE DEFAULT NOW();`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "hora_salida" TIMESTAMP WITH TIME ZONE;`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "created_at" TIMESTAMP WITH TIME ZONE DEFAULT NOW();`,
            `ALTER TABLE IF EXISTS "${schemaName}"."visitantes" ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP WITH TIME ZONE DEFAULT NOW();`
          ];

          for (const colQuery of columnasVisitantes) {
            await db.sequelize.query(colQuery).catch(() => {});
          }
        } catch (colErr) {
          // Ignorar si ya existe o no aplica
        }
      }

      // En entornos Serverless de Vercel NO se ejecuta sync() ni seedDatabase()
      // porque las tablas ya existen y ejecutar DDL en cada invocación provoca timeouts de 15s y error 500.
      if (!process.env.VERCEL && process.env.AUTO_SYNC === 'true') {
        try {
          const schemaName = process.env.DB_SCHEMA || 'control_acceso';
          if (schemaName && schemaName !== 'public') {
            await db.sequelize.createSchema(schemaName).catch(() => {});
          }
          await db.sequelize.sync({ alter: false });
          await seedDatabase(false);
          console.log(`✅ Tablas y catálogos verificados en el esquema "${schemaName}".`);
        } catch (syncErr) {
          console.warn('Nota sobre inicialización local:', syncErr.message);
        }
      }

      isDbReady = true;
      dbError = null;
    } catch (error) {
      dbError = error.message;
      dbInitPromise = null; // Permitir reintento si fue transitorio
      console.error('⚠️ Conexión a Supabase / PostgreSQL no disponible:', error.message);
      throw error;
    }
  })();

  return dbInitPromise;
}

// Iniciar conexión asíncrona inmediata únicamente en modo standalone
if (require.main === module) {
  ensureDbInit().catch(() => {});
}

// Middleware para asegurar conexión a BD antes de atender peticiones a la API
app.use(async (req, res, next) => {
  if (req.path === '/api/status' || req.path === '/api') {
    return next();
  }
  if (!isDbReady) {
    try {
      await ensureDbInit();
    } catch (err) {
      console.error(`⚠️ Petición a ${req.path} no procesada: BD no disponible (${err.message})`);
      const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
      return res.status(503).json({
        error: 'Servicio temporalmente no disponible por error de base de datos.',
        ...(isProd ? {} : { details: err.message, path: req.path })
      });
    }
  }
  next();
});

// Ruta de estado base de la API
app.get('/api', (req, res) => {
  res.json({
    status: 'ok',
    message: 'API Las Palomas HOA operativa en Vercel Serverless / Express',
    environment: process.env.VERCEL ? 'vercel-serverless' : 'standalone',
    timestamp: new Date().toISOString()
  });
});

// Ruta de diagnóstico detallada
app.get('/api/status', async (req, res) => {
  let dbStatus = 'desconectada';
  try {
    await ensureDbInit();
    dbStatus = 'conectada';
  } catch (e) {
    dbStatus = 'error: ' + (e.message || dbError);
  }

  res.json({
    status: isDbReady ? 'ok' : 'initializing',
    database: dbStatus,
    environment: process.env.VERCEL ? 'vercel-serverless' : 'standalone',
    message: 'Servidor Express de Las Palomas HOA funcionando con PostgreSQL / Supabase',
    timestamp: new Date().toISOString()
  });
});

// Rutas de API Públicas (controladas internamente)
app.use('/api/usuarios', require('./routes/usuarios.cjs')); // /login y /verificar-sesion son públicas, mutaciones protegidas
app.use('/api/seed', require('./routes/seed.cjs'));         // Protegido por clave administrativa secreta
app.use('/api/reportes', require('./routes/reportes.cjs')); // /stream es SSE público, mutaciones protegidas internamente

// Rutas de API Protegidas (Requieren Token de Sesión JWT Válido)
app.use('/api/roles', requireAuth, require('./routes/roles.cjs'));
app.use('/api/empresas', requireAuth, require('./routes/empresas.cjs'));
app.use('/api/trabajadores', requireAuth, require('./routes/trabajadores.cjs'));
app.use('/api/vehiculos', requireAuth, require('./routes/vehiculos.cjs'));
app.use('/api/reglamentos', requireAuth, require('./routes/reglamentos.cjs'));
app.use('/api/corbatines', requireAuth, require('./routes/corbatines.cjs'));
app.use('/api/casetas', requireAuth, require('./routes/casetas.cjs'));
app.use('/api/reglas', requireAuth, require('./routes/reglas.cjs'));
app.use('/api/infracciones', requireAuth, require('./routes/infracciones.cjs'));
app.use('/api/sanciones', requireAuth, require('./routes/sanciones.cjs'));
app.use('/api/bitacora', requireAuth, require('./routes/bitacora.cjs'));
app.use('/api/visitantes', requireAuth, require('./routes/visitantes.cjs'));

// Manejador para rutas no encontradas dentro de /api
app.use('/api/*', (req, res) => {
  res.status(404).json({
    error: 'Ruta de API no encontrada',
    path: req.originalUrl,
    method: req.method
  });
});

// Manejador global de errores para Express
app.use((err, req, res, next) => {
  console.error('Unhandled Express Error:', err);
  if (res.headersSent) {
    return next(err);
  }
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
  res.status(500).json({
    error: 'Error interno en el servidor',
    ...(isProd ? {} : { message: err.message || 'Error no especificado', path: req.originalUrl })
  });
});

// Iniciar listener HTTP únicamente cuando se ejecuta directamente con `node Server/index.cjs`
if (require.main === module) {
  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 Servidor Express listo en http://localhost:${PORT}`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`\n❌ Error: El puerto ${PORT} ya está ocupado por otra instancia.`);
      console.error(`💡 Solución rápida en PowerShell para liberar el puerto:`);
      console.error(`   Get-Process -Id (Get-NetTCPConnection -LocalPort ${PORT} -ErrorAction SilentlyContinue).OwningProcess -ErrorAction SilentlyContinue | Stop-Process -Force\n`);
    } else {
      console.error('❌ Error en el servidor Express:', err);
    }
    process.exit(1);
  });
}

// Exportar app para entorno serverless de Vercel
module.exports = app;
