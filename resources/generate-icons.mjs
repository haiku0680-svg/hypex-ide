#!/usr/bin/env node
// Regenerate Hypex branding icons from resources/hypex-logo.svg.
// Produces:
//   resources/win32/code.ico        (multi-size ICO)
//   resources/win32/code_150x150.png, code_70x70.png (VisualElements tiles)
//   resources/linux/code.png        (512x512)
//   resources/server/code-192.png  if present
//   resources/server/code-512.png  if present
//
// Run: node resources/generate-icons.mjs

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { Resvg } from '@resvg/resvg-js';
import pngToIco from 'png-to-ico';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const svg = readFileSync(join(root, 'resources', 'hypex-logo.svg'));

function render(size) {
	const r = new Resvg(svg, { fitTo: { mode: 'width', value: size } });
	return r.render().asPng();
}

const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = icoSizes.map(s => render(s));

console.log('Writing ICO (multi-size)…');
const ico = await pngToIco(pngs);
writeFileSync(join(root, 'resources', 'win32', 'code.ico'), ico);

console.log('Writing Windows tile PNGs…');
writeFileSync(join(root, 'resources', 'win32', 'code_150x150.png'), render(150));
writeFileSync(join(root, 'resources', 'win32', 'code_70x70.png'), render(70));

console.log('Writing Linux PNG (512×512)…');
writeFileSync(join(root, 'resources', 'linux', 'code.png'), render(512));

// Server / PWA icons (optional, only if the path already exists)
const serverDir = join(root, 'resources', 'server');
if (existsSync(serverDir)) {
	for (const s of [192, 512]) {
		const p = join(serverDir, `code-${s}.png`);
		if (existsSync(p)) {
			writeFileSync(p, render(s));
			console.log(`Writing ${p}`);
		}
	}
}

console.log('Done.');
