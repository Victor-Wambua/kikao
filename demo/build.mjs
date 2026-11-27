// Builds the static demo into dist/demo: one JS bundle, the stylesheet, the page, the SQLite
// WebAssembly module and a small service worker so it works offline after the first load.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'demo');
const out = join(root, 'dist', 'demo');

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  entryPoints: [join(src, 'src/main.tsx')],
  outfile: join(out, 'app.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022', 'chrome110', 'safari16'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: true,
  // The server code reaches for three Node built-ins. In the page they are these small shims.
  alias: { 'node:crypto': join(src, 'shims/crypto.ts') },
  // sql.js has Node-only branches that require these; they never run in the page.
  external: ['fs', 'path', 'crypto'],
  inject: [join(src, 'shims/process.ts'), join(src, 'shims/buffer-global.ts')],
  logLevel: 'info',
});

cpSync(join(src, 'index.html'), join(out, 'index.html'));
cpSync(join(src, 'demo.css'), join(out, 'demo.css'));
cpSync(join(root, 'packages/client/public/icons/icon.svg'), join(out, 'icon.svg'));
cpSync(join(root, 'node_modules/sql.js/dist/sql-wasm.wasm'), join(out, 'sql-wasm.wasm'));
cpSync(join(root, 'node_modules/sql.js/LICENSE'), join(out, 'LICENSE-sql.js.txt'));

const h = createHash('sha1');
for (const f of ['app.js', 'demo.css', 'index.html', 'sql-wasm.wasm'])
  h.update(readFileSync(join(out, f)));
writeFileSync(
  join(out, 'sw.js'),
  readFileSync(join(src, 'sw.js'), 'utf8').replace('__BUILD__', h.digest('hex').slice(0, 12)),
);
