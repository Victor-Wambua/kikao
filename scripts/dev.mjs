// Development: rebuild on change and restart the server when dist/server.js changes.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const build = spawn(process.execPath, [join(root, 'scripts/build.mjs'), '--watch'], {
  stdio: 'inherit',
});
setTimeout(() => {
  const server = spawn(
    process.execPath,
    ['--watch', '--disable-warning=ExperimentalWarning', join(root, 'dist/server.js')],
    { stdio: 'inherit', cwd: root },
  );
  const stop = () => {
    server.kill();
    build.kill();
    process.exit(0);
  };
  server.on('exit', stop);
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}, 2500);
