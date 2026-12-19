/*
 * Rubis 3DS — contrat d'un cœur d'émulation + cœur de démonstration
 * -------------------------------------------------------------------
 * L'interface (app.js) ne sait rien de l'émulation : elle parle à un « cœur »
 * qui respecte ce contrat. Le futur vrai cœur (CPU ARM11, GPU PICA200, DSP,
 * services HLE, compilé en WebAssembly) prendra la place de DemoCore sans
 * toucher au reste.
 *
 *   class Core {
 *     name, description
 *     async init({ top, bottom, audio, log })  top: canvas 400×240, bottom: canvas 320×240
 *                                              audio.push(gauche, droite, freq) : Float32Array
 *     async load(rom, info)                    rom.read(offset, taille) -> Promise<Uint8Array>
 *                                              info : résultat d'inspectRom()
 *     frame(input)                             avance d'UNE image (1/59,83 s) et dessine
 *     reset()
 *     saveState() -> objet sérialisable        loadState(objet)
 *     destroy()
 *   }
 *
 * DemoCore n'émule rien : il vérifie que l'image, le son, le tactile et toutes
 * les commandes arrivent bien jusqu'au cœur, à la bonne cadence.
 */
'use strict';

const FPS_3DS = 268111856 / 4481136; // ≈ 59,83 images par seconde
const SAMPLE_RATE_3DS = 32728;

class DemoCore {
  constructor() {
    this.name = 'Cœur démo';
    this.description = 'Test de l’image, du son et des commandes. Aucune instruction du jeu n’est exécutée.';
  }

  async init({ top, bottom, audio }) {
    this.top = top.getContext('2d'); this.bot = bottom.getContext('2d'); this.audio = audio;
    this.paint = document.createElement('canvas'); this.paint.width = 320; this.paint.height = 240;
    this.pctx = this.paint.getContext('2d');
    this.reset();
  }

  async load(rom, info) {
    this.info = info;
    this.title = (info.smdh && pickTitle(info.smdh, this.lang || 'fr')) || null;
    this.icon = null;
    if (info.smdh) {
      const c = document.createElement('canvas'); c.width = c.height = 48;
      const { rgba } = info.smdh.iconLarge;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(rgba), 48, 48), 0, 0);
      this.icon = c;
    }
    this.reset();
  }

  reset() {
    this.t = 0; this.px = 200; this.py = 120; this.camX = 0; this.camZ = 0; this.prev = 0; this.lastTouch = null;
    this.pctx?.clearRect(0, 0, 320, 240);
  }

  saveState() { return { t: this.t, px: this.px, py: this.py, camX: this.camX, camZ: this.camZ, paint: this.paint.toDataURL() }; }

  loadState(s) {
    Object.assign(this, { t: s.t, px: s.px, py: s.py, camX: s.camX, camZ: s.camZ });
    const img = new Image();
    img.onload = () => { this.pctx.clearRect(0, 0, 320, 240); this.pctx.drawImage(img, 0, 0); };
    img.src = s.paint;
  }

  destroy() {}

  /* Bip court généré au format audio de la console (stéréo, 32 728 Hz) */
  beep(freq, pan) {
    const n = Math.round(SAMPLE_RATE_3DS * 0.09), l = new Float32Array(n), r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const env = Math.min(1, i / 60) * (1 - i / n) ** 2;
      const v = Math.sign(Math.sin(2 * Math.PI * freq * i / SAMPLE_RATE_3DS)) * 0.18 * env;
      l[i] = v * (1 - pan); r[i] = v * (1 + pan);
    }
    this.audio.push(l, r, SAMPLE_RATE_3DS);
  }

  frame(input) {
    this.t++;
    const b = input.buttons, edge = b & ~this.prev; this.prev = b;
    const notes = [[0, 659, 0.6], [1, 523, 0], [10, 784, 0], [11, 587, -0.6]];  // A B X Y
    for (const [bit, f, pan] of notes) if (edge & (1 << bit)) this.beep(f, pan);

    // Le stick déplace le personnage, la croix déplace la caméra
    this.px = Math.max(24, Math.min(376, this.px + input.cp.x * 3));
    this.py = Math.max(60, Math.min(210, this.py - input.cp.y * 3));
    if (b & (1 << 4)) this.camX += 2; if (b & (1 << 5)) this.camX -= 2;
    if (b & (1 << 6)) this.camZ += 2; if (b & (1 << 7)) this.camZ -= 2;
    this.camX += input.cs.x * 2; this.camZ += input.cs.y * 2;

    this.drawTop(input); this.drawBottom(input);
  }

  drawTop(input) {
    const g = this.top, t = this.t;
    const sky = g.createLinearGradient(0, 0, 0, 240);
    sky.addColorStop(0, '#1b1d4a'); sky.addColorStop(0.55, '#d4213d'); sky.addColorStop(0.56, '#2a0f1a'); sky.addColorStop(1, '#120a12');
    g.fillStyle = sky; g.fillRect(0, 0, 400, 240);
    // soleil
    g.fillStyle = '#ffd23f'; g.beginPath(); g.arc(200 - this.camX * 0.1, 128, 46, Math.PI, 0); g.fill();
    // sol en perspective
    const hz = 134; g.strokeStyle = 'rgba(255,210,63,.55)'; g.lineWidth = 1;
    for (let i = 0; i < 14; i++) {
      const z = ((i * 16 + this.camZ * 0.5 + t * 0.4) % 224 + 224) % 224;
      const y = hz + (z / 224) ** 2 * 106;
      g.beginPath(); g.moveTo(0, y); g.lineTo(400, y); g.stroke();
    }
    for (let i = -12; i <= 12; i++) {
      g.beginPath(); g.moveTo(200 + i * 8 - this.camX * 0.05, hz); g.lineTo(200 + i * 70 - this.camX, 240); g.stroke();
    }
    // personnage = icône du jeu (ou losange)
    const bob = Math.sin(t / 9) * 3;
    g.fillStyle = 'rgba(0,0,0,.35)'; g.beginPath(); g.ellipse(this.px, this.py + 26, 22, 6, 0, 0, Math.PI * 2); g.fill();
    if (this.icon) { g.imageSmoothingEnabled = false; g.drawImage(this.icon, this.px - 24, this.py - 24 + bob, 48, 48); }
    else {
      g.fillStyle = '#ffffff'; g.beginPath(); g.moveTo(this.px, this.py - 22 + bob); g.lineTo(this.px + 18, this.py + bob);
      g.lineTo(this.px, this.py + 22 + bob); g.lineTo(this.px - 18, this.py + bob); g.closePath(); g.fill();
    }
    // textes
    g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect(0, 0, 400, 22);
    g.fillStyle = '#fff'; g.font = '700 11px system-ui, sans-serif'; g.textBaseline = 'middle';
    g.fillText(this.title ? this.title.short : (this.info?.productCode || (this.info?.file ? 'Jeu chargé' : 'Mode démo, sans jeu')), 8, 11);
    g.textAlign = 'right'; g.fillStyle = '#ffd23f'; g.fillText('CŒUR DÉMO · aucune émulation', 392, 11); g.textAlign = 'left';
  }

  drawBottom(input) {
    const g = this.bot, p = input.pressed;
    g.fillStyle = '#f4f1ea'; g.fillRect(0, 0, 320, 240);
    g.strokeStyle = '#e3ddd0'; g.lineWidth = 1;
    for (let x = 0; x <= 320; x += 16) { g.beginPath(); g.moveTo(x + .5, 0); g.lineTo(x + .5, 240); g.stroke(); }
    for (let y = 0; y <= 240; y += 16) { g.beginPath(); g.moveTo(0, y + .5); g.lineTo(320, y + .5); g.stroke(); }

    // dessin au doigt / au pavé tactile
    const tc = input.touch;
    if (tc.down) {
      const pc = this.pctx; pc.strokeStyle = '#d4213d'; pc.lineWidth = 4; pc.lineCap = 'round';
      pc.beginPath(); const from = this.lastTouch || tc; pc.moveTo(from.x, from.y); pc.lineTo(tc.x + .01, tc.y); pc.stroke();
      this.lastTouch = { x: tc.x, y: tc.y };
    } else this.lastTouch = null;
    g.drawImage(this.paint, 0, 0);

    g.fillStyle = '#17181c'; g.font = '800 12px system-ui, sans-serif'; g.textBaseline = 'top';
    g.fillText('Écran tactile : dessine ici', 10, 8);
    g.font = '600 10px system-ui, sans-serif'; g.fillStyle = '#6b6457';
    g.fillText(tc.down ? `x ${tc.x}  y ${tc.y}` : 'souris, pavé tactile ou doigt', 10, 24);

    // boutons
    const keys = ['L', 'ZL', 'ZR', 'R', 'Y', 'X', 'B', 'A', 'SELECT', 'START', 'HOME'];
    const names = { SELECT: 'SEL', START: 'STA', HOME: 'HOM' };
    keys.forEach((k, i) => {
      const x = 10 + (i % 6) * 50, y = 168 + Math.floor(i / 6) * 34, on = p.has(k);
      g.fillStyle = on ? '#d4213d' : '#fff'; g.strokeStyle = '#17181c'; g.lineWidth = 1.5;
      g.beginPath(); g.roundRect(x, y, 44, 26, 8); g.fill(); g.stroke();
      g.fillStyle = on ? '#fff' : '#17181c'; g.font = '800 11px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(names[k] || k, x + 22, y + 13); g.textAlign = 'left'; g.textBaseline = 'top';
    });
    // sticks
    const stick = (cx, cy, v, label) => {
      g.strokeStyle = '#17181c'; g.fillStyle = '#fff'; g.lineWidth = 1.5;
      g.beginPath(); g.arc(cx, cy, 26, 0, Math.PI * 2); g.fill(); g.stroke();
      g.fillStyle = '#d4213d'; g.beginPath(); g.arc(cx + v.x * 20, cy - v.y * 20, 8, 0, Math.PI * 2); g.fill();
      g.fillStyle = '#6b6457'; g.font = '600 10px system-ui, sans-serif'; g.textAlign = 'center';
      g.fillText(label, cx, cy + 30); g.textAlign = 'left';
    };
    stick(250, 70, input.cp, 'Stick'); stick(284, 124, input.cs, 'C-Stick');
    const d = (k, x, y) => { g.fillStyle = p.has(k) ? '#d4213d' : '#17181c'; g.fillRect(x, y, 14, 14); };
    d('DUP', 214, 108); d('DDOWN', 214, 136); d('DLEFT', 200, 122); d('DRIGHT', 228, 122);
  }
}

if (typeof module !== 'undefined') module.exports = { DemoCore, FPS_3DS, SAMPLE_RATE_3DS };
