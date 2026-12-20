import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { NETLIFY_SITE_ID } from '../server/platform/client.mjs';

test('scheduled recovery awaits the worker, returns no payload and propagates failures', async (t) => {
  // Stub only the database and provider boundary. Exercise the real handler and worker.
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.endsWith('/netlify/functions/square-recovery.mjs')) {
        const stub = {
          '@netlify/database': 'export const getDatabase = () => globalThis.Netlify.db;',
          '../../server/operations/recovery.mjs': 'export const runSquareRecovery = ({db}) => db.recover();',
        }[specifier];
        if (stub) return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const previous = globalThis.Netlify;
  t.after(() => {
    hooks.deregister();
    if (previous === undefined) delete globalThis.Netlify;
    else globalThis.Netlify = previous;
  });
  const updates = [];
  let count = 0;
  const db = {
    sql: async ([statement]) => updates.push(statement),
    recover: async () => { count++; return { processed: 2 }; },
  };
  globalThis.Netlify = { db, env: { get: () => null } };
  const { default: handler } = await import('../netlify/functions/square-recovery.mjs');
  const context = { site: { id: NETLIFY_SITE_ID }, deploy: { context: 'production' } };
  await handler(null, { ...context, site: { id: 'other' } });
  await handler(null, { ...context, deploy: { context: 'deploy-preview' } });
  assert.equal(count, 0);
  assert.equal(updates.length, 0);
  assert.equal(await handler(null, context), undefined);
  assert.equal(count, 1);
  assert.match(updates.at(-1), /last_succeeded_at/);
  db.recover = async () => { throw new Error('provider unavailable'); };
  await assert.rejects(handler(null, context), /provider unavailable/);
  assert.match(updates.at(-1), /last_failed_at/);
});
