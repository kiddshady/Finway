/* ═══════════════════════════════════════════════════════════════════════════
   Los movimientos: la capa de datos del dominio.

   Lo que se afirma acá no es "el código hace lo que dice el código", es el
   puñado de comportamientos por los que está escrito así:

     · no hay cache — una ventana dormida en el tray no puede pisar el archivo;
     · lo que viene de afuera se normaliza siempre, venga del renderer o de un
       archivo importado;
     · exportar e importar es un viaje de ida y vuelta sin pérdida, porque de
       eso depende poder mudarse de app;
     · importar dos veces el mismo archivo no duplica nada.

   Corre contra un directorio temporal: nunca toca los datos reales.
   ═══════════════════════════════════════════════════════════════════════════ */

import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finway-test-'));
/* El store lee FINWAY_DATA al CARGARSE, así que la variable tiene que estar
   puesta antes del import — de ahí que este sea dinámico y no estático. */
process.env.FINWAY_DATA = dir;
const mov = (await import('../src/movimientos.cjs')).default
  ?? await import('../src/movimientos.cjs').then((m) => m.default ?? m);

let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ok   ${n}`); } else { fail++; console.log(`  FALLA ${n} ${x}`); } };
const nuevo = (over = {}) => ({ type: 'expense', amount: 1500, date: '2026-09-16', category: 'comida', note: 'prueba', ...over });

console.log('\n1. Arranque en limpio');
ok('sin archivo, la lista está vacía', (await mov.load()).length === 0);

console.log('\n2. Alta');
let moves = await mov.add(nuevo());
ok('devuelve la lista completa, no el ítem', Array.isArray(moves) && moves.length === 1);
ok('le pone un id', typeof moves[0].id === 'string' && moves[0].id.length > 10, moves[0].id);
ok('le pone un timestamp', Number.isFinite(moves[0].ts));
ok('escribió en el directorio de datos', fs.existsSync(path.join(dir, 'movimientos.json')));

console.log('\n3. Lo que llega de afuera no se confía');
moves = await mov.add(nuevo({ type: 'cualquier-cosa', amount: '2000.567', note: 'x'.repeat(300) }));
const raro = moves.find((m) => m.note.length === 200);
ok('un tipo desconocido cae a gasto', raro.type === 'expense', raro.type);
ok('el monto se redondea a centavos', raro.amount === 2000.57, String(raro.amount));
ok('la nota se recorta a 200', raro.note.length === 200, String(raro.note.length));

for (const [caso, patch] of [['monto 0', { amount: 0 }], ['monto negativo', { amount: -5 }],
  ['fecha con otro formato', { date: '16/09/2026' }]]) {
  let tiro = null;
  try { await mov.add(nuevo(patch)); } catch (e) { tiro = e; }
  ok(`${caso} se rechaza`, !!tiro, 'no tiró');
}

console.log('\n4. Orden: los más nuevos arriba');
await mov.add(nuevo({ date: '2026-01-05', note: 'viejo' }));
await mov.add(nuevo({ date: '2026-12-20', note: 'nuevo' }));
moves = await mov.load();
ok('la lista baja por fecha', moves[0].date >= moves[moves.length - 1].date,
  `${moves[0].date} … ${moves[moves.length - 1].date}`);
ok('el más nuevo primero', moves[0].note === 'nuevo', moves[0].note);

console.log('\n5. Edición y borrado');
const target = (await mov.load())[0];
moves = await mov.update({ ...target, amount: 999, note: 'editado' });
const editado = moves.find((m) => m.id === target.id);
ok('actualiza el monto', editado.amount === 999);
ok('conserva el id y el ts', editado.id === target.id && editado.ts === target.ts);
let tiro = null;
try { await mov.update({ ...target, id: 'no-existe' }); } catch (e) { tiro = e; }
ok('editar un id inexistente tira', !!tiro);
const antes = (await mov.load()).length;
moves = await mov.remove(target.id);
ok('borrar saca uno solo', moves.length === antes - 1);

console.log('\n6. Sin cache: el disco manda');
/* Una escritura hecha por fuera —otra ventana, otro proceso— tiene que verse
   en la próxima lectura, y una mutación propia tiene que INTEGRARSE a eso en
   vez de pisarlo. Con un cache en memoria, las dos cosas fallan en silencio. */
const archivo = path.join(dir, 'movimientos.json');
const externo = JSON.parse(fs.readFileSync(archivo, 'utf8'));
externo.moves.push({ id: 'externo-1', ts: Date.now(), type: 'income', amount: 10, date: '2026-09-16', category: 'sueldo', note: 'de afuera' });
fs.writeFileSync(archivo, JSON.stringify(externo));
ok('load() ve lo que escribió otro proceso', (await mov.load()).some((m) => m.id === 'externo-1'));
moves = await mov.add(nuevo({ note: 'después del externo' }));
ok('add() no pisa lo que escribió el otro', moves.some((m) => m.id === 'externo-1'));

console.log('\n7. Respaldo: el viaje de ida y vuelta');
const original = await mov.load();
const backup = mov.toBackup(original, '0.1.0');
ok('se declara', backup.format === 'finway/backup', backup.format);
ok('dice su esquema y cuántos trae', backup.schema === 1 && backup.count === original.length);
ok('trae TODOS los meses, no uno', new Set(backup.moves.map((m) => m.date.slice(0, 7))).size > 1);

const vuelta = mov.fromBackup(JSON.stringify(backup));
ok('la vuelta trae la misma cantidad', vuelta.moves.length === original.length);
ok('los ids sobreviven', vuelta.moves.every((m, i) => m.id === original[i].id));
ok('los timestamps sobreviven', vuelta.moves.every((m, i) => m.ts === original[i].ts));
ok('los montos sobreviven, decimales incluidos', vuelta.moves.every((m, i) => m.amount === original[i].amount));

console.log('\n8. Importar desde FinWatch');
/* El caso real: mudarse. El respaldo de la app anterior se declara con OTRO
   format y tiene que entrar igual — es la app de la que salió esta. */
const deFinWatch = JSON.stringify({
  format: 'finwatch/backup',
  schema: 1,
  app: 'FinWatch 1.4.0',
  moves: [
    { id: 'fw-1', ts: 1, type: 'expense', amount: 3200, date: '2026-05-02', category: 'comida', note: 'viene de FinWatch' },
    { id: 'fw-2', ts: 2, type: 'income', amount: 780000, date: '2026-05-05', category: 'sueldo', note: 'sueldo mayo' },
  ],
});
const totalAntes = (await mov.load()).length;
const r1 = await mov.importBackup(deFinWatch);
ok('acepta el respaldo de FinWatch', r1.importados === 2, JSON.stringify(r1));
ok('dice de dónde vino', r1.origen === 'FinWatch 1.4.0', String(r1.origen));
ok('se sumaron a lo que ya había', r1.total === totalAntes + 2, `${r1.total} vs ${totalAntes + 2}`);
ok('y están en la lista', (await mov.load()).some((m) => m.note === 'viene de FinWatch'));

/* Importar el mismo archivo dos veces es un error humano corriente: no puede
   terminar en movimientos duplicados. */
const r2 = await mov.importBackup(deFinWatch);
ok('importarlo de nuevo no duplica nada', r2.importados === 0 && r2.repetidos === 2, JSON.stringify(r2));
ok('y el total no se movió', r2.total === r1.total);

console.log('\n9. Un archivo de afuera no se confía');
for (const [caso, texto, patron] of [
  ['uno que no es JSON', 'no soy json', /JSON/],
  ['un respaldo de otra app', '{"format":"otra-app/backup","moves":[]}', /otra-app/],
  ['un JSON sin movimientos', '{"cualquier":"cosa"}', /movimientos/],
]) {
  let e = null;
  try { mov.fromBackup(texto); } catch (err) { e = err; }
  ok(`${caso} se rechaza con un motivo`, !!e && patron.test(e.message), e?.message);
}

/* Una fila rota no puede llevarse puesto el import entero. */
const mixto = await mov.importBackup(JSON.stringify({
  moves: [
    { id: 'mix-1', type: 'expense', amount: 100, date: '2026-02-01', category: 'comida', note: 'ok' },
    { id: 'mix-2', type: 'expense', amount: -5, date: '2026-02-02', category: 'comida', note: 'monto negativo' },
    { id: 'mix-3', type: 'expense', amount: 200, date: '01/02/2026', category: 'comida', note: 'fecha rara' },
  ],
}));
ok('entran las filas buenas', mixto.importados === 1, JSON.stringify(mixto));
ok('y las rotas se cuentan', mixto.rechazados === 2, JSON.stringify(mixto));
ok('el archivo de datos crudo también entra (sin envoltorio)', mixto.leidos === 3);

console.log('\n9-bis. Varios cambios a la vez');
{
  const antes = (await mov.load()).length;
  await Promise.all([1, 2, 3, 4, 5].map((n) => mov.add(nuevo({ note: `junto ${n}` }))));
  const ya = await mov.load();
  ok('cinco altas juntas quedan las cinco', ya.length === antes + 5, `${ya.length} vs ${antes + 5}`);
  const [a, b] = ya.filter((m) => m.note.startsWith('junto'));
  await Promise.all([mov.remove(a.id), mov.update({ ...b, note: 'editado a la vez' }), mov.add(nuevo({ note: 'junto 6' }))]);
  const fin = await mov.load();
  ok('borrar, editar y cargar juntos: los tres quedan', !fin.some((m) => m.id === a.id)
    && fin.find((m) => m.id === b.id)?.note === 'editado a la vez' && fin.some((m) => m.note === 'junto 6'));
  const mal = await mov.add(nuevo({ amount: -1 })).then(() => null, (e) => e.message);
  ok('uno que falla no traba a los que vienen', !!mal && (await mov.add(nuevo({ note: 'después' }))).some((m) => m.note === 'después'));
  ok('un 31 de febrero no es una fecha', /Fecha/.test(await mov.add(nuevo({ date: '2026-02-31' })).then(() => '', (e) => e.message)));
  const fila = { id: 'rep-1', type: 'expense', amount: 10, date: '2026-02-01', category: 'comida', note: '' };
  const rep = await mov.importBackup(JSON.stringify({ moves: [fila, fila] }));
  ok('un id repetido adentro del archivo entra una vez', rep.importados === 1 && rep.repetidos === 1, JSON.stringify(rep));
}

console.log('\n9-ter. El respaldo lleva también topes, metas y calculadora');
{
  const req = createRequire(import.meta.url);
  const respaldo = req('../src/respaldo.cjs'); const store = req('../src/store.cjs');
  const A = (id, monto) => ({ id, fecha: '2026-02-01', monto, nota: '' });
  const H = (id) => ({ id, titulo: id, filas: [{ id: 'f', concepto: 'x', monto: '1' }] });
  await store.doc('presupuestos').write({ schema: 1, topes: { comida: 100, salud: 50 } });
  await store.doc('metas').write({ schema: 1, metas: [{ id: 'm1', nombre: 'Viaje', objetivo: 900, fecha: null, aportes: [A('a1', 10), A('a2', 20)] }] });
  await store.doc('calculadora').write({ schema: 2, calculadoras: [H('c1')] });
  const archivo = JSON.parse(JSON.stringify(mov.toBackup(await mov.load(), '1', await respaldo.juntar())));
  ok('el archivo sigue siendo legible por una versión anterior', archivo.schema === 1 && mov.fromBackup(JSON.stringify(archivo)).moves.length === archivo.count);
  await store.doc('presupuestos').write({ schema: 1, topes: { comida: 777 } });
  await store.doc('metas').write({ schema: 1, metas: [{ id: 'm1', nombre: 'Otro nombre', objetivo: 900, fecha: null, aportes: [A('a2', 20), A('a3', 5)] }] });
  await store.doc('calculadora').write({ schema: 2, calculadoras: [{ id: 'v', titulo: '', filas: [{ id: 'f', concepto: '', monto: '' }] }] });
  const r = await respaldo.fusionar(archivo.planes);
  const { presupuestos: p, metas: m, calculadora: c } = await respaldo.juntar();
  ok('agrega el tope que falta y no pisa el que hay', p.topes.comida === 777 && p.topes.salud === 50 && r.topes === 1, JSON.stringify(p));
  ok('suma el aporte que falta a la misma meta, sin pisarla', m.metas.length === 1 && m.metas[0].nombre === 'Otro nombre'
    && m.metas[0].aportes.map((a) => a.id).sort().join() === 'a1,a2,a3', JSON.stringify(m));
  ok('la hoja entra en el lugar de la que está en blanco', c.calculadoras.length === 1 && c.calculadoras[0].id === 'c1', JSON.stringify(c));
  const otra = await respaldo.fusionar(archivo.planes);
  ok('traerlo de nuevo no cambia nada', !otra.topes && !otra.metas && !otra.aportes && !otra.hojas, JSON.stringify(otra));
  const muchas = await respaldo.fusionar({ calculadora: { calculadoras: [2, 3, 4, 5, 6, 7, 8].map((n) => H(`c${n}`)) } });
  ok('más de seis hojas: las que no entran se cuentan', muchas.hojas === 5 && muchas.hojasAfuera === 2, JSON.stringify(muchas));
  ok('un respaldo viejo, sin planes, no toca nada', (await respaldo.fusionar(undefined)) === null);
}

console.log('\n10. CSV para Excel en es-AR');
const csv = mov.toCsv([
  { date: '2026-09-16', type: 'expense', amount: 1234.5, category: 'comida', note: 'con "comillas"' },
  { date: '2026-09-17', type: 'income', amount: 50000, category: 'sueldo', note: '' },
]);
ok('arranca con BOM (si no, Excel come los acentos)', csv.charCodeAt(0) === 0xFEFF);
ok('separa con ;', csv.split('\r\n')[0].replace(/^﻿/, '') === 'fecha;tipo;categoria;monto;nota');
ok('el decimal va con coma', csv.includes('1234,5'));
ok('traduce el tipo al castellano', csv.includes(';gasto;') && csv.includes(';ingreso;'));
ok('las comillas internas se duplican', csv.includes('""comillas""'));

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n═══ ${pass} ok · ${fail} fallas ═══`);
process.exit(fail ? 1 : 0);
