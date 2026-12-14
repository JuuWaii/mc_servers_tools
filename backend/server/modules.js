// Optional module routes (storage / imports / sources / ai).
// A module may create `<backend>/<name>/routes.mjs` exporting:
//   export async function handle({ req, res, url, session, parts, services, config, bus })
//     -> true  (response already written)
//     -> false (not handled; falls through to 404)
// Routes are expected under /api/v1/<name>/... and must do their own
// instance ACL with session.instanceIds (or call services helpers).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STORAGE_ERRORS } from '../storage/errors.js';

const BACKEND_DIR = fileURLToPath(new URL('../', import.meta.url));
const cache = new Map();

async function moduleFor(name) {
  if (cache.has(name)) return cache.get(name);
  const file = path.join(BACKEND_DIR, name, 'routes.mjs');
  let handler = null;
  if (fs.existsSync(file)) {
    try {
      const mod = await import(pathToFileURL(file).href);
      if (typeof mod.handle === 'function') handler = mod.handle;
    } catch (error) {
      if (name === 'storage') throw STORAGE_ERRORS.MODULE_UNAVAILABLE();
      throw new Error(`module route ${name} failed to load: ${error.message}`, { cause: error });
    }
  }
  cache.set(name, handler);
  return handler;
}

export async function dispatchModule(name, ctx) {
  const handler = await moduleFor(name);
  if (!handler) return false;
  return Boolean(await handler(ctx));
}
