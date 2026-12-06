#!/usr/bin/env node
/**
 * Build Product Poster — STEP 22 S22.07
 * Three-view product stage static poster: SVG → WebP + AVIF (sharp).
 *
 * Usage:  node scripts/build-product-poster.js
 * Output: public/images/product/poster.webp (1200×760)
 *         public/images/product/poster.avif (1200×760)
 */
import { readFile, writeFile } from 'fs/promises';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT = join(ROOT, 'public', 'images', 'product');
const SVG = join(OUT, 'poster.svg');
const LOGO = join(ROOT, 'public', 'images', 'logo-vintage.png');

async function build() {
  const svgRaw = (await readFile(SVG, 'utf-8'))
    .replace(/<g id="svg-logo-fallback">[\s\S]*?<\/g>/, '');
  const logoBuf = await sharp(LOGO)
    .resize(168, 192, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();
  const img = sharp(Buffer.from(svgRaw), { density: 144 })
    .resize(1200, 760)
    .composite([{ input: logoBuf, left: 166, top: 284 }]);
  await Promise.all([
    img.clone().webp({ quality: 82 }).toFile(join(OUT, 'poster.webp')),
    img.clone().avif({ quality: 60 }).toFile(join(OUT, 'poster.avif')),
  ]);
  console.log('✅ poster.webp + poster.avif yaratildi (1200×760)');
}

build().catch((e) => {
  console.error('❌ Poster build xatosi:', e.message);
  process.exit(1);
});
