import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const distDir = path.join(root, 'dist');

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });
await cp(publicDir, distDir, { recursive: true });

const config = {
  supabaseUrl: process.env.SUPABASE_URL || 'https://chrtqjkiisonqyfovcih.supabase.co',
  supabaseKey: process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_zvszN9bdzb_WlrkhrKlzug_bR9xamoX',
  hubUrl: process.env.HUB_URL || 'https://mazenhero.github.io/gdg-aastmt-hub/',
  environment: process.env.APP_ENV || 'Production',
};

await writeFile(
  path.join(distDir, 'config.js'),
  `window.STAMP_TRACKER_CONFIG = ${JSON.stringify(config, null, 2)};\n`,
  'utf8',
);
await writeFile(path.join(distDir, '.nojekyll'), '\n', 'utf8');

// Guard against accidentally bundling secrets, local data, or CSVs into dist/.
const forbidden = [];
async function scan(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await scan(full);
    } else if (/^\.env|\.csv$/i.test(entry.name) || /service_role/i.test(entry.name)) {
      forbidden.push(path.relative(distDir, full));
    }
  }
}
await scan(distDir);
if (forbidden.length) {
  throw new Error(`Forbidden files found in dist/: ${forbidden.join(', ')}`);
}

console.log(`Built dist/ (${config.supabaseUrl ? 'configured' : 'unconfigured'})`);
