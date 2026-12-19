/*
 * Rubis 3DS — entrées : clavier, manette, boutons à l'écran, écran tactile
 * -------------------------------------------------------------------------
 * Le clavier est lu par position physique (event.code) : la disposition AZERTY
 * d'un Chromebook français fonctionne sans réglage, et les touches affichées
 * sont les vraies lettres grâce à navigator.keyboard.getLayoutMap() (Chrome).
 *
 * poll() renvoie l'état au format attendu par un cœur 3DS :
 *   buttons : masque de bits HID (même ordre que le registre PAD de la console)
 *   home    : bouton HOME (géré à part sur la vraie console)
 *   cp, cs  : stick circulaire et C-Stick, valeurs -1..1 (y vers le haut)
 *   touch   : { down, x 0..319, y 0..239 }
 */
'use strict';

const ACTIONS = [
  { id: 'A', label: 'A', group: 'Boutons' }, { id: 'B', label: 'B', group: 'Boutons' },
  { id: 'X', label: 'X', group: 'Boutons' }, { id: 'Y', label: 'Y', group: 'Boutons' },
  { id: 'L', label: 'L', group: 'Boutons' }, { id: 'R', label: 'R', group: 'Boutons' },
  { id: 'ZL', label: 'ZL (New 3DS)', group: 'Boutons' }, { id: 'ZR', label: 'ZR (New 3DS)', group: 'Boutons' },
  { id: 'START', label: 'Start', group: 'Boutons' }, { id: 'SELECT', label: 'Select', group: 'Boutons' },
  { id: 'HOME', label: 'Home', group: 'Boutons' },
  { id: 'DUP', label: 'Croix haut', group: 'Croix directionnelle' }, { id: 'DDOWN', label: 'Croix bas', group: 'Croix directionnelle' },
  { id: 'DLEFT', label: 'Croix gauche', group: 'Croix directionnelle' }, { id: 'DRIGHT', label: 'Croix droite', group: 'Croix directionnelle' },
  { id: 'CPUP', label: 'Stick haut', group: 'Stick circulaire' }, { id: 'CPDOWN', label: 'Stick bas', group: 'Stick circulaire' },
  { id: 'CPLEFT', label: 'Stick gauche', group: 'Stick circulaire' }, { id: 'CPRIGHT', label: 'Stick droite', group: 'Stick circulaire' },
  { id: 'CPMOD', label: 'Marche lente (50 %)', group: 'Stick circulaire' },
  { id: 'CSUP', label: 'C-Stick haut', group: 'C-Stick (New 3DS)' }, { id: 'CSDOWN', label: 'C-Stick bas', group: 'C-Stick (New 3DS)' },
  { id: 'CSLEFT', label: 'C-Stick gauche', group: 'C-Stick (New 3DS)' }, { id: 'CSRIGHT', label: 'C-Stick droite', group: 'C-Stick (New 3DS)' },
  { id: 'PAUSE', label: 'Pause / reprise', group: 'Raccourcis', hotkey: true },
  { id: 'FULL', label: 'Plein écran', group: 'Raccourcis', hotkey: true },
  { id: 'SAVE', label: 'Sauver l’état (rapide)', group: 'Raccourcis', hotkey: true },
  { id: 'LOAD', label: 'Charger l’état (rapide)', group: 'Raccourcis', hotkey: true }
];

const DEFAULT_KEYS = {
  A: 'KeyA', B: 'KeyS', X: 'KeyZ', Y: 'KeyX', L: 'KeyQ', R: 'KeyW', ZL: 'Digit1', ZR: 'Digit2',
  START: 'Enter', SELECT: 'Backspace', HOME: 'KeyB',
  DUP: 'KeyT', DDOWN: 'KeyG', DLEFT: 'KeyF', DRIGHT: 'KeyH',
  CPUP: 'ArrowUp', CPDOWN: 'ArrowDown', CPLEFT: 'ArrowLeft', CPRIGHT: 'ArrowRight', CPMOD: 'ShiftLeft',
  CSUP: 'KeyI', CSDOWN: 'KeyK', CSLEFT: 'KeyJ', CSRIGHT: 'KeyL',
  PAUSE: 'KeyP', FULL: 'KeyO', SAVE: 'Digit5', LOAD: 'Digit8'
};

/* Bits du registre HID de la 3DS */
const HID_BITS = { A: 0, B: 1, SELECT: 2, START: 3, DRIGHT: 4, DLEFT: 5, DUP: 6, DDOWN: 7, R: 8, L: 9, X: 10, Y: 11, ZL: 14, ZR: 15 };

/* Manette « standard » (Xbox, PlayStation, Switch Pro…) -> disposition Nintendo (A à droite, B en bas) */
const PAD_BUTTONS = { 0: 'B', 1: 'A', 2: 'Y', 3: 'X', 4: 'L', 5: 'R', 6: 'ZL', 7: 'ZR', 8: 'SELECT', 9: 'START', 12: 'DUP', 13: 'DDOWN', 14: 'DLEFT', 15: 'DRIGHT', 16: 'HOME' };

const KEY_NAMES = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Space: 'Espace', Enter: 'Entrée',
  Backspace: 'Retour arr.', Tab: 'Tab', ShiftLeft: 'Maj gauche', ShiftRight: 'Maj droite', ControlLeft: 'Ctrl gauche',
  ControlRight: 'Ctrl droite', AltLeft: 'Alt', AltRight: 'Alt Gr', MetaLeft: 'Recherche', Escape: 'Échap',
  Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Backquote: '`',
  Backslash: '\\', Comma: ',', Period: '.', Slash: '/', IntlBackslash: '<'
};

class Input {
  constructor(keymap) {
    this.keymap = { ...DEFAULT_KEYS, ...(keymap || {}) };
    this.down = new Set();          // touches clavier enfoncées (codes)
    this.virtual = new Set();       // boutons à l'écran enfoncés (ids)
    this.vstick = { x: 0, y: 0 };   // stick à l'écran (glisser)
    this.touch = { down: false, x: 0, y: 0 };
    this.layout = null;             // Map code -> caractère réel
    this.capture = null;            // remappage en cours
    this.onHotkey = () => {};
    this.onBindingsChanged = () => {};
    this.gamepadName = '';
    this.enabled = true;
    this.rebuildIndex();

    addEventListener('keydown', e => this.key(e, true), { capture: true });
    addEventListener('keyup', e => this.key(e, false), { capture: true });
    addEventListener('blur', () => { this.down.clear(); this.virtual.clear(); });
    try {
      navigator.keyboard?.getLayoutMap?.().then(m => { this.layout = m; this.onBindingsChanged(); }).catch(() => {});
    } catch (_) { /* refusé dans certains cadres : on garde les noms par défaut */ }
  }

  rebuildIndex() {
    this.byCode = new Map();
    for (const [act, code] of Object.entries(this.keymap)) if (code) this.byCode.set(code, act);
  }

  label(code) {
    if (!code) return '—';
    const ch = this.layout?.get?.(code);
    if (ch && ch.trim()) return ch.length === 1 ? ch.toUpperCase() : ch;
    if (KEY_NAMES[code]) return KEY_NAMES[code];
    if (/^Key[A-Z]$/.test(code)) return code.slice(3);
    if (/^Digit\d$/.test(code)) return code.slice(5);
    if (/^Numpad/.test(code)) return 'Pavé ' + code.slice(6);
    return code;
  }

  /* Remappage : la prochaine touche pressée devient la touche de `act`. */
  startCapture(act, done) { this.capture = { act, done }; }

  setKey(act, code) {
    for (const [a, c] of Object.entries(this.keymap)) if (c === code && a !== act) this.keymap[a] = '';
    this.keymap[act] = code; this.rebuildIndex(); this.onBindingsChanged();
  }

  resetKeys() { this.keymap = { ...DEFAULT_KEYS }; this.rebuildIndex(); this.onBindingsChanged(); }

  key(e, isDown) {
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA');
    if (this.capture && isDown) {
      e.preventDefault(); e.stopPropagation();
      const { act, done } = this.capture; this.capture = null;
      if (e.code === 'Escape') return done(null);
      if (e.code === 'Delete') { this.keymap[act] = ''; this.rebuildIndex(); this.onBindingsChanged(); return done(''); }
      this.setKey(act, e.code); return done(e.code);
    }
    if (typing || e.ctrlKey || e.metaKey || !this.enabled) return;
    const act = this.byCode.get(e.code);
    if (!act) return;
    if (document.querySelector('dialog[open]')) return;
    e.preventDefault();
    if (isDown) {
      if (!this.down.has(e.code) && ACTIONS.find(a => a.id === act)?.hotkey) this.onHotkey(act);
      this.down.add(e.code);
    } else this.down.delete(e.code);
  }

  isDown(act) {
    const code = this.keymap[act];
    return (code && this.down.has(code)) || this.virtual.has(act);
  }

  poll() {
    const pressed = new Set();
    for (const a of ACTIONS) if (!a.hotkey && this.isDown(a.id)) pressed.add(a.id);

    // Manette
    let gx = 0, gy = 0, hx = 0, hy = 0;
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    this.gamepadName = '';
    for (const p of pads) {
      if (!p || !p.connected) continue;
      this.gamepadName = p.id.replace(/\s*\(.*?\)\s*/g, ' ').trim() || 'Manette';
      p.buttons.forEach((b, i) => { if (b.pressed && PAD_BUTTONS[i]) pressed.add(PAD_BUTTONS[i]); });
      const dz = v => Math.abs(v) < 0.15 ? 0 : v;
      if (p.axes.length >= 2) { gx = dz(p.axes[0]); gy = -dz(p.axes[1]); }
      if (p.axes.length >= 4) { hx = dz(p.axes[2]); hy = -dz(p.axes[3]); }
      break;
    }

    const axis = (up, down, left, right) => {
      let x = (this.isDown(right) ? 1 : 0) - (this.isDown(left) ? 1 : 0);
      let y = (this.isDown(up) ? 1 : 0) - (this.isDown(down) ? 1 : 0);
      if (x && y) { x *= Math.SQRT1_2; y *= Math.SQRT1_2; }
      return { x, y };
    };
    const strongest = (...v) => v.reduce((a, b) => (b.x * b.x + b.y * b.y > a.x * a.x + a.y * a.y ? b : a));
    let cp = strongest(axis('CPUP', 'CPDOWN', 'CPLEFT', 'CPRIGHT'), { x: gx, y: gy }, this.vstick);
    if (this.isDown('CPMOD')) cp = { x: cp.x * 0.5, y: cp.y * 0.5 };
    const cs = strongest(axis('CSUP', 'CSDOWN', 'CSLEFT', 'CSRIGHT'), { x: hx, y: hy });
    for (const [id, v] of [['CPUP', cp.y > 0.3], ['CPDOWN', cp.y < -0.3], ['CPLEFT', cp.x < -0.3], ['CPRIGHT', cp.x > 0.3]]) if (v) pressed.add(id);

    let buttons = 0;
    for (const id of pressed) if (id in HID_BITS) buttons |= 1 << HID_BITS[id];
    return { buttons, home: pressed.has('HOME'), cp, cs, touch: { ...this.touch }, pressed };
  }
}

if (typeof module !== 'undefined') module.exports = { Input, ACTIONS, DEFAULT_KEYS, HID_BITS };
