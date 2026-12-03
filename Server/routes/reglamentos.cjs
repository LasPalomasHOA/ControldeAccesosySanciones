const express = require('express');
const router = express.Router();
const db = require('../models/index.cjs');
const { requireRole } = require('../middlewares/auth.cjs');

// GET /api/reglamentos - Obtener reglamento vigente y aceptaciones
router.get('/', async (req, res) => {
  try {
    const reglamentos = await db.Reglamento.findAll({
      include: [
        { model: db.CatalogoInfraccion, as: 'infracciones', separate: true },
        { model: db.AceptacionReglamento, as: 'aceptaciones', separate: true }
      ],
      order: [['created_at', 'DESC']],
      limit: 10
    });
    res.json(reglamentos);
  } catch (error) {
    console.error('Error al obtener reglamentos:', error);
    res.status(500).json({ error: 'Error al consultar reglamentos' });
  }
});

// GET /api/reglamentos/vigente - Obtener reglamento vigente actual
router.get('/vigente', async (req, res) => {
  try {
    const vigente = await db.Reglamento.findOne({
      where: { vigente: true },
      include: [{ model: db.CatalogoInfraccion, as: 'infracciones', separate: true }]
    });
    res.json(vigente);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener reglamento vigente' });
  }
});

// PUT /api/reglamentos/vigente/contenido - Actualizar texto y secciones del reglamento vigente (Requiere Admin/Supervisor)
router.put('/vigente/contenido', requireRole('admin', 'supervisor'), async (req, res) => {
  try {
    const { contenido_texto, contenido_secciones, titulo } = req.body;

    let vigente = await db.Reglamento.findOne({ where: { vigente: true } });
    if (!vigente) {
      vigente = await db.Reglamento.create({
        version: 'V2026-1',
        titulo: titulo || 'Reglamento General de Acceso, Tránsito y Operación',
        archivo_url: 'https://laspalomashoa.com/docs/reglamento_v2026_1.pdf',
        fecha_publicacion: new Date().toISOString().split('T')[0],
        vigente: true,
        contenido_texto: contenido_texto || null,
        contenido_secciones: contenido_secciones || null
      });
      return res.json(vigente);
    }

    const updates = {};
    if (contenido_texto !== undefined) updates.contenido_texto = contenido_texto;
    if (contenido_secciones !== undefined) updates.contenido_secciones = contenido_secciones;
    if (titulo !== undefined) updates.titulo = titulo;

    await vigente.update(updates);
    res.json(vigente);
  } catch (error) {
    console.error('Error al actualizar contenido del reglamento:', error);
    res.status(500).json({ error: 'Error al guardar cambios en el reglamento', details: error.message });
  }
});

// POST /api/reglamentos/aceptar - Firmar/Aceptar reglamento (excluye roles de solo lectura como HOA/Contabilidad)
router.post('/aceptar', requireRole('admin', 'supervisor', 'proveedor', 'contratista'), async (req, res) => {
  try {
    const { id_reglamento, id_empresa, id_usuario, firma_nombre } = req.body;
    const userRole = (req.user?.rol || '').toLowerCase();
    const isProveedor = userRole === 'proveedor' || userRole === 'contratista';
    const targetUsuarioId = req.user?.id_usuario ? Number(req.user.id_usuario) : Number(id_usuario);
    const targetEmpresaId = isProveedor
      ? Number(req.user?.id_empresa || id_empresa)
      : Number(id_empresa);

    if (!targetEmpresaId || !targetUsuarioId) {
      return res.status(400).json({ error: 'id_empresa e id_usuario son obligatorios' });
    }

    if (isProveedor && req.user?.id_empresa && id_empresa && Number(id_empresa) !== Number(req.user.id_empresa)) {
      return res.status(403).json({ error: 'Acceso denegado: no puedes aceptar el reglamento en nombre de otra empresa.' });
    }

    let regId = id_reglamento;
    if (!regId) {
      const regVigente = await db.Reglamento.findOne({ where: { vigente: true } });
      regId = regVigente?.id_reglamento || 1;
    }

    const nuevaAceptacion = await db.AceptacionReglamento.create({
      id_reglamento: regId,
      id_empresa: targetEmpresaId,
      id_usuario: targetUsuarioId,
      aceptado: true,
      fecha_hora: new Date(),
      firma_nombre: firma_nombre || 'Firma Electrónica'
    });

    res.status(201).json(nuevaAceptacion);
  } catch (error) {
    console.error('Error al aceptar reglamento:', error);
    res.status(500).json({ error: 'Error al registrar aceptación de reglamento' });
  }
});

module.exports = router;
