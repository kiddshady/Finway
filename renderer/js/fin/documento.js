/* ═══════════════════════════════════════════════════════════════════════════
   FINWAY — un documento que no se pisa a ciegas
   Las metas, los topes y la calculadora viven en memoria y cada guardado
   escribe el archivo ENTERO. Si al arrancar no se pudo leer (un antivirus o una
   copia de seguridad lo tenía tomado), la vista abría vacía y el primer cambio
   dejaba en el disco esa versión vacía: se perdía todo lo de antes.
   Acá, lo que no se leyó no se escribe.
   ═══════════════════════════════════════════════════════════════════════════ */

export function documento(nombre) {
  let leido = false;
  return {
    get leido() { return leido; },
    async leer() {
      leido = false;
      const d = await window.onyx.doc.read(nombre, null);
      leido = true;
      return d;
    },
    async guardar(data) {
      if (!leido) throw new Error('Lo que ya tenías guardado no se pudo leer, y no se escribe encima. Cambiá de ventana y volvé: se intenta leer de nuevo.');
      return window.onyx.doc.write(nombre, data);
    },
  };
}
