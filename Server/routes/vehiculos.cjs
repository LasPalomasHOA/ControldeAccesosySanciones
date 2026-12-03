const express = require('express');
const router = express.Router();
const { Op } = require('sequelize');
const db = require('../models/index.cjs');
const events = require('../events.cjs');
const { saveBase64Image } = require('../utils/imageHandler.cjs');
const {
  cargarMapaReglas,
  calcularFechasSancion,
  isSancionBloqueantePorRegla
} = require('../utils/sancionReglas.cjs');

// GET /api/vehiculos - Listar vehículos optimizado (1 sola query SQL con LEFT JOIN y soporte de límite)
router.get('/', async (req, res) => {
  try {
    const { id_empresa, estatus_acceso, include_deleted, limit, offset } = req.query;
    const where = {};
    if (include_deleted !== 'true') {
      where.eliminado = { [Op.or]: [false, null] };
    }
    if (id_empresa) where.id_empresa = id_empresa;
    if (estatus_acceso) where.estatus_acceso = estatus_acceso;

    const userRole = (req.user?.rol || '').toLowerCase();
    if (userRole === 'proveedor' || userRole === 'contratista') {
      if (!req.user?.id_empresa) return res.json([]);
      where.id_empresa = req.user.id_empresa;
    }

    const parsedLimit = Math.min(parseInt(String(limit || ''), 10) || 500, 1000);
    const parsedOffset = parseInt(String(offset || ''), 10) || 0;

    const vehiculos = await db.Vehiculo.findAll({
      where,
      attributes: [
        'id_vehiculo', 'id_empresa', 'marca', 'modelo', 'año', 'placas', 'color',
        'foto_url', 'estatus_acceso', 'eliminado', 'created_at', 'updated_at'
      ],
      include: [
        { model: db.Empresa, as: 'empresa', attributes: ['id_empresa', 'razon_social'] },
        {
          model: db.Corbatin,
          as: 'corbatines',
          attributes: ['id_corbatin', 'numero', 'estatus', 'fecha_vencimiento', 'qr_token'],
          separate: true
        },
        {
          model: db.Sancion,
          as: 'sanciones',
          attributes: ['id_sancion', 'estatus', 'fecha_inicio', 'fecha_fin', 'numero_reincidencia', 'id_regla', 'motivo'],
          where: { estatus: { [Op.notIn]: ['CANCELADA', 'ACLARADA', 'CANCELADO', 'ACLARADO', 'cancelada', 'aclarada'] } },
          separate: true
        }
      ],
      order: [['created_at', 'DESC']],
      limit: parsedLimit,
      offset: parsedOffset
    });

    const formatFoto = (url) => {
      if (!url) return null;
      const str = String(url).trim();
      if (str.startsWith('http://') || str.startsWith('https://') || str.startsWith('data:') || str.startsWith('blob:') || str.startsWith('/uploads/')) return str;
      if (str.startsWith('uploads/')) return `/${str}`;
      return `/uploads/${str}`;
    };

    const ahora = new Date();
    const reglasMap = await cargarMapaReglas(db);

    const isSancionBloqueante = (s) => {
      const nivel = Number(s.numero_reincidencia || s.id_regla || 1);
      return isSancionBloqueantePorRegla(s, reglasMap.get(nivel));
    };

    const limpiarMotivoSancion = (motivo, nivel) => {
      const texto = String(motivo || '')
        .replace(/\[APELACION_DATA\].*?\[\/APELACION_DATA\]/g, '')
        .replace(/\[DICTAMEN_DATA\].*?\[\/DICTAMEN_DATA\]/g, '')
        .replace(/\[RESOLUCION_OFICINA_DATA\].*?\[\/RESOLUCION_OFICINA_DATA\]/g, '')
        .replace(/\[HORAS:.*?\]/g, '')
        .trim();
      return texto || `Sanción nivel ${nivel}`;
    };

    const resultado = vehiculos.map(v => {
      const plain = v.get({ plain: true });
      const corbatinActivo = plain.corbatines?.find(c => c.estatus === 'ACTIVO') || plain.corbatines?.[0];

      // Filtrar sanciones no canceladas ni levantadas definitivamente y ordenarlas cronológicamente (id_sancion ASC) para asignar nivel real
      const sancionesHistoricasValidas = (plain.sanciones || [])
        .filter(s => {
          const est = String(s.estatus || '').trim().toUpperCase();
          if (est === 'CANCELADA' || est === 'ACLARADA' || est === 'CANCELADO' || est === 'ACLARADO') return false;
          if (s.motivo && s.motivo.includes('[RESOLUCION_OFICINA_DATA]') && s.motivo.includes('levantamiento_definitivo')) return false;
          return true;
        })
        .sort((a, b) => Number(a.id_sancion || 0) - Number(b.id_sancion || 0))
        .map((s, idx) => {
          const trueNivel = Math.min(idx + 1, 4);
          const reglaNivel = reglasMap.get(trueNivel);
          const { fechaInicio, fechaFin } = calcularFechasSancion(
            s.fecha_inicio,
            reglaNivel,
            s.fecha_fin,
            trueNivel
          );

          return {
            ...s,
            numero_reincidencia: trueNivel,
            id_regla: reglaNivel?.id_regla || trueNivel,
            fecha_inicio: fechaInicio || s.fecha_inicio,
            fecha_fin: fechaFin
          };
        });

      // Evaluar sanciones vigentes y pases provisionales de oficina
      const sancionesVigentes = sancionesHistoricasValidas.filter(s => {
        const est = String(s.estatus || '').trim().toUpperCase();
        if (!['ACTIVA', 'RATIFICADA', 'EN_APELACION', 'PROGRAMADA', 'PERMANENTE'].includes(est)) return false;
        if (s.fecha_inicio && ahora < new Date(s.fecha_inicio)) return false;
        if (s.fecha_fin && ahora >= new Date(s.fecha_fin)) return false;
        return true;
      });

      let permisoTemporal = undefined;
      let permisoExpirado = false;

      for (const s of sancionesVigentes) {
        if (s.motivo && s.motivo.includes('[RESOLUCION_OFICINA_DATA]')) {
          try {
            const rMatch = s.motivo.match(/\[RESOLUCION_OFICINA_DATA\](.*?)\[\/RESOLUCION_OFICINA_DATA\]/);
            if (rMatch && rMatch[1]) {
              const resObj = JSON.parse(rMatch[1]);
              if (resObj.tipoResolucion === 'permiso_temporal' && resObj.fechaExpiracionPermiso) {
                const expDate = new Date(resObj.fechaExpiracionPermiso);
                const isActive = ahora < expDate;
                permisoTemporal = {
                  activo: isActive,
                  tipo: resObj.vigenciaTipo || 'solo_hoy',
                  fechaInicio: resObj.fechaRegistro || s.fecha_inicio,
                  fechaExpiracion: resObj.fechaExpiracionPermiso,
                  autorizadoPorOficina: resObj.autorizadoPorOficina,
                  motivoAcuerdo: resObj.motivoAcuerdo,
                  supervisorEjecutor: resObj.supervisorEjecutor,
                  fechaRegistro: resObj.fechaRegistro,
                  notasSupervisor: resObj.notasSupervisor
                };
                if (!isActive) permisoExpirado = true;
                break;
              }
            }
          } catch (e) { }
        }
      }

      // Si el pase temporal ya venció o tiene una sanción bloqueante vigente (según reglas dinámicas), el estatus efectivo es SUSPENDIDO
      const sancionBloqueante =
        sancionesVigentes.find(isSancionBloqueante) ||
        (plain.estatus_acceso === 'SUSPENDIDO' && sancionesVigentes.length > 0
          ? sancionesVigentes[sancionesVigentes.length - 1]
          : undefined);
      const tieneCastigoSuspendido = Boolean(sancionBloqueante) || permisoExpirado;
      const tieneSancionVencidaOLevantada = (plain.sanciones || []).some(s => {
        const est = String(s.estatus || '').trim().toUpperCase();
        if (['VENCIDA', 'CUMPLIDA', 'CANCELADA', 'ACLARADA', 'CANCELADO', 'ACLARADO'].includes(est)) return true;
        if (s.motivo && s.motivo.includes('[RESOLUCION_OFICINA_DATA]') && s.motivo.includes('levantamiento_definitivo')) return true;
        if (s.fecha_fin && ahora >= new Date(s.fecha_fin)) return true;
        return false;
      });
      let estatusEfectivo = plain.estatus_acceso;

      if (permisoTemporal && permisoTemporal.activo) {
        estatusEfectivo = 'HABILITADO';
      } else if (tieneCastigoSuspendido) {
        estatusEfectivo = 'SUSPENDIDO';
        // Sincronizar en segundo plano en BD si había quedado como HABILITADO / PERMITIDO
        if (plain.estatus_acceso === 'HABILITADO' || plain.estatus_acceso === 'PERMITIDO') {
          db.Vehiculo.update({ estatus_acceso: 'SUSPENDIDO' }, { where: { id_vehiculo: plain.id_vehiculo } }).catch(() => { });
        }
      } else if (plain.estatus_acceso === 'SUSPENDIDO' && tieneSancionVencidaOLevantada && sancionesVigentes.length === 0) {
        // Liberar automáticamente a HABILITADO únicamente cuando su sanción ya venció o fue levantada y no tiene sanciones vigentes
        estatusEfectivo = 'HABILITADO';
        db.Vehiculo.update({ estatus_acceso: 'HABILITADO' }, { where: { id_vehiculo: plain.id_vehiculo } }).catch(() => { });
      }

      let estadoAcceso = 'permitido';
      if (estatusEfectivo === 'SUSPENDIDO' || estatusEfectivo === 'RESTRINGIDO') {
        estadoAcceso = 'bloqueado';
      } else if (sancionesVigentes.length > 0) {
        estadoAcceso = 'alerta_sancion';
      }

      return {
        ...plain,
        estatus_acceso: estatusEfectivo,
        id: String(plain.id_vehiculo),
        placa: plain.placas,
        empresaId: String(plain.id_empresa),
        empresaNombre: plain.empresa?.razon_social || '',
        año: plain.año,
        anio: plain.año,
        foto_url: formatFoto(plain.foto_url),
        foto: formatFoto(plain.foto_url),
        corbatinNumero: corbatinActivo ? String(corbatinActivo.numero) : '',
        corbatinVencimiento: corbatinActivo?.fecha_vencimiento ? new Date(corbatinActivo.fecha_vencimiento).toISOString().split('T')[0] : '',
        qr_token: corbatinActivo?.qr_token || '',
        conductor: '',
        conductorId: null,
        reincidencias: sancionesHistoricasValidas.length,
        estadoAcceso,
        permisoTemporal,
        sancionActiva: sancionBloqueante ? {
          motivo: limpiarMotivoSancion(sancionBloqueante.motivo, sancionBloqueante.numero_reincidencia),
          expiracion: sancionBloqueante.fecha_fin
            ? `${new Date(sancionBloqueante.fecha_fin).toLocaleString('es-MX', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })} hrs`
            : 'Definitiva'
        } : undefined,
        status: (estatusEfectivo === 'HABILITADO' || estatusEfectivo === 'PERMITIDO') ? 'Habilitado' : (estatusEfectivo === 'SUSPENDIDO' ? 'Suspendido' : (estatusEfectivo === 'DESHABILITADO' ? 'Deshabilitado' : 'Restringido'))
      };
    });

    res.json(resultado);
  } catch (error) {
    console.error('Error al obtener vehículos:', error);
    res.status(500).json({ error: 'Error al consultar vehículos', details: error.message });
  }
});

// GET /api/vehiculos/:id - Obtener vehículo por ID
router.get('/:id', async (req, res) => {
  try {
    const vehiculo = await db.Vehiculo.findByPk(req.params.id, {
      include: [
        { model: db.Empresa, as: 'empresa', attributes: ['id_empresa', 'razon_social', 'telefono', 'correo'] },
        { model: db.Corbatin, as: 'corbatines', attributes: ['id_corbatin', 'numero', 'estatus', 'fecha_emision', 'fecha_vencimiento'] },
        { model: db.Sancion, as: 'sanciones', attributes: ['id_sancion', 'estatus', 'fecha_inicio', 'fecha_fin', 'motivo', 'numero_reincidencia'] }
      ]
    });

    if (!vehiculo) return res.status(404).json({ error: 'Vehículo no encontrado' });
    const userRole = (req.user?.rol || '').toLowerCase();
    if ((userRole === 'proveedor' || userRole === 'contratista') &&
        (!req.user?.id_empresa || Number(vehiculo.id_empresa) !== Number(req.user.id_empresa))) {
      return res.status(403).json({ error: 'Acceso denegado: este vehículo no pertenece a tu empresa contratista.' });
    }
    const plain = vehiculo.get({ plain: true });
    res.json({
      ...plain,
      foto_url: plain.foto_url || null,
      foto: plain.foto_url || null,
    });
  } catch (error) {
    console.error('Error al obtener vehículo:', error);
    res.status(500).json({ error: 'Error al consultar vehículo' });
  }
});

// POST /api/vehiculos - Registrar vehículo
router.post('/', async (req, res) => {
  try {
    const {
      id_empresa,
      empresaId,
      marca,
      modelo,
      año,
      anio,
      placas,
      placa,
      color,
      foto_url,
      foto,
      estatus_acceso
    } = req.body;

    let empId = id_empresa || empresaId;
    const finalPlacas = (placas || placa || '').toUpperCase();
    const finalAño = año || anio || null;

    // Validación RBAC e IDOR: solo Admin, Supervisor o el propio Contratista para su empresa
    const userRole = (req.user?.rol || '').toLowerCase();
    const isStaff = userRole === 'admin' || userRole === 'supervisor';
    const isProveedor = userRole === 'proveedor' || userRole === 'contratista';

    if (!isStaff && !isProveedor) {
      return res.status(403).json({ error: 'Acceso denegado: tu rol no tiene permisos para registrar vehículos.' });
    }

    if (isProveedor) {
      if (!req.user?.id_empresa) {
        return res.status(403).json({ error: 'Tu usuario contratista no tiene una empresa asignada.' });
      }
      empId = req.user.id_empresa;
    }

    if (!empId || !marca || !modelo || !finalPlacas || !color) {
      return res.status(400).json({ error: 'Empresa, marca, modelo, placas y color son obligatorios' });
    }

    const empresa = await db.Empresa.findByPk(empId);
    if (!empresa) {
      return res.status(404).json({ error: 'La empresa especificada no existe' });
    }

    // Calcular el número de corbatín según el rango asignado a la empresa
    let corbatinNum;
    const rangoInicio = empresa.corbatin_rango_inicio != null ? parseInt(empresa.corbatin_rango_inicio, 10) : null;
    const rangoFin = empresa.corbatin_rango_fin != null ? parseInt(empresa.corbatin_rango_fin, 10) : null;

    // Buscar corbatines que actualmente están ocupados (activos y asignados a un vehículo)
    const corbatinesOcupados = await db.Corbatin.findAll({
      where: {
        estatus: 'ACTIVO',
        id_vehiculo: { [Op.ne]: null }
      },
      attributes: ['numero']
    });
    const numerosOcupados = new Set(corbatinesOcupados.map(c => Number(c.numero)));

    if (rangoInicio !== null && rangoFin !== null && rangoFin >= rangoInicio) {
      let numeroLibre = null;
      for (let n = rangoInicio; n <= rangoFin; n++) {
        if (!numerosOcupados.has(n)) {
          numeroLibre = n;
          break;
        }
      }

      if (numeroLibre === null) {
        return res.status(400).json({
          error: `La empresa "${empresa.razon_social}" ha completado su cupo de corbatines autorizados (#${rangoInicio} al #${rangoFin}). Solicite una ampliación de rango con la administración de Las Palomas para registrar más unidades.`
        });
      }

      corbatinNum = numeroLibre;
    } else {
      // Fallback si la empresa no tiene rango configurado aún
      let n = 1;
      while (numerosOcupados.has(n)) {
        n++;
      }
      corbatinNum = n;
    }

    const rawFoto = foto_url || foto || null;
    const optimizedFoto = rawFoto ? await saveBase64Image(rawFoto, 'vehiculo') : null;

    const nuevoVehiculo = await db.Vehiculo.create({
      id_empresa: empId,
      marca,
      modelo,
      año: finalAño ? parseInt(finalAño, 10) : null,
      placas: finalPlacas,
      color,
      foto_url: optimizedFoto,
      estatus_acceso: estatus_acceso || 'HABILITADO'
    });

    // Asignar o reutilizar registro de corbatín para evitar duplicados por constraint único (tipos, numero)
    let nuevoCorbatin = await db.Corbatin.findOne({
      where: {
        numero: corbatinNum,
        [Op.or]: [{ tipos: 'NORMAL' }, { tipos: null }]
      }
    });

    if (nuevoCorbatin) {
      await nuevoCorbatin.update({
        id_vehiculo: nuevoVehiculo.id_vehiculo,
        qr_token: `CORB-${corbatinNum}-${finalPlacas}-${new Date().getFullYear()}`,
        fecha_emision: new Date(),
        fecha_vencimiento: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        estatus: 'ACTIVO',
        activo: true
      });
    } else {
      nuevoCorbatin = await db.Corbatin.create({
        id_vehiculo: nuevoVehiculo.id_vehiculo,
        numero: corbatinNum,
        tipos: 'NORMAL',
        qr_token: `CORB-${corbatinNum}-${finalPlacas}-${new Date().getFullYear()}`,
        fecha_emision: new Date(),
        fecha_vencimiento: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        estatus: 'ACTIVO',
        activo: true
      });
    }



    res.status(201).json({
      ...nuevoVehiculo.get({ plain: true }),
      corbatin: nuevoCorbatin
    });
  } catch (error) {
    console.error('Error al crear vehículo:', error);
    res.status(500).json({ error: 'Error al registrar vehículo', details: error.message });
  }
});

// PUT /api/vehiculos/:id - Actualizar vehículo
router.put('/:id', async (req, res) => {
  try {
    const vehiculo = await db.Vehiculo.findByPk(req.params.id);
    if (!vehiculo) return res.status(404).json({ error: 'Vehículo no encontrado' });

    // Validación RBAC e IDOR: solo Admin, Supervisor o el propio Contratista para su empresa
    const userRole = (req.user?.rol || '').toLowerCase();
    const isStaff = userRole === 'admin' || userRole === 'supervisor';
    const isProveedor = userRole === 'proveedor' || userRole === 'contratista';

    if (!isStaff && !isProveedor) {
      return res.status(403).json({ error: 'Acceso denegado: tu rol no tiene permisos para modificar vehículos.' });
    }

    if (isProveedor && req.user?.id_empresa && Number(vehiculo.id_empresa) !== Number(req.user.id_empresa)) {
      return res.status(403).json({ error: 'Acceso denegado: este vehículo no pertenece a tu empresa contratista.' });
    }

    const { marca, modelo, año, anio, placas, placa, color, foto_url, foto, estatus_acceso, estadoAcceso } = req.body;

    // Solo Supervisores o Administradores pueden alterar el estatus_acceso del vehículo
    if (isProveedor && (estatus_acceso !== undefined || estadoAcceso !== undefined)) {
      return res.status(403).json({ error: 'Acceso denegado: solo personal de Supervisión o Administración puede alterar el estatus de acceso vehicular.' });
    }

    if (marca !== undefined) vehiculo.marca = marca;
    if (modelo !== undefined) vehiculo.modelo = modelo;
    if (año !== undefined || anio !== undefined) vehiculo.año = (año || anio) ? parseInt(año || anio, 10) : null;
    if (placas || placa) vehiculo.placas = (placas || placa).toUpperCase();
    if (color !== undefined) vehiculo.color = color;
    if (foto_url !== undefined || foto !== undefined) {
      const incoming = foto_url || foto;
      vehiculo.foto_url = incoming ? await saveBase64Image(incoming, 'vehiculo') : null;
    }
    if (estatus_acceso !== undefined) vehiculo.estatus_acceso = estatus_acceso;
    else if (estadoAcceso !== undefined) {
      vehiculo.estatus_acceso = estadoAcceso === 'bloqueado' ? 'SUSPENDIDO' : 'HABILITADO';
    }

    await vehiculo.save();

    try {
      events.broadcastEvent('VEHICULO_ACTUALIZADO', {
        id_vehiculo: vehiculo.id_vehiculo,
        estatus_acceso: vehiculo.estatus_acceso
      });
    } catch (e) { }

    res.json(vehiculo);
  } catch (error) {
    console.error('Error al actualizar vehículo:', error);
    res.status(500).json({ error: 'Error al actualizar vehículo' });
  }
});

// DELETE /api/vehiculos/:id - Eliminación lógica (Soft Delete) para preservar integridad de bitácoras históricas
router.delete('/:id', async (req, res) => {
  try {
    const vehiculo = await db.Vehiculo.findByPk(req.params.id);
    if (!vehiculo) return res.json({ message: 'Vehículo ya no existe o fue eliminado previamente', id_vehiculo: req.params.id });

    // Validación RBAC e IDOR: solo Admin, Supervisor o el propio Contratista para su empresa
    const userRole = (req.user?.rol || '').toLowerCase();
    const isStaff = userRole === 'admin' || userRole === 'supervisor';
    const isProveedor = userRole === 'proveedor' || userRole === 'contratista';

    if (!isStaff && !isProveedor) {
      return res.status(403).json({ error: 'Acceso denegado: tu rol no tiene permisos para eliminar vehículos.' });
    }

    if (isProveedor && req.user?.id_empresa && Number(vehiculo.id_empresa) !== Number(req.user.id_empresa)) {
      return res.status(403).json({ error: 'Acceso denegado: este vehículo no pertenece a tu empresa contratista.' });
    }

    const idVeh = req.params.id;

    // 1. Desvincular corbatín asignado para que quede libre de reasignarse, pero sin borrar historial
    await db.Corbatin.update(
      { id_vehiculo: null, estatus: 'INACTIVO' },
      { where: { id_vehiculo: idVeh } }
    ).catch(() => { });



    // 3. Marcar el vehículo como eliminado lógicamente (Soft Delete)
    // NOTA: NO se toca ni se borra bitacora_accesos, para que el historial conserve las placas, marca y empresa originales
    await vehiculo.update({
      eliminado: true,
      estatus_acceso: 'RESTRINGIDO'
    });

    try {
      events.broadcastEvent('VEHICULO_ELIMINADO', { action: 'delete', id_vehiculo: idVeh });
    } catch (e) { }

    res.json({ message: 'Vehículo eliminado correctamente (lógico)', id_vehiculo: idVeh, eliminado: true });
  } catch (error) {
    console.error('Error al eliminar vehículo:', error);
    res.status(500).json({ error: 'Error al eliminar vehículo', details: error.message });
  }
});

module.exports = router;
