import { resolve, dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createKikaoServer } from './server.ts';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const dbPath = process.env.KIKAO_DB ?? './.kikao-data/kikao.db';
if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true });

const server = createKikaoServer({
  port,
  host,
  dbPath,
  staticDir: resolve(process.env.KIKAO_STATIC ?? './dist/client'),
  ...(process.env.KIKAO_SECRET ? { secret: process.env.KIKAO_SECRET } : {}),
  ...(process.env.KIKAO_INVITE ? { invite: process.env.KIKAO_INVITE } : {}),
  log: (m) => console.error(`[kikao] ${m}`),
});

const bound = await server.listen();
const shown = host === '0.0.0.0' ? 'localhost' : host;
console.log(`Kikao is running on http://${shown}:${bound}`);
console.log(`Invite code: ${server.invite}`);
console.log(`Invite link: http://${shown}:${bound}/#/join/${server.invite}`);

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
