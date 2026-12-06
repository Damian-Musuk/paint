// In-memory stand-ins for Cloudflare D1 and R2, so the API runs under node:test.
import { DatabaseSync } from 'node:sqlite';
import { resetSchemaCache } from '../src/schema.js';

export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  resetSchemaCache(); // each test gets an empty database, created by the Worker itself
  const norm = (r) => (r ? { ...r } : null);
  return {
    async batch(stmts) {
      db.exec('BEGIN');
      try { for (const st of stmts) await st.run(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
      return stmts.map(() => ({ success: true }));
    },
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...p) { params = p.map((v) => (v === undefined ? null : v)); return stmt; },
        async first() { return norm(db.prepare(sql).get(...params)); },
        async all() { return { results: db.prepare(sql).all(...params).map(norm) }; },
        async run() { db.prepare(sql).run(...params); return { success: true }; },
      };
      return stmt;
    },
    _db: db,
  };
}

export function fakeR2() {
  const store = new Map();
  return {
    async put(key, body, opts = {}) {
      const buf = Buffer.from(await new Response(body).arrayBuffer());
      store.set(key, { buf, httpMetadata: opts.httpMetadata || {} });
    },
    async get(key) {
      const o = store.get(key);
      return o ? { body: new Blob([o.buf]).stream(), httpMetadata: o.httpMetadata } : null;
    },
    async delete(keys) { for (const k of [].concat(keys)) store.delete(k); },
    _store: store,
  };
}

export function fakeEnv() {
  return {
    DB: fakeD1(),
    PICTURES: fakeR2(),
    ASSETS: { fetch: async () => new Response('asset') },
    SITE_URL: 'https://paint.example',
    EMAIL_FROM: 'test@example.com',
    LOGIN_CODE_SECRET: 'test-secret-that-is-at-least-32-characters-long',
    __outbox: [],
  };
}
