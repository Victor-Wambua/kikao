/**
 * db.ts asks Node for its sqlite module through `process.getBuiltinModule`. In the browser
 * bundle `process` is this object, which hands back the sql.js-backed module instead.
 */
import { sqliteModule } from './sqlite.ts';

export const process = {
  versions: {} as Record<string, string>,
  getBuiltinModule(id: string): unknown {
    if (id === 'node:sqlite') return sqliteModule;
    throw new Error(`demo shim: no built-in module ${id}`);
  },
};
