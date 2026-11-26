// Builds the server bundle (dist/server.js) and the client (dist/client/*).
import { build, context } from 'esbuild';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const clientOut = join(dist, 'client');
const pub = join(root, 'packages', 'client', 'public');
const watch = process.argv.includes('--watch');

const serverOptions = {
  entryPoints: [join(root, 'packages/server/src/main.ts')],
  outfile: join(dist, 'server.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // `ws` has optional native add-ons it falls back from; node:sqlite is a built-in.
  external: ['bufferutil', 'utf-8-validate'],
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  sourcemap: true,
  logLevel: 'info',
};

const clientOptions = {
  entryPoints: [join(root, 'packages/client/src/main.tsx')],
  outfile: join(clientOut, 'app.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  target: ['es2022', 'chrome110', 'safari16'],
  jsx: 'automatic',
  jsxImportSource: 'preact',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  logLevel: 'info',
};

function copyPublic() {
  mkdirSync(clientOut, { recursive: true });
  cpSync(join(pub, 'index.html'), join(clientOut, 'index.html'));
  cpSync(join(pub, 'styles.css'), join(clientOut, 'app.css'));
  cpSync(join(pub, 'manifest.webmanifest'), join(clientOut, 'manifest.webmanifest'));
  cpSync(join(pub, 'icons'), join(clientOut, 'icons'), { recursive: true });
  // Version the service worker by the content of everything it caches.
  const h = createHash('sha1');
  for (const f of ['app.js', 'app.css', 'index.html', 'manifest.webmanifest']) {
    try {
      h.update(readFileSync(join(clientOut, f)));
    } catch {
      /* app.js may not exist yet in watch mode */
    }
  }
  for (const f of readdirSync(join(pub, 'icons')).sort())
    h.update(readFileSync(join(pub, 'icons', f)));
  const sw = readFileSync(join(pub, 'sw.js'), 'utf8').replace(
    '__BUILD__',
    h.digest('hex').slice(0, 12),
  );
  writeFileSync(join(clientOut, 'sw.js'), sw);
}

if (watch) {
  rmSync(dist, { recursive: true, force: true });
  const [s, c] = await Promise.all([context(serverOptions), context(clientOptions)]);
  await Promise.all([s.rebuild(), c.rebuild()]);
  copyPublic();
  await Promise.all([s.watch(), c.watch()]);
  console.log('watching for changes (static files are copied once; restart to refresh them)');
} else {
  rmSync(dist, { recursive: true, force: true });
  await Promise.all([build(serverOptions), build(clientOptions)]);
  copyPublic();
}
