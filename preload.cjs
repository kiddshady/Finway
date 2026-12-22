'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   ONYX — preload
   La única puerta entre el renderer y el sistema. Todo lo que NO esté acá, el
   renderer no lo puede hacer: no tiene require, ni fs, ni acceso al proceso
   principal. Esa es la idea.

   Regla: exponé funciones, nunca objetos de Electron. `ipcRenderer` en el
   window anula por completo el aislamiento de contexto.
   ═══════════════════════════════════════════════════════════════════════════ */

const { contextBridge, ipcRenderer } = require('electron');

/** Desenvuelve {ok,data|error} y convierte el error en una excepción real. */
const call = async (channel, ...args) => {
  const res = await ipcRenderer.invoke(channel, ...args);
  if (!res?.ok) throw new Error(res?.error || `Falló ${channel}`);
  return res.data;
};

contextBridge.exposeInMainWorld('onyx', {
  info: () => call('app:info'),
  /** Los archivos de datos ilegibles que se apartaron en esta corrida. */
  asides: () => call('store:asides'),

  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
    close: () => ipcRenderer.send('win:close'),
    isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
    /** El renderer le pasa a la ventana su color base ya resuelto (ver app.js). */
    setBackground: (hex) => ipcRenderer.send('win:set-bg', hex),
    onMaximized: (cb) => {
      const handler = (_e, value) => cb(value);
      ipcRenderer.on('win:maximized', handler);
      return () => ipcRenderer.off('win:maximized', handler);
    },
  },

  settings: {
    get: () => call('settings:get'),
    save: (patch) => call('settings:save', patch),
  },

  /** Actualizaciones: el estado llega por eventos; ver src/updater.cjs. */
  update: {
    /** Dispara una búsqueda y devuelve el estado del momento. */
    check: () => ipcRenderer.invoke('update:check'),
    /** Cierra e instala. Solo hace algo con una descarga terminada. */
    install: () => ipcRenderer.send('update:install'),
    onStatus: (cb) => {
      const handler = (_e, estado) => cb(estado);
      ipcRenderer.on('update:status', handler);
      return () => ipcRenderer.off('update:status', handler);
    },
  },

  /** Documento suelto: un borrador, un caché, el último estado de la UI. */
  doc: {
    read: (name, fallback = null) => call('doc:read', name, fallback),
    write: (name, data) => call('doc:write', name, data),
  },

  clipboard: {
    writeText: (text) => call('clipboard:write', text),
  },

  /* ── Movimientos ───────────────────────────────────────────────────────────
     El dominio va en su propio namespace y no colgado de `onyx`: `window.onyx`
     es la API del FRAMEWORK y significa lo mismo en todas las apps: mezclarle
     lo de esta rompe esa garantía. */

  /** Colección: una carpeta con un archivo por ítem. */
  col: (name) => ({
    list: () => call('col:list', name),
    get: (id) => call('col:get', name, id),
    save: (item) => call('col:save', name, item),
    remove: (id) => call('col:remove', name, id),
    nextId: (prefix) => call('col:next-id', name, prefix),
  }),
});

contextBridge.exposeInMainWorld('fw', {
  load: () => call('mov:load'),
  add: (move) => call('mov:add', move),
  update: (move) => call('mov:update', move),
  remove: (id) => call('mov:remove', id),
  exportCsv: (moves, suggestedName) => call('mov:export-csv', moves, suggestedName),
  /** El respaldo no recibe movimientos: el main los lee del disco. */
  exportAll: () => call('mov:export-all'),
  /** El diálogo y la lectura pasan en el main; acá no hay fs. */
  importBackup: () => call('mov:import'),
});
