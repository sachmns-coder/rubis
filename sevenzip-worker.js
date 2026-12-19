/*
 * Rubis 3DS — décodeur d'archives .7z (Web Worker)
 * ------------------------------------------------
 * JavaScript pur, aucune dépendance. Gère :
 *   - les en-têtes 7z normaux et compressés (kEncodedHeader)
 *   - les méthodes Copy, LZMA et LZMA2 (ce qu'utilise 7-Zip par défaut)
 *   - les archives « solides » (plusieurs fichiers dans un même bloc)
 * Pas géré (message d'erreur clair) : chiffrement AES, BCJ/BCJ2, PPMd, BZip2, Zstd.
 *
 * Le fichier extrait n'est jamais gardé en entier dans la RAM du worker :
 * il est assemblé morceau par morceau dans un Blob, que Chrome peut
 * déporter sur le disque. Important sur un Chromebook avec 4 Go de RAM.
 *
 * Messages reçus :  {cmd:'list', file}            -> {type:'list', entries}
 *                   {cmd:'extract', file, index}  -> {type:'progress'...} puis {type:'done', blob, name, size}
 */
'use strict';

/* ---------- Source de données (File dans le worker, autre chose dans les tests) ---------- */
function fileSource(file) {
  const fr = new FileReaderSync();
  return {
    size: file.size,
    read(start, len) {
      return new Uint8Array(fr.readAsArrayBuffer(file.slice(start, start + len)));
    }
  };
}

/* Flux d'entrée séquentiel avec tampon de 4 Mo. */
class InStream {
  constructor(src, start, size) {
    this.src = src; this.pos = start; this.end = start + size;
    this.buf = new Uint8Array(0); this.i = 0;
  }
  refill() {
    const n = Math.min(4 << 20, this.end - this.pos);
    if (n <= 0) throw new Error('Archive tronquée (fin de données inattendue)');
    this.buf = this.src.read(this.pos, n); this.pos += n; this.i = 0;
  }
  byte() {
    if (this.i >= this.buf.length) this.refill();
    return this.buf[this.i++];
  }
}

/* ---------- Lecteur d'octets pour les en-têtes ---------- */
class ByteReader {
  constructor(u8) { this.d = u8; this.p = 0; }
  u8() { if (this.p >= this.d.length) throw new Error('En-tête 7z invalide'); return this.d[this.p++]; }
  u32() { const d = this.d, p = this.p; this.p += 4; return (d[p] | d[p + 1] << 8 | d[p + 2] << 16 | d[p + 3] << 24) >>> 0; }
  u64() { const lo = this.u32(), hi = this.u32(); return hi * 4294967296 + lo; }
  num() {                      // entier à longueur variable du format 7z
    const first = this.u8(); let mask = 0x80, v = 0;
    for (let i = 0; i < 8; i++) {
      if ((first & mask) === 0) return v + (first & (mask - 1)) * 2 ** (8 * i);
      v += this.u8() * 2 ** (8 * i); mask >>= 1;
    }
    return v;
  }
  bytes(n) { const b = this.d.subarray(this.p, this.p + n); this.p += n; return b; }
  bits(n) { const v = []; let m = 0, b = 0; for (let i = 0; i < n; i++) { if (!m) { b = this.u8(); m = 0x80; } v.push(!!(b & m)); m >>= 1; } return v; }
  digests(n) { const all = this.u8(); const def = all ? new Array(n).fill(true) : this.bits(n); for (let i = 0; i < n; i++) if (def[i]) this.u32(); return def; }
}

const ID = { End: 0, Header: 1, ArchiveProps: 2, AddStreams: 3, MainStreams: 4, FilesInfo: 5, PackInfo: 6, UnpackInfo: 7,
  SubStreams: 8, Size: 9, CRC: 10, Folder: 11, CodersUnpackSize: 12, NumUnpackStream: 13, EmptyStream: 14,
  EmptyFile: 15, Name: 17, EncodedHeader: 23, Dummy: 25 };

/* ---------- Parsing des en-têtes ---------- */
function parseStreamsInfo(r) {
  const si = { packPos: 0, packSizes: [], folders: [], subSizes: null, subCounts: null };
  for (;;) {
    const id = r.num();
    if (id === ID.End) break;
    if (id === ID.PackInfo) {
      si.packPos = r.num(); const n = r.num();
      for (;;) {
        const t = r.num(); if (t === ID.End) break;
        if (t === ID.Size) for (let i = 0; i < n; i++) si.packSizes.push(r.num());
        else if (t === ID.CRC) r.digests(n);
        else throw new Error('PackInfo inconnu ' + t);
      }
    } else if (id === ID.UnpackInfo) {
      if (r.num() !== ID.Folder) throw new Error('UnpackInfo invalide');
      const nf = r.num(); if (r.u8() !== 0) throw new Error('Dossiers externes non gérés');
      for (let i = 0; i < nf; i++) si.folders.push(parseFolder(r));
      if (r.num() !== ID.CodersUnpackSize) throw new Error('Tailles manquantes');
      for (const f of si.folders) for (let j = 0; j < f.numOut; j++) f.unpackSizes.push(r.num());
      for (;;) {
        const t = r.num(); if (t === ID.End) break;
        if (t === ID.CRC) { const def = r.digests(nf); def.forEach((d, i) => si.folders[i].crc = d); }
        else throw new Error('UnpackInfo inconnu ' + t);
      }
    } else if (id === ID.SubStreams) {
      parseSubStreams(r, si);
    } else throw new Error('StreamsInfo inconnu ' + id);
  }
  // Index du premier flux compressé de chaque dossier
  let k = 0; for (const f of si.folders) { f.firstPack = k; k += f.packed.length; }
  if (!si.subCounts) { si.subCounts = si.folders.map(() => 1); si.subSizes = si.folders.map(folderSize); }
  return si;
}

function parseFolder(r) {
  const f = { coders: [], bind: [], packed: [], unpackSizes: [], numOut: 0, numIn: 0, crc: false };
  const nc = r.num();
  for (let i = 0; i < nc; i++) {
    const flag = r.u8();
    if (flag & 0x80) throw new Error('Méthodes alternatives non gérées');
    const idb = r.bytes(flag & 0x0f);
    const c = { id: Array.from(idb, b => b.toString(16).padStart(2, '0')).join(''), nIn: 1, nOut: 1, props: null };
    if (flag & 0x10) { c.nIn = r.num(); c.nOut = r.num(); }
    if (flag & 0x20) c.props = r.bytes(r.num()).slice();
    f.coders.push(c); f.numIn += c.nIn; f.numOut += c.nOut;
  }
  for (let i = 0; i < f.numOut - 1; i++) f.bind.push({ inI: r.num(), outI: r.num() });
  const np = f.numIn - f.bind.length;
  if (np === 1) { for (let i = 0; i < f.numIn; i++) if (!f.bind.some(b => b.inI === i)) { f.packed.push(i); break; } }
  else for (let i = 0; i < np; i++) f.packed.push(r.num());
  return f;
}

function folderSize(f) {
  for (let i = f.numOut - 1; i >= 0; i--) if (!f.bind.some(b => b.outI === i)) return f.unpackSizes[i];
  return 0;
}

function parseSubStreams(r, si) {
  const counts = si.folders.map(() => 1);
  let id = r.num();
  if (id === ID.NumUnpackStream) { for (let i = 0; i < counts.length; i++) counts[i] = r.num(); id = r.num(); }
  const sizes = [];
  si.folders.forEach((f, i) => {
    if (!counts[i]) return;
    let sum = 0;
    if (id === ID.Size) for (let j = 1; j < counts[i]; j++) { const s = r.num(); sizes.push(s); sum += s; }
    sizes.push(folderSize(f) - sum);
  });
  if (id === ID.Size) id = r.num();
  while (id !== ID.End) {
    if (id === ID.CRC) {
      let n = 0; si.folders.forEach((f, i) => { if (!(counts[i] === 1 && f.crc)) n += counts[i]; });
      r.digests(n);
    } else throw new Error('SubStreams inconnu ' + id);
    id = r.num();
  }
  si.subCounts = counts; si.subSizes = sizes;
}

function parseFiles(r) {
  const n = r.num();
  const files = Array.from({ length: n }, () => ({ name: '', empty: false, dir: false }));
  let emptyStream = null;
  for (;;) {
    const t = r.num(); if (t === ID.End) break;
    const size = r.num(), start = r.p;
    if (t === ID.EmptyStream) {
      emptyStream = r.bits(n); emptyStream.forEach((e, i) => { files[i].empty = e; files[i].dir = e; });
    } else if (t === ID.EmptyFile) {
      const ne = emptyStream ? emptyStream.filter(Boolean).length : 0;
      const ef = r.bits(ne); let k = 0;
      files.forEach(f => { if (f.empty) f.dir = !ef[k++]; });
    } else if (t === ID.Name) {
      if (r.u8() !== 0) throw new Error('Noms externes non gérés');
      for (const f of files) {
        let s = '';
        for (;;) { const c = r.d[r.p] | r.d[r.p + 1] << 8; r.p += 2; if (!c) break; s += String.fromCharCode(c); }
        f.name = s;
      }
    }
    r.p = start + size;
  }
  return files;
}

/* Lit l'archive entière (en-têtes seulement) et renvoie la liste des fichiers. */
function openArchive(src) {
  const sig = src.read(0, 32);
  const magic = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c];
  if (!magic.every((b, i) => sig[i] === b)) throw new Error("Ce fichier n'est pas une archive .7z");
  const sr = new ByteReader(sig); sr.p = 12;
  const nextOff = sr.u64(), nextSize = sr.u64();
  if (!nextSize) throw new Error('Archive vide');
  let hdr = src.read(32 + nextOff, nextSize);
  for (let guard = 0; guard < 4; guard++) {
    const r = new ByteReader(hdr);
    const id = r.num();
    if (id === ID.EncodedHeader) {
      const si = parseStreamsInfo(r);
      hdr = decodeFolderToMemory(src, si, 0);
      continue;
    }
    if (id !== ID.Header) throw new Error('En-tête 7z inconnu');
    let si = null, files = [];
    for (;;) {
      const t = r.num(); if (t === ID.End) break;
      if (t === ID.ArchiveProps) { for (;;) { const p = r.num(); if (!p) break; r.bytes(r.num()); } }
      else if (t === ID.AddStreams) parseStreamsInfo(r);
      else if (t === ID.MainStreams) si = parseStreamsInfo(r);
      else if (t === ID.FilesInfo) files = parseFiles(r);
      else throw new Error('Header inconnu ' + t);
    }
    // Associer chaque fichier non vide à son dossier et à sa position dans le dossier
    let fi = 0, sub = 0, offset = 0, inFolder = 0;
    const entries = [];
    files.forEach((f, idx) => {
      if (f.empty) { entries.push({ index: idx, name: f.name, size: 0, dir: f.dir, folder: -1 }); return; }
      while (si && fi < si.folders.length && inFolder >= si.subCounts[fi]) { fi++; inFolder = 0; offset = 0; }
      const size = si.subSizes[sub++];
      entries.push({ index: idx, name: f.name, size, dir: false, folder: fi, offset });
      offset += size; inFolder++;
    });
    return { si, entries };
  }
  throw new Error('En-têtes imbriqués trop profonds');
}

/* ---------- Décompression d'un dossier ---------- */
const METHOD = { '00': 'Copy', '030101': 'LZMA', '21': 'LZMA2', '06f10701': 'AES', '03030103': 'BCJ', '0303011b': 'BCJ2',
  '030401': 'PPMd', '040108': 'Deflate', '040202': 'BZip2', '04f71101': 'Zstd' };

function packStart(si, f) {
  let pos = 32 + si.packPos;
  for (let i = 0; i < f.firstPack; i++) pos += si.packSizes[i];
  return pos;
}

/* Décode le dossier `fi` et envoie la sortie à sink.write(u8, a, b). sink.write renvoie false pour arrêter. */
function decodeFolder(src, si, fi, sink) {
  const f = si.folders[fi];
  const names = () => f.coders.map(c => METHOD[c.id] || c.id).join(' + ');
  let coder = f.coders[0], outSize = folderSize(f), filter = null;
  // Cas « filtre + compresseur » : BCJ x86 branché sur LZMA/LZMA2 (ce que font py7zr et 7-Zip pour les .exe)
  // (chaque codeur a 1 entrée et 1 sortie : codeur k = entrée k = sortie k)
  if (f.coders.length === 2 && f.bind.length === 1 && f.coders.every(c => c.nIn === 1 && c.nOut === 1)) {
    const ci = f.packed[0], fiI = 1 - ci;              // compresseur = celui qui lit le flux compressé
    if (METHOD[f.coders[fiI].id] !== 'BCJ' || f.bind[0].inI !== fiI || f.bind[0].outI !== ci)
      throw new Error('Méthode de compression non gérée : ' + names() + '. Recompresse en LZMA2 (réglage par défaut de 7-Zip).');
    coder = f.coders[ci]; outSize = f.unpackSizes[ci];
    filter = new BcjX86(sink); sink = filter;
  } else if (f.coders.length !== 1) {
    throw new Error('Méthode de compression non gérée : ' + names() + '. Recompresse en LZMA2 (réglage par défaut de 7-Zip).');
  }
  const m = METHOD[coder.id];
  const input = new InStream(src, packStart(si, f), si.packSizes[f.firstPack]);
  if (m === 'Copy') {
    let left = outSize;
    while (left > 0) {
      if (input.i >= input.buf.length) input.refill();
      const n = Math.min(left, input.buf.length - input.i);
      if (sink.write(input.buf, input.i, input.i + n) === false) return;
      input.i += n; left -= n;
    }
  } else if (m === 'LZMA') {
    const p = coder.props, dict = (p[1] | p[2] << 8 | p[3] << 16 | p[4] << 24) >>> 0;
    const dec = new LzmaDecoder(Math.max(Math.min(dict, outSize + 4096), 4096), sink);
    dec.setProps(p[0]); dec.reset(); dec.rcInit(input);
    dec.decode(input, outSize, true);
    dec.win.flush();
  } else if (m === 'LZMA2') {
    const b = coder.props[0];
    const dict = b >= 40 ? 0xffffffff : (2 | (b & 1)) * 2 ** ((b >> 1) + 11);
    decodeLzma2(input, Math.min(dict, outSize + 4096, 0x60000000), sink);
  } else if (m === 'AES' || f.coders.some(c => METHOD[c.id] === 'AES')) {
    throw new Error('Archive protégée par mot de passe : non gérée.');
  } else {
    throw new Error('Méthode de compression non gérée : ' + names() + '. Recompresse en LZMA2 (réglage par défaut de 7-Zip).');
  }
  if (filter) filter.end();
}

/* Filtre BCJ x86 en flux (d'après xz/liblzma simple/x86.c, domaine public). */
class BcjX86 {
  constructor(sink) { this.sink = sink; this.carry = new Uint8Array(0); this.now = 0; this.prevMask = 0; this.prevPos = -5; this.stop = false; }
  write(u8, a, b) {
    if (this.stop) return false;
    const data = new Uint8Array(this.carry.length + (b - a));
    data.set(this.carry); data.set(u8.subarray(a, b), this.carry.length);
    const n = this.code(data);
    this.carry = data.slice(n);
    if (n && this.sink.write(data, 0, n) === false) { this.stop = true; return false; }
    return true;
  }
  end() { if (!this.stop && this.carry.length) this.sink.write(this.carry, 0, this.carry.length); }
  code(buf) {
    const ALLOWED = [1, 1, 1, 0, 1, 0, 0, 0], BITNUM = [0, 1, 2, 2, 3, 3, 3, 3];
    const ms = v => v === 0 || v === 0xff;
    const size = buf.length; if (size < 5) return 0;
    let prevMask = this.prevMask, prevPos = this.prevPos; const now = this.now;
    if (now - prevPos > 5) prevPos = now - 5;
    const limit = size - 5; let i = 0;
    while (i <= limit) {
      let b = buf[i];
      if (b !== 0xe8 && b !== 0xe9) { i++; continue; }
      const off = now + i - prevPos; prevPos = now + i;
      if (off > 5) prevMask = 0; else for (let k = 0; k < off; k++) { prevMask &= 0x77; prevMask <<= 1; }
      b = buf[i + 4];
      if (ms(b) && ALLOWED[(prevMask >> 1) & 7] && (prevMask >> 1) < 0x10) {
        let src = ((b << 24) | (buf[i + 3] << 16) | (buf[i + 2] << 8) | buf[i + 1]) >>> 0, dest;
        for (;;) {
          dest = (src - (now + i + 5)) >>> 0;
          if (prevMask === 0) break;
          const j = BITNUM[prevMask >> 1];
          b = (dest >>> (24 - j * 8)) & 0xff;
          if (!ms(b)) break;
          src = (dest ^ (2 ** (32 - j * 8) - 1)) >>> 0;
        }
        buf[i + 4] = ((dest >>> 24) & 1) ? 0xff : 0x00;
        buf[i + 3] = (dest >>> 16) & 0xff; buf[i + 2] = (dest >>> 8) & 0xff; buf[i + 1] = dest & 0xff;
        i += 5; prevMask = 0;
      } else {
        i++; prevMask |= 1; if (ms(b)) prevMask |= 0x10;
      }
    }
    this.prevMask = prevMask; this.prevPos = prevPos; this.now = now + i;
    return i;
  }
}

function decodeFolderToMemory(src, si, fi) {
  const out = new Uint8Array(folderSize(si.folders[fi])); let o = 0;
  decodeFolder(src, si, fi, { write(u8, a, b) { out.set(u8.subarray(a, b), o); o += b - a; } });
  return out;
}

/* ---------- Fenêtre de sortie (dictionnaire circulaire) ---------- */
class OutWindow {
  constructor(size, sink) {
    this.size = size; this.buf = new Uint8Array(size); this.pos = 0; this.full = false;
    this.flushed = 0; this.total = 0; this.sink = sink; this.stop = false;
  }
  flush() {
    if (this.pos > this.flushed && !this.stop) {
      if (this.sink.write(this.buf, this.flushed, this.pos) === false) this.stop = true;
    }
    this.flushed = this.pos;
  }
  wrap() { this.flush(); this.pos = 0; this.flushed = 0; this.full = true; }
  resetDict() { this.flush(); this.pos = 0; this.flushed = 0; this.full = false; }
}

/* ---------- Décodeur LZMA (d'après la spécification d'Igor Pavlov, domaine public) ---------- */
const STATES = 12, POS_BITS_MAX = 4, END_POS_MODEL = 14, FULL_DIST = 128, ALIGN_BITS = 4;

class LzmaDecoder {
  constructor(dictSize, sink) {
    this.win = new OutWindow(dictSize, sink);
    this.dictSize = dictSize;
    this.isMatch = new Uint16Array(STATES << POS_BITS_MAX);
    this.isRep = new Uint16Array(STATES); this.isRepG0 = new Uint16Array(STATES);
    this.isRepG1 = new Uint16Array(STATES); this.isRepG2 = new Uint16Array(STATES);
    this.isRep0Long = new Uint16Array(STATES << POS_BITS_MAX);
    this.posSlot = new Uint16Array(4 << 6);
    this.posDec = new Uint16Array(1 + FULL_DIST - END_POS_MODEL);
    this.align = new Uint16Array(1 << ALIGN_BITS);
    this.lenDec = new Uint16Array(514); this.repLenDec = new Uint16Array(514);
    this.lit = null; this.lc = 0; this.lp = 0; this.pb = 0;
    this.range = 0; this.code = 0;
  }
  setProps(d) {
    if (d >= 225) throw new Error('Propriétés LZMA invalides');
    this.lc = d % 9; d = (d / 9) | 0; this.lp = d % 5; this.pb = (d / 5) | 0;
    const n = 0x300 << (this.lc + this.lp);
    if (!this.lit || this.lit.length !== n) this.lit = new Uint16Array(n);
  }
  reset() {
    for (const a of [this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long,
      this.posSlot, this.posDec, this.align, this.lenDec, this.repLenDec, this.lit]) a.fill(1024);
    this.state = 0; this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0;
  }
  rcInit(inp) {
    this.code = 0; this.range = 0xffffffff;
    if (inp.byte() !== 0) throw new Error('Flux LZMA corrompu');
    for (let i = 0; i < 4; i++) this.code = ((this.code << 8) | inp.byte()) >>> 0;
  }
  /* Décode jusqu'à `limit` octets de sortie (ou le marqueur de fin si allowEnd). */
  decode(inp, limit, allowEnd) {
    const win = this.win, buf = win.buf, wsize = win.size;
    const lc = this.lc, lpMask = (1 << this.lp) - 1, pbMask = (1 << this.pb) - 1;
    const isMatch = this.isMatch, isRep = this.isRep, isRepG0 = this.isRepG0, isRepG1 = this.isRepG1,
      isRepG2 = this.isRepG2, isRep0Long = this.isRep0Long, lit = this.lit;
    let range = this.range, code = this.code;
    let state = this.state, rep0 = this.rep0, rep1 = this.rep1, rep2 = this.rep2, rep3 = this.rep3;
    let pos = win.pos, total = win.total;
    const end = total + limit;
    const CHUNK = 1 << 22;

    // --- primitives du décodeur d'intervalle (inlinées via fermetures locales) ---
    const bit = (p, i) => {
      const v = p[i], bound = (range >>> 11) * v;
      let b;
      if (code < bound) { range = bound; p[i] = v + ((2048 - v) >> 5); b = 0; }
      else { range -= bound; code -= bound; p[i] = v - (v >> 5); b = 1; }
      if (range < 16777216) { range = (range * 256) >>> 0; code = ((code * 256) + inp.byte()) >>> 0; }
      return b;
    };
    const tree = (p, off, n) => { let m = 1; for (let i = 0; i < n; i++) m = (m << 1) + bit(p, off + m); return m - (1 << n); };
    const rtree = (p, off, n) => { let m = 1, s = 0; for (let i = 0; i < n; i++) { const b = bit(p, off + m); m = (m << 1) + b; s |= b << i; } return s; };
    const direct = n => {
      let res = 0;
      for (let i = 0; i < n; i++) {
        range = range >>> 1;
        let b = 0; if (code >= range) { code -= range; b = 1; }
        res = res * 2 + b;
        if (range < 16777216) { range = (range * 256) >>> 0; code = ((code * 256) + inp.byte()) >>> 0; }
      }
      return res;
    };
    const len = (p, ps) => {
      if (!bit(p, 0)) return tree(p, 2 + (ps << 3), 3);
      if (!bit(p, 1)) return 8 + tree(p, 130 + (ps << 3), 3);
      return 16 + tree(p, 258, 8);
    };
    const getByte = d => buf[d <= pos ? pos - d : wsize - d + pos];
    const put = b => {
      buf[pos++] = b; total++;
      if (pos === wsize) { win.pos = pos; win.wrap(); pos = 0; }
    };

    while (total < end) {
      const ps = total & pbMask;
      if (!bit(isMatch, (state << 4) + ps)) {
        const prev = (pos > 0 || win.full) ? getByte(1) : 0;
        const base = 0x300 * (((total & lpMask) << lc) + (prev >>> (8 - lc)));
        let s = 1;
        if (state >= 7) {
          let mb = getByte(rep0 + 1);
          do {
            const mbit = (mb >> 7) & 1; mb <<= 1;
            const b = bit(lit, base + ((1 + mbit) << 8) + s);
            s = (s << 1) | b;
            if (mbit !== b) break;
          } while (s < 0x100);
        }
        while (s < 0x100) s = (s << 1) | bit(lit, base + s);
        put(s - 0x100);
        state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
      } else {
        let l;
        if (bit(isRep, state)) {
          if (!pos && !win.full) throw new Error('Flux LZMA corrompu');
          if (!bit(isRepG0, state)) {
            if (!bit(isRep0Long, (state << 4) + ps)) {
              state = state < 7 ? 9 : 11; put(getByte(rep0 + 1));
              if (pos - win.flushed >= CHUNK) { win.pos = pos; win.total = total; win.flush(); if (win.stop) break; }
              continue;
            }
          } else {
            let d;
            if (!bit(isRepG1, state)) d = rep1;
            else { if (!bit(isRepG2, state)) d = rep2; else { d = rep3; rep3 = rep2; } rep2 = rep1; }
            rep1 = rep0; rep0 = d;
          }
          l = len(this.repLenDec, ps);
          state = state < 7 ? 8 : 11;
        } else {
          rep3 = rep2; rep2 = rep1; rep1 = rep0;
          l = len(this.lenDec, ps);
          state = state < 7 ? 7 : 10;
          // distance
          const slot = tree(this.posSlot, (l < 3 ? l : 3) << 6, 6);
          if (slot < 4) rep0 = slot;
          else {
            const nd = (slot >> 1) - 1;
            let d = (2 | (slot & 1)) * 2 ** nd;
            if (slot < END_POS_MODEL) d += rtree(this.posDec, d - slot, nd);
            else d += direct(nd - ALIGN_BITS) * 16 + rtree(this.align, 0, ALIGN_BITS);
            rep0 = d;
          }
          if (rep0 === 0xffffffff) {
            if (!allowEnd) throw new Error('Marqueur de fin LZMA inattendu');
            break; // marqueur de fin
          }
          if (rep0 >= this.dictSize || (!win.full && rep0 >= pos)) throw new Error('Flux LZMA corrompu (distance)');
        }
        l += 2;
        if (l > end - total) l = end - total;
        // copie de la correspondance
        let src = rep0 < pos ? pos - rep0 - 1 : wsize - rep0 - 1 + pos;
        while (l-- > 0) {
          buf[pos++] = buf[src++]; total++;
          if (src === wsize) src = 0;
          if (pos === wsize) { win.pos = pos; win.wrap(); pos = 0; }
        }
      }
      if (pos - win.flushed >= CHUNK) { win.pos = pos; win.total = total; win.flush(); if (win.stop) break; }
    }
    this.range = range; this.code = code; this.state = state;
    this.rep0 = rep0; this.rep1 = rep1; this.rep2 = rep2; this.rep3 = rep3;
    win.pos = pos; win.total = total;
  }
}

/* ---------- LZMA2 : suite de blocs LZMA ou non compressés ---------- */
function decodeLzma2(inp, dictSize, sink) {
  const dec = new LzmaDecoder(Math.max(dictSize, 4096), sink);
  const win = dec.win;
  let needProps = true;
  for (;;) {
    const c = inp.byte();
    if (c === 0) break;
    if (c === 1 || c === 2) {               // bloc non compressé
      if (c === 1) win.resetDict();
      let n = ((inp.byte() << 8) | inp.byte()) + 1;
      while (n-- > 0) {
        win.buf[win.pos++] = inp.byte(); win.total++;
        if (win.pos === win.size) win.wrap();
      }
    } else if (c >= 0x80) {                 // bloc LZMA
      const unpacked = ((c & 0x1f) << 16) + ((inp.byte() << 8) | inp.byte()) + 1;
      inp.byte(); inp.byte();                // taille compressée (inutile ici)
      const mode = (c >> 5) & 3;
      if (mode === 3) win.resetDict();
      if (mode >= 2) { dec.setProps(inp.byte()); needProps = false; }
      else if (needProps) throw new Error('Flux LZMA2 corrompu');
      if (mode >= 1) dec.reset();
      dec.rcInit(inp);
      dec.decode(inp, unpacked, false);
    } else throw new Error('Flux LZMA2 corrompu (contrôle ' + c + ')');
    if (win.pos - win.flushed >= 1 << 22) win.flush();
    if (win.stop) return;
  }
  win.flush();
}

/* ---------- Extraction d'un fichier vers un Blob ---------- */
function extractToBlob(src, arc, entry, onProgress) {
  const parts = [], pending = []; let pendingBytes = 0, skip = entry.offset, left = entry.size, done = 0, lastT = 0;
  const flushPending = () => { if (pending.length) { parts.push(new Blob(pending)); pending.length = 0; pendingBytes = 0; } };
  const sink = {
    write(u8, a, b) {
      if (skip) { const s = Math.min(skip, b - a); a += s; skip -= s; if (a >= b) return true; }
      const n = Math.min(left, b - a);
      if (n > 0) { pending.push(u8.slice(a, a + n)); pendingBytes += n; left -= n; done += n; }
      if (pendingBytes >= 64 << 20) flushPending();      // regroupe en Blobs de 64 Mo
      const t = Date.now(); if (t - lastT > 150) { lastT = t; onProgress(done, entry.size); }
      return left > 0;
    }
  };
  if (entry.size > 0) decodeFolder(src, arc.si, entry.folder, sink);
  if (left > 0) throw new Error('Extraction incomplète');
  flushPending();
  onProgress(entry.size, entry.size);
  return new Blob(parts, { type: 'application/octet-stream' });
}

/* ---------- Glue Worker / Node ---------- */
if (typeof self !== 'undefined' && typeof importScripts === 'function') {
  self.onmessage = e => {
    const { cmd, file, index } = e.data;
    try {
      const src = fileSource(file);
      const arc = openArchive(src);
      if (cmd === 'list') {
        postMessage({ type: 'list', entries: arc.entries.map(({ index, name, size, dir }) => ({ index, name, size, dir })) });
      } else if (cmd === 'extract') {
        const entry = arc.entries.find(x => x.index === index);
        if (!entry) throw new Error('Fichier introuvable dans l’archive');
        const blob = extractToBlob(src, arc, entry, (done, total) => postMessage({ type: 'progress', done, total }));
        postMessage({ type: 'done', blob, name: entry.name.split(/[\\/]/).pop(), size: entry.size });
      }
    } catch (err) {
      postMessage({ type: 'error', message: err.message || String(err) });
    }
  };
} else if (typeof module !== 'undefined') {
  module.exports = { openArchive, extractToBlob, decodeFolder, decodeFolderToMemory };
}
