const { verifyToken } = require('../utils/jwt.cjs');

function extractCookieToken(req) {
  const cookieHeader = req.headers?.cookie;
  if (!cookieHeader || typeof cookieHeader !== 'string') return null;
  const cookies = cookieHeader.split(';');
  for (const c of cookies) {
    const idx = c.indexOf('=');
    if (idx === -1) continue;
    const name = c.slice(0, idx).trim();
    if (name === 'hoa_token') {
      return decodeURIComponent(c.slice(idx + 1).trim());
    }
  }
  return null;
}

function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (authHeader) {
    const parts = authHeader.split(' ');
    if (parts.length === 2 && parts[0].toLowerCase() === 'bearer') {
      return parts[1];
    }
  }
  return extractCookieToken(req);
}

/**
 * Middleware para validar el JWT de sesión en las rutas protegidas de la API
 */
function requireAuth(req, res, next) {
  // Peticiones OPTIONS (pre-flight de CORS) pasan directo
  if (req.method === 'OPTIONS') {
    return next();
  }

  // 1. Extraer token de cabecera Authorization Bearer o cookie HttpOnly hoa_token
  const rawToken = extractToken(req);

  // 2. Si se proporcionó token, validarlo
  if (rawToken) {
    const decoded = verifyToken(rawToken);
    if (decoded) {
      req.user = decoded;
      return next();
    }
  }

  // 3. Rechazar cualquier petición sin token válido
  if (!rawToken) {
    return res.status(401).json({
      error: 'Acceso no autorizado: Se requiere token de sesión Bearer',
      code: 'AUTH_TOKEN_MISSING'
    });
  }

  return res.status(401).json({
    error: 'Token de sesión inválido o expirado. Por favor inicia sesión nuevamente.',
    code: 'AUTH_TOKEN_INVALID'
  });
}

/**
 * Middleware opcional para rutas que pueden beneficiarse de conocer al usuario si está autenticado
 */
function optionalAuth(req, res, next) {
  const rawToken = extractToken(req);

  if (rawToken) {
    const decoded = verifyToken(rawToken);
    if (decoded) req.user = decoded;
  }
  next();
}

/**
 * Middleware para restringir por roles permitidos (RBAC)
 */
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Usuario no autenticado' });
    }

    const userRole = (req.user.rol || '').toLowerCase();
    const hasRole = allowedRoles.some(r => {
      const target = r.toLowerCase();
      return target === userRole ||
        (target === 'guardia' && userRole === 'caseta') ||
        (target === 'caseta' && userRole === 'guardia') ||
        (target === 'proveedor' && userRole === 'contratista') ||
        (target === 'contratista' && userRole === 'proveedor');
    });

    if (!hasRole) {
      return res.status(403).json({
        error: `Acceso denegado: El rol "${req.user.rol}" no tiene permisos para esta acción.`
      });
    }

    next();
  };
}

module.exports = {
  requireAuth,
  optionalAuth,
  requireRole
};
