/*
 * app.js — Versión web de mensaje.py (misma lógica, en JavaScript para el navegador).
 *
 * Las flores NO se calculan aquí: Python las exporta ya hechas (escenas.bin) con
 * exportar_web.py. Aquí solo hacemos lo que hace la clase Animacion de mensaje.py:
 *   - morphing entre escenas (smoothstep + retraso por partícula + "desarme")
 *   - proyección 3D -> 2D con perspectiva, ordenando de lejos a cerca
 *   - texto con desvanecido, páginas, pregunta con botones
 *   - tocar para avanzar, arrastrar para girar, tocar la peonía
 *   - música: intro -> bucle -> final (con Web Audio, al compás exacto)
 * Para dibujar miles de puntos rápido en el celular usamos WebGL (la tarjeta de video).
 */
'use strict';

// ---------------------------------------------------------------------------------------
// Datos que exportó Python
// ---------------------------------------------------------------------------------------
function decodificar(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return JSON.parse(new TextDecoder('utf-8').decode(bytes));
}
const D = decodificar(window.DATOS_B64);
const C = D.const;
const N = D.N;
const MUNDO_X = C.MUNDO_X;
const MUNDO_Y = C.MUNDO_X * C.FIG_ALTO / C.FIG_ANCHO;
const ORDEN = ['peonias', 'combinado', 'carta', 'final'];
const TACTIL = window.matchMedia('(pointer: coarse)').matches;
const PISTA_CONTINUAR = TACTIL ? 'toca la pantalla para continuar' : 'haz clic para continuar';

const clip = (v, a, b) => Math.min(b, Math.max(a, v));
const smoothstep = t => { t = clip(t, 0, 1); return t * t * (3 - 2 * t); };
function gauss() {                    // número aleatorio con distribución normal (Box-Muller)
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

async function cargarEscenas() {
  const buf = await (await fetch('escenas.bin')).arrayBuffer();
  const esc = {};
  let off = 0;
  for (const nombre of D.orden) {
    const pos = new Float32Array(buf.slice(off, off + 12 * N)); off += 12 * N;
    const tam = new Float32Array(buf.slice(off, off + 4 * N)); off += 4 * N;
    const rgb8 = new Uint8Array(buf, off, 3 * N); off += 3 * N;
    const alfa8 = new Uint8Array(buf, off, N); off += N;
    const brillo = new Uint8Array(buf.slice(off, off + N)); off += N;
    const pant = new Float32Array(2 * N);
    const [px, py] = D.pant[nombre];
    for (let i = 0; i < N; i++) { pant[2 * i] = px; pant[2 * i + 1] = py; }
    esc[nombre] = {
      pos, tam, brillo, pant,
      rgb: Float32Array.from(rgb8, v => v / 255),
      alfa: Float32Array.from(alfa8, v => v / 255),
      hayBrillo: brillo.some(v => v),
    };
  }
  return esc;
}
const copiar = e => ({ pos: e.pos.slice(), tam: e.tam.slice(), rgb: e.rgb.slice(), alfa: e.alfa.slice(),
                       pant: e.pant.slice(), brillo: e.brillo, hayBrillo: e.hayBrillo });

// ---------------------------------------------------------------------------------------
// Música: intro (una vez) -> bucle (se repite) -> final, programados al compás exacto
// ---------------------------------------------------------------------------------------
class Musica {
  constructor(info) { this.info = info; this.lista = false; this.pide = false; this.silencio = false; }

  async cargar() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.volumen = this.ctx.createGain();
    this.volumen.connect(this.ctx.destination);
    this.buf = {};
    await Promise.all(['intro', 'bucle', 'final'].map(async n => {
      const datos = await (await fetch(`musica_${n}.wav`)).arrayBuffer();
      this.buf[n] = await new Promise((ok, mal) => this.ctx.decodeAudioData(datos, ok, mal));
    }));
    this.lista = true;
  }

  fuente(nombre, bucle) {
    const s = this.ctx.createBufferSource();
    s.buffer = this.buf[nombre];
    s.loop = bucle;
    s.connect(this.volumen);
    return s;
  }

  iniciar() {                          // se llama dentro del toque (los celulares lo exigen)
    if (!this.lista) return;
    this.ctx.resume();
    const t0 = this.ctx.currentTime + 0.15;
    this.fuente('intro', false).start(t0);
    this.tBucle = t0 + this.buf.intro.duration;
    this.largo = this.buf.bucle.duration;
    this.sBucle = this.fuente('bucle', true);
    this.sBucle.start(this.tBucle);
  }

  irAlFinal() {
    // Igual que en musica.py: no corta de golpe; espera al siguiente compás de Gmaj7.
    // Aquí es exacto a la muestra porque Web Audio permite programar el instante preciso.
    if (!this.lista || this.pide || this.tBucle === undefined) return;
    this.pide = true;
    const ahora = this.ctx.currentTime;
    let tF;
    if (ahora < this.tBucle) {
      tF = this.tBucle;
    } else {
      const pos = (ahora - this.tBucle) % this.largo;
      const siguiente = this.info.fronteras.concat([this.largo]).find(f => f > pos + 0.1);
      tF = ahora + (siguiente - pos);
    }
    this.sBucle.stop(tF);
    this.fuente('final', false).start(tF);
  }

  alternar() {
    if (!this.lista) return false;
    this.silencio = !this.silencio;
    this.volumen.gain.setTargetAtTime(this.silencio ? 0 : 1, this.ctx.currentTime, 0.15);
    return this.silencio;
  }
}

// ---------------------------------------------------------------------------------------
// Dibujo con WebGL: cada partícula es un punto redondo con su tamaño y color
// ---------------------------------------------------------------------------------------
class Lienzo {
  constructor(canvas) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: false, premultipliedAlpha: true });
    if (!gl) throw new Error('Este navegador no tiene WebGL');
    this.gl = gl;
    const vs = `
      attribute vec2 aPos; attribute float aTam; attribute vec4 aCol;
      uniform vec2 uEscala;
      varying vec4 vCol;
      void main() {
        gl_Position = vec4(aPos * uEscala, 0.0, 1.0);
        gl_PointSize = aTam;
        vCol = aCol;
      }`;
    const fs = `
      precision mediump float;
      varying vec4 vCol;
      void main() {
        float r = length(gl_PointCoord - 0.5);
        float a = vCol.a * (1.0 - smoothstep(0.38, 0.5, r));   // círculo con borde suave
        if (a <= 0.0) discard;
        gl_FragColor = vec4(vCol.rgb * a, a);                    // alfa premultiplicado
      }`;
    const compilar = (tipo, src) => {
      const s = gl.createShader(tipo);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compilar(gl.VERTEX_SHADER, vs));
    gl.attachShader(prog, compilar(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    this.uEscala = gl.getUniformLocation(prog, 'uEscala');
    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    const F = 4, paso = 7 * F;                       // x, y, tamaño, r, g, b, a
    const atributo = (nombre, n, desde) => {
      const loc = gl.getAttribLocation(prog, nombre);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, n, gl.FLOAT, false, paso, desde * F);
    };
    atributo('aPos', 2, 0); atributo('aTam', 1, 2); atributo('aCol', 4, 3);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.tamMax = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1];
  }

  dibujar(datos, cuenta, escX, escY, ancho, alto) {
    const gl = this.gl;
    gl.viewport(0, 0, ancho, alto);
    gl.clearColor(8 / 255, 6 / 255, 10 / 255, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bufferData(gl.ARRAY_BUFFER, datos.subarray(0, cuenta * 7), gl.DYNAMIC_DRAW);
    gl.uniform2f(this.uEscala, escX, escY);
    gl.drawArrays(gl.POINTS, 0, cuenta);
  }
}

// ---------------------------------------------------------------------------------------
// Tamaño de pantalla: el "escenario" de 600 x 750 se centra y escala (igual que en Python)
// ---------------------------------------------------------------------------------------
const lienzoEl = document.getElementById('lienzo');
const escenario = document.getElementById('escenario');
const L = { W: 1, H: 1, u: 1, sw: 600, sh: 750, dpr: 1 };

function ajustarPantalla() {
  L.W = window.innerWidth; L.H = window.innerHeight;
  L.dpr = Math.min(window.devicePixelRatio || 1, 2);   // más de 2 no se nota y cuesta rendimiento
  L.u = Math.min(L.W / 600, L.H / 750);
  L.sw = 600 * L.u; L.sh = 750 * L.u;
  lienzoEl.width = Math.round(L.W * L.dpr);
  lienzoEl.height = Math.round(L.H * L.dpr);
  Object.assign(escenario.style, { left: `${(L.W - L.sw) / 2}px`, top: `${(L.H - L.sh) / 2}px`,
                                   width: `${L.sw}px`, height: `${L.sh}px` });
  document.documentElement.style.setProperty('--u', L.u);
}

// Pantalla (px) -> coordenadas del mundo
const aMundo = (px, py) => [(px - L.W / 2) / (L.sw / 2) * MUNDO_X, -(py - L.H / 2) / (L.sh / 2) * MUNDO_Y];

// ---------------------------------------------------------------------------------------
// Texto: unidades (lo que aparece con cada toque) acomodadas en páginas
// ---------------------------------------------------------------------------------------
const capaTextos = document.getElementById('textos');
const unidades = [];

function paginar(nombre) {
  // Misma idea que paginar() de mensaje.py, pero midiendo el alto REAL en el navegador
  const z = D.zonas[nombre];
  const [abajo, arriba, letra, , alin] = z;
  const x = z.length > 5 ? z[5] : (alin === 'center' ? 0.5 : 0.09);
  const anchoFrac = nombre === 'carta' ? 0.44 : 0.86;    // en la carta, el ramo ocupa la derecha
  const hueco = letra * 1.45 / 72 / C.FIG_ALTO * 0.55;
  const capacidad = arriba - abajo;

  const lista = D.unidades[nombre].map(u => {
    const el = document.createElement('p');
    el.className = 'unidad';
    el.textContent = u.texto;
    el.style.fontSize = `calc(var(--u) * ${(letra * 100 / 72).toFixed(3)}px)`;
    el.style.width = `${anchoFrac * 100}%`;
    if (alin === 'center') {
      el.style.left = '50%'; el.style.transform = 'translateX(-50%)'; el.style.textAlign = 'center';
    } else {
      el.style.left = `${x * 100}%`; el.style.textAlign = 'left';
    }
    capaTextos.appendChild(el);
    return { texto: u.texto, pausa: u.pausa, el, escena: nombre, tOn: null, tOff: null };
  });

  const altoEsc = escenario.clientHeight;
  const paginas = [];
  let actual = [], altoActual = 0;
  for (const u of lista) {
    u.alto = u.el.offsetHeight / altoEsc;
    let extra = u.alto + (actual.length ? hueco : 0);
    if (actual.length && altoActual + extra > capacidad) {
      paginas.push(actual); actual = []; altoActual = 0; extra = u.alto;
    }
    actual.push(u); altoActual += extra;
  }
  if (actual.length) paginas.push(actual);

  for (const pag of paginas) {
    const total = pag.reduce((s, u) => s + u.alto, 0) + hueco * (pag.length - 1);
    let y = (abajo + arriba) / 2 + total / 2;          // fracción desde ABAJO, como en Python
    pag.forEach((u, k) => {
      u.nuevaPagina = k === 0;
      u.el.style.top = `${(1 - y) * 100}%`;
      y -= u.alto + hueco;
      unidades.push(u);
    });
  }
}

function mostrar(u, ahora) {
  u.tOn = ahora;
  u.el.style.transition = `opacity ${C.DUR_FADE}s ease`;
  u.el.style.opacity = 1;
}
function ocultar(u, ahora) {
  u.tOff = ahora;
  u.el.style.transition = 'opacity 1s ease';
  u.el.style.opacity = 0;
}

// ---------------------------------------------------------------------------------------
// La animación (equivalente a la clase Animacion de mensaje.py)
// ---------------------------------------------------------------------------------------
const A = {
  esc: null, cur: null, morph: null, escena: 'polvo',
  azim: 0.4, elev: C.ELEVACION, azimBase: 0, tPrev: 0, tInicio: 0,
  pasos: [], k: 0, finMorph: 0, tBrillo: -99, petalos: [],
  presionado: null, arrastrando: false, terminado: false,
};
let musica = null, lienzo = null;
const retraso = new Float32Array(N), ruido = new Float32Array(3 * N);
const fase = new Float32Array(N), respira = new Float32Array(3 * N);
const X = new Float32Array(N), Y = new Float32Array(N), P = new Float32Array(N), ESC = new Float32Array(N);
const orden = new Uint32Array(N);
const datosGL = new Float32Array((N + 200) * 7);

function prepararParticulas() {
  for (let i = 0; i < N; i++) {
    retraso[i] = Math.random() * 0.35;
    let a = gauss(), b = gauss(), c = gauss();
    const n = Math.hypot(a, b, c) || 1, m = 0.2 + 0.5 * Math.random();
    ruido[3 * i] = a / n * m; ruido[3 * i + 1] = b / n * m; ruido[3 * i + 2] = c / n * m;
    fase[i] = Math.random() * 2 * Math.PI;
    respira[3 * i] = gauss() * 0.006; respira[3 * i + 1] = gauss() * 0.006; respira[3 * i + 2] = gauss() * 0.006;
    orden[i] = i;
  }
}

function construirPasos() {
  for (const nombre of ORDEN) {
    A.pasos.push(['morph', nombre]);
    for (const u of unidades) if (u.escena === nombre) A.pasos.push(['unidad', u]);
  }
  if (D.opciones.length) A.pasos.push(['pregunta', null]);
}

function ejecutarSiguiente(ahora) {
  if (A.k >= A.pasos.length) return;
  const [tipo, dato] = A.pasos[A.k++];
  if (tipo === 'morph') {
    const dur = A.escena === 'polvo' ? C.DUR_FORMACION : C.DUR_MORPH;
    A.morph = { A: copiar(A.cur), B: A.esc[dato], t0: ahora, dur };
    A.finMorph = ahora + dur;
    if (dato === 'final') A.azimBase = Math.round(A.azim / (2 * Math.PI)) * 2 * Math.PI;
    A.escena = dato;
    for (const u of unidades) if (u.tOn !== null && u.tOff === null) ocultar(u, ahora);
  } else if (tipo === 'unidad') {
    if (dato.nuevaPagina) for (const u of unidades) if (u.tOn !== null && u.tOff === null) ocultar(u, ahora);
    mostrar(dato, ahora);
  } else if (tipo === 'pregunta') {
    mostrarPregunta();
  }
  // Último paso: la canción va a su final (espera al siguiente compás de Gmaj7)
  if (A.k >= A.pasos.length && musica) musica.irAlFinal();
}

function esperandoToque(ahora) {
  if (A.k >= A.pasos.length || ahora < A.finMorph) return false;
  let ultimo = -1e9;
  for (const u of unidades) if (u.tOn !== null) ultimo = Math.max(ultimo, u.tOn);
  return ahora - ultimo > C.DUR_FADE;
}

// ---- Pregunta con botones ----
function mostrarPregunta() {
  const caja = document.getElementById('pregunta');
  document.getElementById('pregunta-texto').textContent = D.pregunta;
  const botones = document.getElementById('botones');
  botones.classList.toggle('columna', D.opciones.length > 2);
  for (const [etiqueta, respuesta] of D.opciones) {
    const b = document.createElement('button');
    b.textContent = etiqueta;
    b.addEventListener('click', ev => { ev.stopPropagation(); responder(respuesta); });
    b.addEventListener('pointerdown', ev => ev.stopPropagation());
    b.addEventListener('pointerup', ev => ev.stopPropagation());
    botones.appendChild(b);
  }
  // El mensaje final se desvanece para que la pregunta quede sola con las manos y la flor
  // (vuelve a aparecer cuando ella responde)
  const ahora = ahoraSeg();
  A.textoGuardado = unidades.filter(u => u.tOn !== null && u.tOff === null);
  for (const u of A.textoGuardado) ocultar(u, ahora);
  caja.style.display = 'block';
  requestAnimationFrame(() => { caja.style.opacity = 1; });
}

function responder(respuesta) {
  const ahora = ahoraSeg();
  const caja = document.getElementById('pregunta');
  caja.style.transition = 'opacity 0.6s ease';
  caja.style.opacity = 0;
  setTimeout(() => { caja.style.display = 'none'; }, 600);
  const r = document.getElementById('respuesta');
  r.textContent = respuesta;
  setTimeout(() => { r.style.opacity = 1; }, 500);
  // Regresa el mensaje final, poco después de la respuesta
  setTimeout(() => {
    for (const u of A.textoGuardado || []) { u.tOff = null; mostrar(u, ahoraSeg()); }
  }, 1300);
  A.tBrillo = ahora;
  soltarPetalos(ahora, 26);
}

// ---- La flor (tocar la peonía) ----
function proyectarPunto(p) {
  const ca = Math.cos(A.azim), sa = Math.sin(A.azim), ce = Math.cos(A.elev), se = Math.sin(A.elev);
  const x = p[0] * ca + p[2] * sa, z = -p[0] * sa + p[2] * ca, y = p[1];
  const prof = y * se + z * ce, esc = C.DIST_CAMARA / (C.DIST_CAMARA - prof);
  return [x * esc, (y * ce - z * se) * esc, esc];
}
function tocoLaFlor(px, py, ahora) {
  if (A.escena !== 'final' || ahora < A.finMorph) return false;
  const [fx, fy] = proyectarPunto(D.centroFlor);
  const [mx, my] = aMundo(px, py);
  return Math.hypot(mx - fx, my - fy) < 0.45;
}
function soltarPetalos(ahora, cantidad = 14) {
  const c = D.centroFlor;
  for (let i = 0; i < cantidad; i++) {
    A.petalos.push({
      p: [c[0] + gauss() * 0.08, c[1] + gauss() * 0.08, c[2] + gauss() * 0.08],
      v: [gauss() * 0.12, 0.15 + 0.25 * Math.random(), gauss() * 0.12],
      t0: ahora, fase: Math.random() * 6.28,
    });
  }
}

// ---- Toques y arrastre ----
function alPresionar(ev) {
  if (ev.target.closest && ev.target.closest('button')) return;
  A.presionado = { x: ev.clientX, y: ev.clientY, azim: A.azim, elev: A.elev };
  A.arrastrando = false;
}
function alMover(ev) {
  if (!A.presionado) return;
  const dx = ev.clientX - A.presionado.x, dy = ev.clientY - A.presionado.y;
  if (Math.hypot(dx, dy) > 8) A.arrastrando = true;
  if (A.arrastrando) {
    A.azim = A.presionado.azim - dx * 0.01;
    A.elev = clip(A.presionado.elev + dy * 0.007, -20 * Math.PI / 180, 60 * Math.PI / 180);
  }
}
function alSoltar(ev) {
  if (!A.presionado) return;
  const fueToque = !A.arrastrando;
  A.presionado = null; A.arrastrando = false;
  if (!fueToque) return;
  const ahora = ahoraSeg();
  if (tocoLaFlor(ev.clientX, ev.clientY, ahora)) {
    A.tBrillo = ahora; soltarPetalos(ahora);
  } else if (esperandoToque(ahora)) {
    ejecutarSiguiente(ahora);
  }
}
function alTecla(ev) {
  if ([' ', 'Enter', 'ArrowRight'].includes(ev.key)) {
    const ahora = ahoraSeg();
    if (esperandoToque(ahora)) ejecutarSiguiente(ahora);
  } else if (ev.key === 'm' || ev.key === 'M') {
    alternarSonido();
  }
}
function alternarSonido() {
  if (!musica) return;
  const silencio = musica.alternar();
  const b = document.getElementById('sonido');
  b.style.opacity = silencio ? 0.2 : 0.45;
  b.style.textDecoration = silencio ? 'line-through' : 'none';
}

// ---- Cuadro a cuadro ----
const ahoraSeg = () => (performance.now() - A.tInicio) / 1000;

function actualizar(ahora) {
  const dt = Math.max(ahora - A.tPrev, 0);
  A.tPrev = ahora;

  // 1) Historia: al terminar un cambio de escena, la primera frase aparece sola
  if (A.k === 0) ejecutarSiguiente(ahora);
  else if (A.k < A.pasos.length && A.pasos[A.k][0] === 'unidad' && A.pasos[A.k - 1][0] === 'morph'
           && ahora >= A.finMorph) ejecutarSiguiente(ahora);

  // 2) Morphing con smoothstep, retraso propio de cada partícula y "desarme" a media transición
  const cur = A.cur;
  if (A.morph) {
    const m = A.morph, t = (ahora - m.t0) / m.dur, a = m.A, b = m.B;
    if (t >= 1) {
      A.cur = copiar(b); A.morph = null;
    } else {
      for (let i = 0; i < N; i++) {
        const s = smoothstep((t - retraso[i]) / 0.65);
        const d = Math.sin(Math.PI * s) * 0.9;
        for (let c = 0; c < 3; c++) {
          const j = 3 * i + c;
          cur.pos[j] = a.pos[j] + (b.pos[j] - a.pos[j]) * s + ruido[j] * d;
          cur.rgb[j] = a.rgb[j] + (b.rgb[j] - a.rgb[j]) * s;
        }
        cur.alfa[i] = a.alfa[i] + (b.alfa[i] - a.alfa[i]) * s;
        cur.tam[i] = a.tam[i] + (b.tam[i] - a.tam[i]) * s;
        cur.pant[2 * i] = a.pant[2 * i] + (b.pant[2 * i] - a.pant[2 * i]) * s;
        cur.pant[2 * i + 1] = a.pant[2 * i + 1] + (b.pant[2 * i + 1] - a.pant[2 * i + 1]) * s;
      }
      cur.brillo = b.brillo; cur.hayBrillo = b.hayBrillo;
    }
  }

  // 3) Giro: el ramo da vueltas; las manos solo se mecen suave
  if (!A.arrastrando) {
    let elevObj;
    if (A.escena === 'final') {
      const obj = A.azimBase + 0.35 * Math.sin(0.3 * ahora);
      A.azim += (obj - A.azim) * Math.min(1, dt * 0.8);
      elevObj = 18 * Math.PI / 180;
    } else {
      A.azim += C.VEL_GIRO * dt;
      elevObj = C.ELEVACION;
    }
    A.elev += (elevObj - A.elev) * Math.min(1, dt * 0.4);
  }

  dibujar(ahora);

  // Pista pequeña abajo
  const pista = document.getElementById('pista');
  let texto = '';
  if (esperandoToque(ahora)) texto = PISTA_CONTINUAR;
  else if (A.escena === 'final' && ahora > A.finMorph + 2 && A.petalos.length === 0 && A.tBrillo < 0) texto = C.PISTA_FLOR;
  if (pista.textContent !== texto) pista.textContent = texto;
  pista.style.opacity = texto ? 0.25 + 0.15 * Math.sin(ahora * 2.2) : 0;
}

function dibujar(ahora) {
  const c = A.cur;
  const ca = Math.cos(A.azim), sa = Math.sin(A.azim), ce = Math.cos(A.elev), se = Math.sin(A.elev);
  const D_ = C.DIST_CAMARA;
  // Proyección (igual que proyectar() en mensaje.py) + "respiración" de cada punto
  for (let i = 0; i < N; i++) {
    const r = Math.sin(ahora * 1.3 + fase[i]);
    const px = c.pos[3 * i] + respira[3 * i] * r;
    const py = c.pos[3 * i + 1] + respira[3 * i + 1] * r;
    const pz = c.pos[3 * i + 2] + respira[3 * i + 2] * r;
    const x = px * ca + pz * sa, z = -px * sa + pz * ca;
    const prof = py * se + z * ce, esc = D_ / (D_ - prof);
    X[i] = x * esc + c.pant[2 * i];
    Y[i] = (py * ce - z * se) * esc + c.pant[2 * i + 1];
    P[i] = prof; ESC[i] = esc;
  }
  orden.sort((a, b) => P[a] - P[b]);                 // primero lo lejano, al final lo cercano

  // Tamaño: en Python el tamaño es en puntos²; diámetro en px = sqrt(tam) * 100/72 * escala
  const kTam = (100 / 72) * L.u * L.dpr;
  const pulso = c.hayBrillo
    ? (0.6 + 0.4 * Math.sin(ahora * 1.6)) * (1 + 2.5 * Math.exp(-(ahora - A.tBrillo) / 1.5)) : 1;
  let n = 0;
  for (let j = 0; j < N; j++) {
    const i = orden[j], o = 7 * n;
    const luz = clip(0.68 + 0.22 * P[i], 0.45, 1.1);
    datosGL[o] = X[i]; datosGL[o + 1] = Y[i];
    datosGL[o + 2] = Math.min(Math.sqrt(c.tam[i]) * ESC[i] * kTam, lienzo.tamMax);
    datosGL[o + 3] = Math.min(c.rgb[3 * i] * luz, 1);
    datosGL[o + 4] = Math.min(c.rgb[3 * i + 1] * luz, 1);
    datosGL[o + 5] = Math.min(c.rgb[3 * i + 2] * luz, 1);
    datosGL[o + 6] = clip(c.alfa[i] * (c.brillo[i] ? pulso : 1), 0, 1);
    n++;
  }

  // Pétalos que caen (despacio, meciéndose)
  A.petalos = A.petalos.filter(p => ahora - p.t0 < 5);
  for (const p of A.petalos) {
    if (n >= N + 200) break;
    const e = ahora - p.t0;
    const pos = [p.p[0] + p.v[0] * e + 0.1 * Math.sin(e * 1.8 + p.fase),
                 p.p[1] + p.v[1] * e - 0.09 * e * e,
                 p.p[2] + p.v[2] * e + 0.1 * Math.cos(e * 1.5 + p.fase)];
    const [x, y, esc] = proyectarPunto(pos);
    const o = 7 * n;
    datosGL[o] = x; datosGL[o + 1] = y;
    datosGL[o + 2] = Math.sqrt(26) * esc * kTam;
    datosGL[o + 3] = 0.949; datosGL[o + 4] = 0.114; datosGL[o + 5] = 0.059;   // #f21d0f
    datosGL[o + 6] = clip(e / 0.4, 0, 1) * clip((5 - e) / 1.5, 0, 1) * 0.85;
    n++;
  }

  // Mundo -> pantalla: el escenario ocupa sw x sh px dentro de la ventana W x H
  lienzo.dibujar(datosGL, n, L.sw / (L.W * MUNDO_X), L.sh / (L.H * MUNDO_Y),
                 lienzoEl.width, lienzoEl.height);
}

function cuadro(ts) {
  actualizar((ts - A.tInicio) / 1000);
  requestAnimationFrame(cuadro);
}

// ---------------------------------------------------------------------------------------
// Arranque: cargar todo, esperar el primer toque (para poder sonar) y empezar
// ---------------------------------------------------------------------------------------
async function principal() {
  ajustarPantalla();
  window.addEventListener('resize', ajustarPantalla);
  try {
    lienzo = new Lienzo(lienzoEl);
  } catch (err) {
    document.getElementById('cargando').textContent = 'Tu navegador no puede mostrar esto (falta WebGL).';
    return;
  }
  musica = new Musica(D.musica);
  const [escenas] = await Promise.all([
    cargarEscenas(),
    musica.cargar().catch(err => { console.warn('Sin música:', err); musica = null; }),
  ]);
  A.esc = escenas;
  A.cur = copiar(escenas.polvo);
  prepararParticulas();
  if (document.fonts && document.fonts.ready) await document.fonts.ready;
  for (const nombre of ORDEN) paginar(nombre);
  construirPasos();

  document.getElementById('cargando').classList.add('oculto');
  document.getElementById('toca').classList.remove('oculto');
  if (musica) document.getElementById('volumen').classList.remove('oculto');

  // Mientras espera el toque, ya se ve el polvo flotando de fondo
  A.tInicio = performance.now();
  let esperando = true;
  const fondo = ts => { if (esperando) { dibujar((ts - A.tInicio) / 1000); requestAnimationFrame(fondo); } };
  requestAnimationFrame(fondo);

  const inicio = document.getElementById('inicio');
  inicio.addEventListener('click', () => {
    esperando = false;
    const raiz = document.documentElement;
    if (raiz.requestFullscreen) raiz.requestFullscreen().catch(() => {});
    if (musica) { musica.iniciar(); document.getElementById('sonido').style.display = 'block'; }
    inicio.style.opacity = 0;
    setTimeout(() => inicio.remove(), 1200);
    A.tInicio = performance.now();
    A.tPrev = 0;
    window.addEventListener('pointerdown', alPresionar);
    window.addEventListener('pointermove', alMover);
    window.addEventListener('pointerup', alSoltar);
    window.addEventListener('keydown', alTecla);
    document.getElementById('sonido').addEventListener('pointerup', ev => { ev.stopPropagation(); alternarSonido(); });
    document.getElementById('sonido').addEventListener('pointerdown', ev => ev.stopPropagation());
    requestAnimationFrame(cuadro);
  }, { once: true });
}

principal();
