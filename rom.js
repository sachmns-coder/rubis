/*
 * Rubis 3DS — lecture des fichiers de jeu
 * ---------------------------------------
 * Une ROM .3ds/.cci (format NCSD) contient jusqu'à 8 partitions NCCH.
 * La partition 0 est le jeu : en-tête NCCH -> ExHeader -> ExeFS (.code, icon, banner) -> RomFS.
 *
 * Tout est lu à la demande avec Blob.slice() : un jeu de 2 Go n'est jamais chargé
 * d'un bloc en mémoire. C'est ce même lecteur que le vrai cœur d'émulation utilisera.
 */
'use strict';

const MEDIA = 0x200; // une « media unit » = 512 octets

class BlobRom {
  constructor(blob, name) { this.blob = blob; this.name = name; this.size = blob.size; }
  async read(offset, length) {
    const end = Math.min(this.size, offset + length);
    if (offset >= end) return new Uint8Array(0);
    return new Uint8Array(await this.blob.slice(offset, end).arrayBuffer());
  }
}

const RomBytes = {
  u16: (b, o) => b[o] | b[o + 1] << 8,
  u32: (b, o) => (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0,
  hex64: (b, o) => { let s = ''; for (let i = 7; i >= 0; i--) s += b[o + i].toString(16).padStart(2, '0'); return s.toUpperCase(); },
  ascii: (b, o, n) => { let s = ''; for (let i = 0; i < n && b[o + i]; i++) s += String.fromCharCode(b[o + i]); return s.trim(); },
  utf16: (b, o, n) => { let s = ''; for (let i = 0; i < n; i += 2) { const c = b[o + i] | b[o + i + 1] << 8; if (!c) break; s += String.fromCharCode(c); } return s.trim(); }
};

const SMDH_LANGS = ['ja', 'en', 'fr', 'de', 'it', 'es', 'zh-Hans', 'ko', 'nl', 'pt', 'ru', 'zh-Hant'];
const REGIONS = [['Japon', 0x01], ['Amérique du Nord', 0x02], ['Europe', 0x04], ['Australie', 0x08], ['Chine', 0x10], ['Corée', 0x20], ['Taïwan', 0x40]];

/* Analyse un fichier et renvoie toutes les infos utiles (ou lève une erreur explicite). */
async function inspectRom(rom) {
  const { u32, u16, hex64, ascii } = RomBytes;
  const info = { file: rom.name, size: rom.size, format: '?', partitions: [], encrypted: null, warnings: [] };
  const head = await rom.read(0, 0x200);
  const magic = ascii(head, 0x100, 4);
  let ncchBase = 0;

  if (magic === 'NCSD') {
    info.format = 'NCSD (.3ds / .cci)';
    info.mediaId = hex64(head, 0x108);
    info.imageSize = u32(head, 0x104) * MEDIA;
    const names = ['Jeu', 'Manuel', 'Mode téléchargement', '', '', '', 'Mise à jour (N3DS)', 'Mise à jour'];
    for (let i = 0; i < 8; i++) {
      const off = u32(head, 0x120 + i * 8) * MEDIA, size = u32(head, 0x124 + i * 8) * MEDIA;
      if (size) info.partitions.push({ index: i, name: names[i] || 'Partition ' + i, offset: off, size });
    }
    if (!info.partitions.length) throw new Error('ROM vide ou abîmée : aucune partition trouvée.');
    ncchBase = info.partitions[0].offset;
    if (info.imageSize > rom.size + MEDIA) info.warnings.push('Le fichier semble tronqué (plus petit que prévu).');
  } else if (magic === 'NCCH') {
    info.format = 'NCCH (.cxi)';
  } else {
    const h4 = ascii(head, 0, 4);
    if (h4 === '3DSX') throw new Error('Fichier .3dsx (homebrew) : pas encore géré dans cette version.');
    if (u32(head, 0) === 0x2020) throw new Error('Fichier .cia (titre à installer) : pas encore géré dans cette version.');
    if (ascii(head, 0, 4) === 'Z3DS') throw new Error('ROM compressée au format Z3DS : pas encore gérée. Décompresse-la d’abord.');
    throw new Error("Ce fichier n'est pas une ROM 3DS reconnue (signature NCSD/NCCH absente).");
  }

  const n = await rom.read(ncchBase, 0x200);
  if (ascii(n, 0x100, 4) !== 'NCCH') throw new Error('Partition du jeu illisible (NCCH absent).');
  const flags = n.subarray(0x188, 0x190);
  const ncch = {
    base: ncchBase,
    size: u32(n, 0x104) * MEDIA,
    partitionId: hex64(n, 0x108),
    maker: ascii(n, 0x110, 2),
    version: u16(n, 0x112),
    programId: hex64(n, 0x118),
    productCode: ascii(n, 0x150, 16),
    exhSize: u32(n, 0x180),
    cryptoMethod: flags[3],
    platform: flags[4],          // 1 = 3DS, 2 = New 3DS
    contentType: flags[5],
    noCrypto: !!(flags[7] & 0x04),
    fixedKey: !!(flags[7] & 0x01),
    exefs: { offset: u32(n, 0x1a0) * MEDIA, size: u32(n, 0x1a4) * MEDIA },
    romfs: { offset: u32(n, 0x1b0) * MEDIA, size: u32(n, 0x1b4) * MEDIA }
  };
  info.ncch = ncch;
  info.titleId = ncch.programId;
  info.productCode = ncch.productCode;
  info.newOnly = ncch.platform === 2;
  info.encrypted = !ncch.noCrypto;

  if (info.encrypted) {
    info.warnings.push('ROM chiffrée : le titre et l’icône sont illisibles, et un émulateur ne pourra pas la lancer. Il faut une ROM déchiffrée, issue de ta propre console.');
    return info;
  }

  // ExHeader : nom interne, adresse du code, code compressé ou non
  if (ncch.exhSize >= 0x400) {
    const ex = await rom.read(ncchBase + 0x200, 0x400);
    info.exheader = {
      name: ascii(ex, 0x0, 8),
      codeCompressed: !!(ex[0xd] & 1),
      textAddr: '0x' + u32(ex, 0x10).toString(16).toUpperCase().padStart(8, '0'),
      textSize: u32(ex, 0x18),
      stackSize: u32(ex, 0x1c),
      bssSize: u32(ex, 0x3c)
    };
  }

  // ExeFS : table de 10 fichiers, puis données à +0x200
  if (ncch.exefs.size) {
    const ebase = ncchBase + ncch.exefs.offset;
    const eh = await rom.read(ebase, 0x200);
    info.exefs = [];
    for (let i = 0; i < 10; i++) {
      const name = ascii(eh, i * 16, 8), off = u32(eh, i * 16 + 8), size = u32(eh, i * 16 + 12);
      if (name) info.exefs.push({ name, offset: ebase + 0x200 + off, size });
    }
    const icon = info.exefs.find(f => f.name === 'icon');
    if (icon && icon.size >= 0x36c0) {
      try { info.smdh = parseSmdh(await rom.read(icon.offset, 0x36c0)); }
      catch (e) { info.warnings.push('Icône illisible : ' + e.message); }
    }
  }
  return info;
}

/* SMDH : titres en 12 langues, éditeur, régions, icônes 24×24 et 48×48 */
function parseSmdh(b) {
  const { ascii, u32, utf16 } = RomBytes;
  if (ascii(b, 0, 4) !== 'SMDH') throw new Error('signature SMDH absente');
  const titles = {};
  SMDH_LANGS.forEach((lang, i) => {
    const o = 8 + i * 0x200;
    titles[lang] = { short: utf16(b, o, 0x80), long: utf16(b, o + 0x80, 0x100), publisher: utf16(b, o + 0x180, 0x80) };
  });
  const lock = u32(b, 0x2018);
  const regions = lock === 0x7fffffff || lock === 0xffffffff ? ['Toutes régions'] : REGIONS.filter(([, m]) => lock & m).map(([n]) => n);
  return { titles, regions, iconLarge: decodeTiled565(b.subarray(0x24c0, 0x24c0 + 0x1200), 48), iconSmall: decodeTiled565(b.subarray(0x2040, 0x2040 + 0x480), 24) };
}

/* Les textures 3DS sont rangées en tuiles 8×8, pixels en ordre de Morton (Z). */
function decodeTiled565(src, size) {
  const out = new Uint8ClampedArray(size * size * 4);
  let i = 0;
  for (let ty = 0; ty < size; ty += 8) for (let tx = 0; tx < size; tx += 8) for (let k = 0; k < 64; k++) {
    const x = tx + ((k & 1) | ((k >> 1) & 2) | ((k >> 2) & 4));
    const y = ty + (((k >> 1) & 1) | ((k >> 2) & 2) | ((k >> 3) & 4));
    const v = src[i] | src[i + 1] << 8; i += 2;
    const o = (y * size + x) * 4;
    out[o] = ((v >> 11) & 31) * 255 / 31; out[o + 1] = ((v >> 5) & 63) * 255 / 63; out[o + 2] = (v & 31) * 255 / 31; out[o + 3] = 255;
  }
  return { size, rgba: out };
}

/* Titre dans la langue voulue, sinon anglais, sinon la première langue remplie. */
function pickTitle(smdh, lang = 'fr') {
  if (!smdh) return null;
  const t = smdh.titles;
  for (const l of [lang, 'en', ...SMDH_LANGS]) if (t[l] && t[l].short) return t[l];
  return null;
}

if (typeof module !== 'undefined') module.exports = { BlobRom, inspectRom, parseSmdh, pickTitle };
