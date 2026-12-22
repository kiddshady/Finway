'use strict';

/* ═══════════════════════════════════════════════════════════════════════════
   ONYX — proceso principal
   Acá pasa lo único de una app Electron que no se puede resolver con CSS: que
   la ventana aparezca SIN un solo frame blanco.

   ── El problema ────────────────────────────────────────────────────────────
   Hay dos destellos blancos distintos y se arreglan distinto:

   A) Flash de contenido (FOUC). Antes de que el renderer pinte, Chromium
      muestra el fondo por defecto de la ventana. Se mata con `show:false` +
      `backgroundColor` oscuro + `paintWhenInitiallyHidden` + el splash inline
      del index.html.

   B) Flash del compositor (DWM). Cuando el HWND pasa de oculto a visible,
      el compositor de Windows pinta su backdrop POR ENCIMA del swap chain de
      Chromium. Ningún CSS lo alcanza. No se puede evitar: se puede PROVOCAR
      donde nadie lo vea. Por eso la ventana nace en x:-20000, hace su primer
      show() ahí, y recién 200 ms después se mueve a su lugar.

   Si el destello se ve en vivo pero NO en una grabación de pantalla, es el B.

   ── Los números no son arbitrarios ─────────────────────────────────────────
   · -20000  → fuera de cualquier monitor, incluso en setups multi-pantalla.
   · 200 ms  → lo que tarda DWM en asentar la superficie off-screen. Con 120
               el flash vuelve de forma intermitente. Si ves un destello "a
               veces sí, a veces no", es este número, no otra cosa.
   · Electron ≥ 40 → desde la 40, el frame fantasma de minimizar→restaurar se
               pinta con el `backgroundColor` de la ventana. En la 33 y
               anteriores es blanco hardcodeado y no hay forma de taparlo.
   ═══════════════════════════════════════════════════════════════════════════ */

const { app, BrowserWindow, ipcMain, Menu, nativeImage, screen, shell, Tray } = require('electron');
const fs = require('fs');
const path = require('path');
const ipc = require('./src/ipc.cjs');
const store = require('./src/store.cjs');
const { keepAlive } = require('./src/recover.cjs');
const updater = require('./src/updater.cjs');

/* ── Una sola instancia ──────────────────────────────────────────────────────
   Con el tray, cerrar la ventana no mata la app: queda viva, escondida. Sin
   este candado, un doble click en el acceso directo levantaría una SEGUNDA
   instancia — dos procesos escribiendo el mismo archivo de movimientos, cada
   uno con su propia ventana. La segunda se va enseguida y le avisa a la
   primera, que se muestra. */
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

/* Sin esto, Windows agrupa la ventana en la barra de tareas bajo el ejecutable
   de Electron y no bajo Finway: otro ícono, y las notificaciones sin nombre. */
app.setAppUserModelId('com.kiddshady.finway');

/** true solo cuando la salida es intencional (el "Salir" del tray). */
let saliendo = false;
/** @type {Tray | null} */
let tray = null;

/* Color base de arranque. Tiene que coincidir con --ox-bg de tokens.css.
   Como --ox-bg es oklch y Electron solo entiende hex, el renderer se lo vuelve
   a mandar ya resuelto apenas carga (win.setBackground en app.js): si cambiás
   el matiz o la temperatura, no hace falta tocar este valor a mano. Este hex
   solo cubre los primeros milisegundos, antes de que exista el renderer. */
const BG = '#070605';

const DEFAULT_W = 1280;
const DEFAULT_H = 820;
const MIN_W = 900;
const MIN_H = 600;

/** @type {BrowserWindow | null} */
let win = null;

/* ── Estado de la ventana ────────────────────────────────────────────────────
   Recordar tamaño y posición entre sesiones. La trampa: si el monitor donde
   estaba ya no existe, la posición guardada deja la ventana en la nada. Por
   eso se valida contra las pantallas actuales antes de usarla. */
const winState = store.doc('window', null);

function visibleOn(x, y, w, h) {
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    // Con que se vea una esquina razonable alcanza para poder agarrarla.
    return x + w > a.x + 40 && x < a.x + a.width - 40
        && y + h > a.y && y < a.y + a.height - 40;
  });
}

function centered(w, h) {
  const a = screen.getPrimaryDisplay().workArea;
  return { x: Math.round(a.x + (a.width - w) / 2), y: Math.round(a.y + (a.height - h) / 2) };
}

/* La ventana tiene que ENTRAR en el área útil de la pantalla donde cae. En una
   1366×768 con la barra de tareas (área útil 1366×720), los 820 px por defecto
   no entraban: centered() daba y = (720 - 820) / 2 = -50, Windows recortaba el
   alto a 720 pero dejaba esa y, y la titlebar quedaba 50 px por arriba de la
   pantalla, sin forma de agarrarla. Lo mismo con un tamaño guardado en un
   monitor más grande. Por eso se achica al área útil y se empuja adentro. */
function fitIn(w, h, pos) {
  const a = pos ? screen.getDisplayMatching({ ...pos, width: w, height: h }).workArea
                : screen.getPrimaryDisplay().workArea;
  const width = Math.min(w, a.width);
  const height = Math.min(h, a.height);
  const p = pos ?? centered(width, height);
  return {
    width, height,
    x: Math.max(a.x, Math.min(p.x, a.x + a.width - width)),
    y: Math.max(a.y, Math.min(p.y, a.y + a.height - height)),
  };
}

async function loadWindowState() {
  const s = await winState.read().catch(() => null);
  const w = Math.max(MIN_W, Number(s?.width) || DEFAULT_W);
  const h = Math.max(MIN_H, Number(s?.height) || DEFAULT_H);
  const hasPos = Number.isFinite(s?.x) && Number.isFinite(s?.y) && visibleOn(s.x, s.y, w, h);
  return { maximized: !!s?.maximized, ...fitIn(w, h, hasPos ? { x: s.x, y: s.y } : null) };
}

function windowState() {
  if (!win || win.isDestroyed()) return null;
  // Guardar el bounds NORMAL: si guardás el maximizado, al desmaximizar la
  // próxima vez la ventana queda del tamaño de la pantalla y sin poder volver.
  const b = win.getNormalBounds();
  return { x: b.x, y: b.y, width: b.width, height: b.height, maximized: win.isMaximized() };
}

let saveTimer = null;
function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(saveTimer);
  // Debounce: arrastrar una ventana emite decenas de eventos por segundo.
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const s = windowState();
    if (s) winState.write(s).catch((err) => console.error('[window] no se pudo guardar el estado:', err.message));
  }, 400);
}

/* Lo que el debounce tenía pendiente, al disco YA y sin soltar el hilo. Al
   cerrar, la app se va antes de que llegue una escritura asíncrona; al
   apagar Windows, el sistema puede matar el proceso en cualquier momento
   después de avisar (store.cjs, trampa 4). Movida y cerrada enseguida, la
   ventana volvía a abrir donde estaba antes. */
function flushWindowState() {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  const s = windowState();
  try { if (s) winState.writeSync(s); } catch (err) { console.error('[window] no se pudo guardar el estado:', err.message); }
}

function createWindow(state) {
  win = new BrowserWindow({
    // Nace fuera de pantalla: el flash del compositor ocurre donde nadie lo ve.
    x: -20000,
    y: -20000,
    width: state.width,
    height: state.height,
    minWidth: MIN_W,
    minHeight: MIN_H,
    frame: false,
    show: false,
    paintWhenInitiallyHidden: true,
    backgroundColor: BG,
    /* El .ico y no el PNG: trae todos los tamaños adentro, así Windows elige el
       que corresponde en vez de achicar el grande. En Electron 40,
       nativeImage lo lee hasta 256, que es lo que mira Nexus. */
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // Si se cae el proceso de la interfaz, la ventana se recarga sola (recover.cjs).
  keepAlive(win);

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.once('ready-to-show', () => {
    win.show();
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      win.setPosition(state.x, state.y);
      if (state.maximized) win.maximize();
    }, 200);
  });

  // En dev, la consola del renderer sale por la terminal: si un módulo no carga
  // o una vista revienta, se ve acá sin tener que abrir devtools.
  if (process.argv.includes('--dev')) {
    win.webContents.on('console-message', (e) => {
      const level = ['debug', 'info', 'warn', 'error'][e.level] ?? e.level;
      console.log(`[renderer:${level}] ${e.message}`);
    });
    win.webContents.on('did-fail-load', (_e, code, desc, url) => {
      console.error(`[renderer] no cargó (${code} ${desc}) → ${url}`);
    });
  }

  const pushMaximized = () => {
    if (win && !win.isDestroyed()) win.webContents.send('win:maximized', win.isMaximized());
  };
  win.on('maximize', () => { pushMaximized(); saveWindowState(); });
  win.on('unmaximize', () => { pushMaximized(); saveWindowState(); });
  win.on('resize', saveWindowState);
  win.on('move', saveWindowState);
  /* Apagar, reiniciar o cerrar la sesión de Windows no pasa por la cruz ni por
     before-quit: avisa y después puede cortar. */
  win.on('query-session-end', flushWindowState);
  win.on('session-end', () => { saliendo = true; flushWindowState(); });

  // Nada de navegación fuera de la app; los links externos van al navegador.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  /* Cerrar = esconder al tray. La app se va de verdad solo desde "Salir" del
     menú del tray, que prende `saliendo` antes de pedir el quit. */
  win.on('close', (e) => {
    flushWindowState();
    if (saliendo) return;
    e.preventDefault();
    win.hide();
  });

  win.on('closed', () => { win = null; });
}

/* Traer la ventana desde donde esté: escondida en el tray, minimizada, o
   detrás de otra. Al recuperar el foco el renderer relee el disco (app.js),
   así que lo que se cargó mientras dormía aparece solo. */
function mostrarVentana() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
}

/* ── El tray ─────────────────────────────────────────────────────────────────
   El ícono se arma con las tres resoluciones y no con el .ico: en Electron 40
   `nativeImage.createFromPath` lee el .ico a 256×256, y Windows lo achica al
   tamaño del tray — justo el escalado que el master chico existe para evitar.
   Con las representaciones por escala, Windows toma la que corresponde a los
   DPI de la pantalla: 16 px al 100%, 24 al 150%, 32 al 200%. */
function crearTray() {
  const icono = nativeImage.createEmpty();
  for (const [lado, escala] of [[16, 1], [24, 1.5], [32, 2]]) {
    icono.addRepresentation({
      scaleFactor: escala,
      buffer: fs.readFileSync(path.join(__dirname, 'assets', `icon_${lado}.png`)),
    });
  }

  tray = new Tray(icono);
  tray.setToolTip('Finway');
  armarMenuTray();
  // Un click simple muestra: el menú queda para el click derecho.
  tray.on('click', mostrarVentana);
}

/* El menú se rearma porque tiene un ítem condicional: cuando hay una versión
   nueva ya bajada, aparece "Instalar la X.Y.Z". Es la salida para quien nunca
   pasa por Ajustes y vive con la app escondida en el tray. */
function armarMenuTray() {
  if (!tray) return;
  const u = updater.actual();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Mostrar Finway', click: mostrarVentana },
    ...(u.state === 'ready'
      ? [{ label: `Instalar la ${u.version}`, click: () => updater.instalar() }]
      : []),
    { type: 'separator' },
    { label: 'Salir', click: () => { saliendo = true; app.quit(); } },
  ]));
}

app.on('second-instance', mostrarVentana);

/* Cualquier salida que no pase por el tray —apagar Windows, cerrar sesión, un
   `app.quit()` desde otro lado— también tiene que poder cerrar la ventana. */
app.on('before-quit', () => { saliendo = true; });

/* ── Controles de ventana ────────────────────────────────────────────────────
   La titlebar es nuestra (frame:false), así que minimizar/maximizar/cerrar
   los tiene que cablear la app. */
ipcMain.on('win:minimize', () => win && win.minimize());
ipcMain.on('win:toggle-maximize', () => {
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on('win:close', () => win && win.close());
ipcMain.handle('win:is-maximized', () => (win ? win.isMaximized() : false));

// El renderer manda su --ox-bg ya resuelto a hex. Es lo que hace que el frame
// fantasma del restore siga camuflado aunque cambies el matiz en tokens.css.
ipcMain.on('win:set-bg', (_e, hex) => {
  if (win && !win.isDestroyed() && /^#[0-9a-f]{6}$/i.test(String(hex))) {
    win.setBackgroundColor(hex);
  }
});

app.whenReady().then(async () => {
  // Sin el menú de fábrica: aunque no se ve, su Ctrl+R recargaba la ventana con
  // lo que hubiera a medio escribir. En dev queda, con las devtools.
  if (app.isPackaged) Menu.setApplicationMenu(null);
  ipc.register();
  createWindow(await loadWindowState());
  crearTray();
  updater.init({
    onStatus: (estado) => {
      if (win && !win.isDestroyed()) win.webContents.send('update:status', estado);
      armarMenuTray();
    },
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', async () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow(await loadWindowState());
});
