// Preloaded only by the default-listener fixture. Observe both ESM imports
// and direct built-in lookups without initializing the modules under test.
import { registerHooks } from 'node:module';

const observe = name => {
  if (/^node:(http|https|tls|zlib|sqlite)$/.test(name)) console.log('daemon-builtin ' + name);
  if (/\/(?:panel-credentials|panel-credential-routes|panel-listener|clone-files|migration-trial-port|generation-managed-baseline-envelope)\.js$/.test(name)
      || /\/(?:verified-transfer|range-transfer|crash-journal)\.mjs$/.test(name)) {
    console.log('daemon-optional ' + name.split('/').at(-1));
  }
};
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context);
    observe(result.url);
    return result;
  },
});
const get = process.getBuiltinModule;
process.getBuiltinModule = name => {
  observe(name.startsWith('node:') ? name : 'node:' + name);
  return get(name);
};
