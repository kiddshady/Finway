'use strict';
/* ═══════════════════════════════════════════════════════════════════════════
   FINWAY — lo que un respaldo lleva además de los movimientos
   Los topes, las metas con sus aportes y las hojas de la calculadora. Hasta la
   1.0.10 «Exportar todo» guardaba solo los movimientos: al volver de un
   respaldo, el ahorro cargado aporte por aporte no estaba.

   Importar FUSIONA, igual que con los movimientos: agrega lo que falta y no
   pisa nada de lo que ya hay. Traer dos veces el mismo archivo no cambia nada.
   ═══════════════════════════════════════════════════════════════════════════ */

const store = require('./store.cjs');

const MAX_HOJAS = 6;   // el mismo tope que MAX_CALCS, en calculadora.js

const lista = (x) => (Array.isArray(x) ? x : []);
const conId = (x) => x && typeof x === 'object' && typeof x.id === 'string' && x.id;
const leer = (nombre) => store.doc(nombre, null).read();

/** La calculadora de una sola hoja (schema 1) guardaba las filas sueltas. */
const hojasDe = (d) => (Array.isArray(d?.calculadoras) ? d.calculadoras
  : Array.isArray(d?.filas) ? [{ id: 'c1', titulo: '', filas: d.filas }] : []).filter(conId);
const cargada = (h) => String(h.titulo ?? '').trim()
  || lista(h.filas).some((f) => String(f?.concepto ?? '').trim() || String(f?.monto ?? '').trim());

async function juntar() {
  const [presupuestos, metas, calculadora] = await Promise.all(['presupuestos', 'metas', 'calculadora'].map(leer));
  return { presupuestos, metas, calculadora };
}

/** Devuelve lo que entró, o null si el archivo es de los que no traen planes. */
async function fusionar(planes) {
  if (!planes || typeof planes !== 'object') return null;
  const r = { topes: 0, metas: 0, aportes: 0, hojas: 0, hojasAfuera: 0 };
  const hay = await juntar();

  const topes = { ...(hay.presupuestos?.topes || {}) };
  for (const [cat, v] of Object.entries(planes.presupuestos?.topes || {})) {
    if (!Number.isFinite(v) || v <= 0 || Object.hasOwn(topes, cat)) continue;
    topes[cat] = v; r.topes++;
  }
  if (r.topes) await store.doc('presupuestos').write({ schema: 1, ...hay.presupuestos, topes });

  const metas = lista(hay.metas?.metas);
  for (const m of lista(planes.metas?.metas).filter(conId)) {
    const mia = metas.find((x) => x?.id === m.id);
    if (!mia) { metas.push(m); r.metas++; r.aportes += lista(m.aportes).length; continue; }
    const tengo = new Set(lista(mia.aportes).map((a) => a?.id));
    const faltan = lista(m.aportes).filter((a) => conId(a) && !tengo.has(a.id));
    mia.aportes = [...lista(mia.aportes), ...faltan];
    r.aportes += faltan.length;
  }
  if (r.metas || r.aportes) await store.doc('metas').write({ schema: 1, ...hay.metas, metas });

  // Las hojas en blanco no ocupan lugar: la app siempre arranca con una.
  const hojas = hojasDe(hay.calculadora).filter(cargada);
  for (const h of hojasDe(planes.calculadora).filter(cargada)) {
    if (hojas.some((x) => x.id === h.id)) continue;
    if (hojas.length >= MAX_HOJAS) { r.hojasAfuera++; continue; }
    hojas.push(h); r.hojas++;
  }
  if (r.hojas) await store.doc('calculadora').write({ schema: 2, calculadoras: hojas });
  return r;
}

module.exports = { juntar, fusionar };
