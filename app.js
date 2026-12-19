/*
 * Rubis 3DS — interface : fichiers, boucle de jeu, son, réglages
 * ----------------------------------------------------------------
 * Ce fichier relie tout : il ouvre les .3ds/.7z, inspecte la ROM, donne la
 * ROM au cœur, fait tourner la boucle à 59,83 images/s et gère l'interface.
 */
'use strict';
{
  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('rubis.' + k); return v ? JSON.parse(v) : d; } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem('rubis.' + k, JSON.stringify(v)); } catch (_) { } }
  };
  const settings = Object.assign({ layout: 'console', filter: 'pixel', volume: 70, lang: 'fr', pauseHidden: true }, store.get('settings', {}));
  const nf = (v, d = 1) => v.toLocaleString('fr-FR', { maximumFractionDigits: d });
  const fmtSize = b => b >= 2 ** 30 ? nf(b / 2 ** 30, 2) + ' Go' : b >= 2 ** 20 ? nf(b / 2 ** 20) + ' Mo' : nf(b / 1024) + ' Ko';

  /* ---------- Son : file de tampons courts (fonctionne partout, sans AudioWorklet) ---------- */
  class AudioOut {
    constructor() { this.ctx = null; this.next = 0; this.vol = 0.7; }
    ensure() {
      try {
        if (!this.ctx) {
          this.ctx = new AudioContext({ latencyHint: 'interactive' });
          this.gain = this.ctx.createGain(); this.gain.gain.value = this.vol; this.gain.connect(this.ctx.destination);
        }
        if (this.ctx.state === 'suspended') this.ctx.resume();
      } catch (_) { /* pas de son possible */ }
    }
    setVolume(v) { this.vol = v; if (this.gain) this.gain.gain.value = v; }
    push(left, right, rate) {
      const c = this.ctx; if (!c || c.state !== 'running' || !left.length) return;
      const buf = c.createBuffer(2, left.length, rate);
      buf.copyToChannel(left, 0); buf.copyToChannel(right, 1);
      const src = c.createBufferSource(); src.buffer = buf; src.connect(this.gain);
      const now = c.currentTime;
      if (this.next < now + 0.01 || this.next > now + 0.25) this.next = now + 0.03; // rattrape les décalages
      src.start(this.next); this.next += buf.duration;
    }
  }

  const input = new Input(store.get('keys', null));
  const audio = new AudioOut(); audio.setVolume(settings.volume / 100);
  const topC = $('top'), botC = $('bottom'), stage = $('stage');
  let core = null, running = false, paused = false, autoPaused = false, game = null, quickState = null, worker = null;

  /* ---------- Petits utilitaires d'interface ---------- */
  let toastTimer = 0;
  function toast(msg, ms = 3500) {
    const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
  }
  function overlay(title, text, actions = [], progress = null) {
    $('overlay').classList.remove('hidden');
    $('ovTitle').textContent = title; $('ovText').textContent = text || '';
    const box = $('ovActions'); box.textContent = '';
    for (const a of actions) {
      const b = document.createElement('button'); b.className = 'pill' + (a.ghost ? ' ghost' : '');
      b.textContent = a.label; b.addEventListener('click', a.fn); box.append(b);
    }
    $('progress').classList.toggle('hidden', progress === null);
    if (progress !== null) $('progBar').style.width = (progress * 100).toFixed(1) + '%';
  }
  const hideOverlay = () => $('overlay').classList.add('hidden');
  const pickFile = () => $('fileInput').click();
  const idle = () => overlay('Aucun jeu chargé', 'Ouvre un fichier .3ds ou .7z, ou glisse-le sur la page.',
    [{ label: 'Ouvrir un jeu', fn: pickFile }, { label: 'Essayer sans jeu', fn: () => start(null, {}), ghost: true }]);
  function failed(msg) {
    running = false; game = null; syncButtons();
    $('gameInfo').classList.add('hidden'); $('dropHint').classList.remove('hidden');
    overlay('Impossible d’ouvrir ce fichier', msg, [{ label: 'Choisir un autre fichier', fn: pickFile }, { label: 'Essayer sans jeu', fn: () => start(null, {}), ghost: true }]);
  }

  /* ---------- Ouverture des fichiers ---------- */
  async function openFile(file) {
    if (!file) return;
    audio.ensure();
    stopWorker();
    running = false; paused = false; syncButtons();
    try {
      const head = new Uint8Array(await file.slice(0, 6).arrayBuffer());
      const is7z = head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf;
      if (is7z) open7z(file); else await loadRom(new BlobRom(file, file.name));
    } catch (e) { failed(e.message); }
  }

  function stopWorker() { if (worker) { worker.terminate(); worker = null; } }

  function open7z(file) {
    overlay('Lecture de l’archive…', file.name, [], 0);
    try { worker = new Worker('js/sevenzip-worker.js'); }
    catch (e) { return failed('Le décompresseur ne peut pas démarrer ici : ' + e.message); }
    const t0 = { t: 0 };
    worker.onerror = e => { stopWorker(); failed('Erreur du décompresseur : ' + (e.message || 'inconnue')); };
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'error') { stopWorker(); failed(m.message); }
      else if (m.type === 'list') {
        const roms = m.entries.filter(e => !e.dir && /\.(3ds|cci|cxi)$/i.test(e.name));
        if (!roms.length) {
          stopWorker();
          const names = m.entries.filter(e => !e.dir).slice(0, 6).map(e => e.name.split(/[\\/]/).pop()).join(', ');
          return failed('Aucun fichier .3ds dans cette archive.' + (names ? ' Elle contient : ' + names + '.' : ''));
        }
        if (roms.length === 1) return extract(file, roms[0]);
        const list = $('pickList'); list.textContent = '';
        $('pickText').textContent = 'Cette archive contient ' + roms.length + ' jeux. Choisis celui à lancer.';
        for (const r of roms) {
          const li = document.createElement('li'), b = document.createElement('button'), s = document.createElement('span');
          b.textContent = r.name.split(/[\\/]/).pop(); s.textContent = fmtSize(r.size); b.append(s);
          b.addEventListener('click', () => { $('dlgPick').close(); extract(file, r); });
          li.append(b); list.append(li);
        }
        $('dlgPick').showModal();
        $('dlgPick').onclose = () => { if (worker && !worker.extracting) { stopWorker(); idle(); } };
      } else if (m.type === 'progress') {
        const el = (performance.now() - t0.t) / 1000, speed = m.done / Math.max(el, 0.1);
        const left = speed > 0 ? (m.total - m.done) / speed : 0;
        overlay('Décompression…', `${fmtSize(m.done)} sur ${fmtSize(m.total)} · ${fmtSize(speed)}/s` + (m.done && left > 2 ? ` · encore ${Math.ceil(left)} s` : ''),
          [{ label: 'Annuler', fn: () => { stopWorker(); idle(); }, ghost: true }], m.done / Math.max(m.total, 1));
      } else if (m.type === 'done') {
        stopWorker();
        loadRom(new BlobRom(m.blob, m.name)).catch(e => failed(e.message));
      }
    };
    worker.postMessage({ cmd: 'list', file });

    function extract(f, entry) {
      worker.extracting = true; t0.t = performance.now();
      overlay('Décompression…', entry.name.split(/[\\/]/).pop(), [{ label: 'Annuler', fn: () => { stopWorker(); idle(); }, ghost: true }], 0);
      worker.postMessage({ cmd: 'extract', file: f, index: entry.index });
    }
  }

  async function loadRom(rom) {
    overlay('Analyse du jeu…', rom.name, []);
    const info = await inspectRom(rom);
    game = { rom, info };
    renderGame(info);
    if (info.encrypted) {
      overlay('ROM chiffrée', 'Ce jeu doit être déchiffré avant de pouvoir être émulé. Le cœur démo peut quand même tester tes commandes.',
        [{ label: 'Tester les commandes', fn: () => start(rom, info) }, { label: 'Autre fichier', fn: pickFile, ghost: true }]);
      return;
    }
    await start(rom, info);
  }

  async function start(rom, info) {
    audio.ensure();
    if (!core) {
      const CoreClass = window.RubisCore || DemoCore; // le vrai cœur prendra la place du cœur démo
      core = new CoreClass();
      await core.init({ top: topC, bottom: botC, audio, log: (...a) => console.log('[cœur]', ...a) });
      $('coreName').textContent = core.name + ' : ' + core.description;
    }
    core.lang = settings.lang;
    await core.load(rom, info);
    quickState = null;
    running = true; paused = false; hideOverlay(); syncButtons();
    topC.focus?.(); window.focus();
    if (!info.file) toast('Mode démo : bouge avec les flèches, appuie sur A, S, Z, X, dessine sur l’écran du bas.');
  }

  function syncButtons() {
    for (const id of ['btnPause', 'btnReset', 'btnSave', 'btnLoad']) $(id).disabled = !running;
    $('btnLoad').disabled = !running || !quickState;
    $('btnPause').textContent = paused ? 'Reprendre' : 'Pause';
    $('led').classList.toggle('on', running && !paused);
  }

  function setPaused(p) {
    if (!running) return;
    paused = p; autoPaused = false; syncButtons();
    if (p) overlay('En pause', 'Appuie sur ' + input.label(input.keymap.PAUSE) + ' ou sur Reprendre.', [{ label: 'Reprendre', fn: () => setPaused(false) }]);
    else { hideOverlay(); window.focus(); }
  }
  function saveState() { if (!running) return; quickState = core.saveState(); syncButtons(); toast('État sauvegardé (emplacement rapide).'); }
  function loadState() { if (!running || !quickState) return; core.loadState(quickState); toast('État rechargé.'); }
  async function toggleFull() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await stage.requestFullscreen({ navigationUI: 'hide' });
    } catch (_) { toast('Le plein écran est bloqué ici. Ouvre la page dans son propre onglet pour l’utiliser.'); }
  }
  document.addEventListener('fullscreenchange', () => { $('btnFull').textContent = document.fullscreenElement ? 'Quitter le plein écran' : 'Plein écran'; });

  input.onHotkey = id => ({ PAUSE: () => setPaused(!paused), FULL: toggleFull, SAVE: saveState, LOAD: loadState })[id]?.();

  /* ---------- Carte du jeu ---------- */
  function renderGame(info) {
    $('dropHint').classList.add('hidden');
    const box = $('gameInfo'); box.classList.remove('hidden'); box.textContent = '';
    const t = pickTitle(info.smdh, settings.lang);
    const head = document.createElement('div'); head.className = 'game';
    const cv = document.createElement('canvas'); cv.width = cv.height = 48;
    const g = cv.getContext('2d');
    if (info.smdh) g.putImageData(new ImageData(new Uint8ClampedArray(info.smdh.iconLarge.rgba), 48, 48), 0, 0);
    else { g.fillStyle = '#d4213d'; g.fillRect(0, 0, 48, 48); g.fillStyle = '#fff'; g.font = '900 15px Nunito, sans-serif'; g.textAlign = 'center'; g.fillText('3DS', 24, 30); }
    const txt = document.createElement('div'), h = document.createElement('h3'), p = document.createElement('p');
    h.textContent = t ? t.short : (info.productCode || info.file);
    p.textContent = t ? (t.publisher || t.long) : info.file;
    txt.append(h, p); head.append(cv, txt); box.append(head);

    const badges = document.createElement('div'); badges.className = 'badges';
    const badge = (text, cls) => { const s = document.createElement('span'); s.className = 'badge ' + cls; s.textContent = text; badges.append(s); };
    badge(info.encrypted ? 'Chiffrée' : 'Déchiffrée', info.encrypted ? 'bad' : 'ok');
    if (info.newOnly) badge('New 3DS uniquement', 'info');
    if (info.exheader?.codeCompressed) badge('Code compressé', 'info');
    box.append(badges);

    const dl = document.createElement('dl'); dl.className = 'facts';
    const fact = (k, v) => { if (!v) return; const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; dl.append(dt, dd); };
    if (t && t.long && t.long !== t.short) fact('Titre complet', t.long);
    fact('Code produit', info.productCode);
    fact('Title ID', info.titleId);
    fact('Régions', info.smdh?.regions.join(', '));
    fact('Version', info.ncch ? 'v' + info.ncch.version : '');
    fact('Format', info.format);
    fact('Taille', fmtSize(info.size));
    fact('Partitions', info.partitions.map(x => x.name).join(', '));
    fact('Code (.text)', info.exheader ? info.exheader.textAddr + ' · ' + fmtSize(info.exheader.textSize) : '');
    fact('Fichier', info.file);
    box.append(dl);
    for (const w of info.warnings) { const d = document.createElement('p'); d.className = 'warn'; d.textContent = w; box.append(d); }
  }

  /* ---------- Boutons, glisser-déposer ---------- */
  $('btnOpen').addEventListener('click', pickFile);
  $('fileInput').addEventListener('change', e => { openFile(e.target.files[0]); e.target.value = ''; });
  $('btnPause').addEventListener('click', () => setPaused(!paused));
  $('btnReset').addEventListener('click', () => { if (running) { core.reset(); toast('Jeu réinitialisé.'); } });
  $('btnSave').addEventListener('click', saveState);
  $('btnLoad').addEventListener('click', loadState);
  $('btnFull').addEventListener('click', toggleFull);
  $('focusHint').addEventListener('click', () => window.focus());

  let dragDepth = 0;
  addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; $('dropzone').classList.remove('hidden'); e.preventDefault(); } });
  addEventListener('dragover', e => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropzone').classList.add('hidden'); } });
  addEventListener('drop', e => {
    e.preventDefault(); dragDepth = 0; $('dropzone').classList.add('hidden');
    const f = e.dataTransfer?.files?.[0]; if (f) openFile(f);
  });

  /* ---------- Boutons tactiles du boîtier ---------- */
  const actEls = [...document.querySelectorAll('.base [data-act]')].filter(el => el.tagName === 'BUTTON');
  for (const el of actEls) {
    const act = el.dataset.act;
    el.addEventListener('pointerdown', e => { e.preventDefault(); audio.ensure(); el.setPointerCapture(e.pointerId); input.virtual.add(act); });
    const up = () => input.virtual.delete(act);
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('lostpointercapture', up);
    el.addEventListener('contextmenu', e => e.preventDefault());
    el.tabIndex = -1;
  }
  const cpad = $('cpad');
  const stickMove = e => {
    const r = cpad.getBoundingClientRect(), rad = r.width * 0.42;
    let x = (e.clientX - r.left - r.width / 2) / rad, y = -(e.clientY - r.top - r.height / 2) / rad;
    const m = Math.hypot(x, y); if (m > 1) { x /= m; y /= m; }
    input.vstick = { x, y };
  };
  cpad.addEventListener('pointerdown', e => { e.preventDefault(); cpad.setPointerCapture(e.pointerId); stickMove(e); });
  cpad.addEventListener('pointermove', e => { if (cpad.hasPointerCapture(e.pointerId)) stickMove(e); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) cpad.addEventListener(ev, () => { input.vstick = { x: 0, y: 0 }; });

  /* ---------- Écran tactile (souris, pavé tactile, doigt, stylet) ---------- */
  const touchAt = e => {
    const r = botC.getBoundingClientRect();
    input.touch.x = Math.max(0, Math.min(319, Math.floor((e.clientX - r.left) / r.width * 320)));
    input.touch.y = Math.max(0, Math.min(239, Math.floor((e.clientY - r.top) / r.height * 240)));
  };
  botC.addEventListener('pointerdown', e => { e.preventDefault(); botC.setPointerCapture(e.pointerId); touchAt(e); input.touch.down = true; window.focus(); });
  botC.addEventListener('pointermove', e => { if (input.touch.down) touchAt(e); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) botC.addEventListener(ev, () => { input.touch.down = false; });
  topC.addEventListener('pointerdown', () => window.focus());

  /* ---------- Boucle principale ---------- */
  const FRAME_MS = 1000 / FPS_3DS;
  let last = performance.now(), acc = 0, frames = 0, fpsT = last, lastPad = null, lastHint = null;
  const lit = new Map();
  function loop(now) {
    requestAnimationFrame(loop);
    const st = input.poll();
    for (const el of actEls) { const on = st.pressed.has(el.dataset.act); if (lit.get(el) !== on) { lit.set(el, on); el.classList.toggle('on', on); } }
    $('nub').style.transform = `translate(${(st.cp.x * 2.2).toFixed(2)}cqw,${(-st.cp.y * 2.2).toFixed(2)}cqw)`;
    if (input.gamepadName !== lastPad) { lastPad = input.gamepadName; $('padName').textContent = lastPad ? 'Manette détectée : ' + lastPad + '.' : 'Branche une manette USB ou Bluetooth : elle est reconnue toute seule.'; }
    const hint = running && !paused && !document.hasFocus();
    if (hint !== lastHint) { lastHint = hint; $('focusHint').classList.toggle('hidden', !hint); }

    if (!running || paused) { last = now; fpsT = now; frames = 0; return; }
    acc += Math.min(now - last, 250); last = now;
    let n = 0;
    while (acc >= FRAME_MS && n < 3) { core.frame(st); acc -= FRAME_MS; n++; frames++; }
    if (n === 3) acc = 0; // l'appareil n'arrive pas à suivre : on ne cumule pas le retard
    if (now - fpsT >= 1000) { $('fps').textContent = nf(frames * 1000 / (now - fpsT)); frames = 0; fpsT = now; }
  }
  requestAnimationFrame(loop);

  document.addEventListener('visibilitychange', () => {
    if (!settings.pauseHidden || !running) return;
    if (document.hidden && !paused) { paused = true; autoPaused = true; syncButtons(); }
    else if (!document.hidden && autoPaused) { paused = false; autoPaused = false; syncButtons(); }
  });

  /* ---------- Commandes : légende + remappage ---------- */
  function renderLegend() {
    const k = c => input.label(input.keymap[c]);
    const rows = [['A', k('A')], ['B', k('B')], ['X', k('X')], ['Y', k('Y')], ['L', k('L')], ['R', k('R')],
      ['Start', k('START')], ['Select', k('SELECT')], ['Stick', [k('CPLEFT'), k('CPUP'), k('CPDOWN'), k('CPRIGHT')].join(' ')],
      ['Croix', [k('DLEFT'), k('DUP'), k('DDOWN'), k('DRIGHT')].join(' ')], ['Home', k('HOME')], ['Pause', k('PAUSE')]];
    const box = $('keyLegend'); box.textContent = '';
    for (const [name, key] of rows) {
      const d = document.createElement('div'), s = document.createElement('span'), kb = document.createElement('kbd');
      s.textContent = name; kb.textContent = key; d.append(s, kb); box.append(d);
    }
  }
  function renderKeyMap() {
    const box = $('keyMap'); box.textContent = '';
    const groups = [...new Set(ACTIONS.map(a => a.group))];
    for (const gname of groups) {
      const sec = document.createElement('section'), h = document.createElement('h3'), rows = document.createElement('div');
      h.textContent = gname; rows.className = 'rows';
      for (const a of ACTIONS.filter(x => x.group === gname)) {
        const row = document.createElement('div'), lab = document.createElement('span'), b = document.createElement('button');
        row.className = 'row'; lab.textContent = a.label; b.className = 'bind'; b.id = 'bind-' + a.id;
        b.textContent = input.label(input.keymap[a.id]);
        b.addEventListener('click', () => {
          document.querySelectorAll('.bind.wait').forEach(x => { x.classList.remove('wait'); });
          b.classList.add('wait'); b.textContent = 'Appuie sur une touche…';
          input.startCapture(a.id, () => renderKeyMap());
        });
        row.append(lab, b); rows.append(row);
      }
      sec.append(h, rows); box.append(sec);
    }
  }
  input.onBindingsChanged = () => { store.set('keys', input.keymap); renderLegend(); if ($('dlgKeys').open) renderKeyMap(); };
  const openKeys = () => { renderKeyMap(); $('dlgKeys').showModal(); };
  $('btnKeys').addEventListener('click', openKeys); $('btnKeys2').addEventListener('click', openKeys);
  $('keysReset').addEventListener('click', () => { input.resetKeys(); toast('Touches par défaut remises.'); });
  $('dlgKeys').addEventListener('close', () => { input.capture = null; });
  for (const b of document.querySelectorAll('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());

  /* ---------- Réglages ---------- */
  function applySettings() {
    stage.className = 'stage' + (settings.layout !== 'console' ? ' bare lay-' + settings.layout : '') + (settings.filter === 'smooth' ? ' smooth' : '');
    audio.setVolume(settings.volume / 100);
    if (core) core.lang = settings.lang;
    if (game) renderGame(game.info);
    $('under').textContent = settings.layout === 'top'
      ? 'Écran du bas masqué : le tactile est indisponible dans cette disposition.'
      : 'Le clavier suit la position des touches : ça marche aussi en AZERTY.';
    store.set('settings', settings);
  }
  const bindSetting = (id, key, read) => {
    const el = $(id);
    if (el.type === 'checkbox') el.checked = settings[key]; else el.value = settings[key];
    el.addEventListener(el.type === 'range' ? 'input' : 'change', () => { settings[key] = read(el); applySettings(); });
  };
  bindSetting('setLayout', 'layout', el => el.value);
  bindSetting('setFilter', 'filter', el => el.value);
  bindSetting('setVolume', 'volume', el => +el.value);
  bindSetting('setLang', 'lang', el => el.value);
  bindSetting('setPauseHidden', 'pauseHidden', el => el.checked);
  $('btnSettings').addEventListener('click', () => $('dlgSettings').showModal());

  /* ---------- Ce que l'appareil sait faire (utile pour le futur vrai cœur) ---------- */
  function capabilities() {
    let gl2 = false; try { gl2 = !!document.createElement('canvas').getContext('webgl2'); } catch (_) { }
    let simd = false;
    try { simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch (_) { }
    const threads = !!(self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined');
    const cros = navigator.userAgentData?.platform === 'Chrome OS' || /CrOS/.test(navigator.userAgent);
    const list = [
      ['Système', cros ? 'ChromeOS' : (navigator.userAgentData?.platform || 'autre'), null],
      ['Processeur', (navigator.hardwareConcurrency || '?') + ' cœurs', null],
      ['Mémoire', navigator.deviceMemory ? '≈ ' + navigator.deviceMemory + ' Go' : 'inconnue', null],
      ['WebAssembly', typeof WebAssembly === 'object' ? 'oui' : 'non', typeof WebAssembly === 'object'],
      ['WebAssembly SIMD', simd ? 'oui' : 'non', simd],
      ['WebGL 2', gl2 ? 'oui' : 'non', gl2],
      ['WebGPU', 'gpu' in navigator ? 'oui' : 'non', 'gpu' in navigator],
      ['Threads WebAssembly', threads ? 'oui' : 'non', threads]
    ];
    const ul = $('caps'); ul.textContent = '';
    for (const [k, v, ok] of list) {
      const li = document.createElement('li'), a = document.createElement('span'), b = document.createElement('b');
      a.textContent = k; b.textContent = v; if (ok !== null) b.className = ok ? 'y' : 'n'; li.append(a, b); ul.append(li);
    }
    $('capsNote').textContent = threads
      ? 'Tout est prêt pour un cœur multithread.'
      : 'Les threads WebAssembly sont coupés dans cet aperçu. Le vrai cœur en aura besoin : la page devra être hébergée avec les en-têtes COOP et COEP.';
  }

  /* ---------- Démarrage ---------- */
  applySettings(); renderLegend(); capabilities(); idle();
  // écran du bas en attente
  { const g = botC.getContext('2d'); g.fillStyle = '#16171b'; g.fillRect(0, 0, 320, 240); g.fillStyle = '#5b5d66'; g.font = '700 12px Nunito, sans-serif'; g.textAlign = 'center'; g.fillText('Écran tactile', 160, 124); }
  { const g = topC.getContext('2d'); g.fillStyle = '#0d0d10'; g.fillRect(0, 0, 400, 240); }
}
