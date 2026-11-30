import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLIENT_PACKAGES, CLIENT_RUNTIME_ONLY, STATIC_NOTICES, collectNotices, renderNotices } from '../third-party-notices.mjs';

describe('licences tierces', () => {
  it('couvre chaque dépendance de production', () => {
    const deps = Object.keys(JSON.parse(readFileSync('package.json', 'utf8')).dependencies);
    const listed = new Set([...CLIENT_PACKAGES, ...CLIENT_RUNTIME_ONLY.map(([name]) => name)]);
    expect(deps.filter((d) => !listed.has(d))).toEqual([]);
  });

  it('inclut le texte et le copyright des licences, dépendances transitives et runtimes clients compris', () => {
    const text = renderNotices(collectNotices());
    for (const name of [
      '@cantoo/pdf-lib@', 'tslib@', 'culori@', 'preact@', 'fflate@', 'pdfjs-dist@', 'astro@',
      '@astrojs/preact-renderer@', '@astrojs/runtime@', '@preact/signals@', '@preact/signals-core@', 'vite@',
    ]) {
      expect(text).toContain(`\n${name}`);
    }
    expect(text).toMatch(/Copyright \(c\) \d{4} Andrew Dillon/i);
    expect(text).toContain('Permission is hereby granted');
  });

  it('inclut les licences des composants intégrés et seulement la partie client de celle de Vite', () => {
    const text = renderNotices(collectNotices());
    expect(text).toContain('Copyright (c) 2017 Photopea');
    for (const file of ['standard_fonts/LICENSE_FOXIT', 'wasm/LICENSE_OPENJPEG', 'cmaps/LICENSE', 'iccs/LICENSE']) {
      expect(text).toContain(`--- ${file}`);
    }
    expect(text).toContain('VoidZero Inc. and Vite contributors');
    expect(text).not.toContain('# Licenses of bundled dependencies');
  });

  it('inclut le code tiers compilé sans paquet propre, pour la version de paquet vérifiée', () => {
    const text = renderNotices(collectNotices());
    expect(text).toContain('Emscripten authors');
    expect(text).toContain('struktur AG, Dirk Farin');
    expect(text).toContain('Sebastian McKenzie');
    // Une mise à jour de libheif-js peut changer Emscripten ou libde265 : revoir scripts/notices/ et licences.astro.
    for (const n of STATIC_NOTICES.filter((n) => n.version)) {
      expect(JSON.parse(readFileSync(`node_modules/${n.pkg}/package.json`, 'utf8')).version, n.key).toBe(n.version);
    }
  });
});
