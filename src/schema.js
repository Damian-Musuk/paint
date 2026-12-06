// Database tables. The Worker creates any that are missing on its first request, so a
// fresh deploy needs no separate migration step. To change the schema later, add a new
// entry with the next id to MIGRATIONS (never edit old ones): each entry runs once,
// tracked in the schema_migrations table.

export const MIGRATIONS = [
  {
    id: 1,
    sql: `
-- Profiles, sign-in, saved pictures and progress photos.
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,          -- legacy field; no longer used for sign-in
  email TEXT NOT NULL UNIQUE,           -- lower-cased, never shown publicly
  display_name TEXT NOT NULL,
  hand TEXT NOT NULL DEFAULT 'right',
  created_at INTEGER NOT NULL
);

-- kind is retained for compatibility; all newly verified email sessions have full access.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_profile ON sessions(profile_id);

CREATE TABLE IF NOT EXISTS login_links (
  token_hash TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- Email sends and code verification attempts, counted per key in a time window.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pictures (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  image_key TEXT NOT NULL,              -- R2 key of the uploaded picture
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  colours INTEGER NOT NULL DEFAULT 12,
  colour_order TEXT,                    -- JSON array, see public/js/lib/order.js
  status TEXT NOT NULL DEFAULT 'ready', -- ready | in_progress | completed
  last_colour INTEGER,
  alignment TEXT,                       -- JSON, filled in by the Quest (phase 3)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pictures_profile ON pictures(profile_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS photos (
  id TEXT PRIMARY KEY,
  picture_id TEXT NOT NULL REFERENCES pictures(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  image_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'upload', -- camera | upload
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS photos_picture ON photos(picture_id, created_at);
`,
  },
  {
    id: 2,
    // A kit's colour key and the crop of its reference picture, as JSON:
    // { palette: [[r,g,b], ...], crop: { x, y, w, h } } with crop in 0..1 of the image.
    sql: `ALTER TABLE pictures ADD COLUMN kit TEXT;`,
  },
  {
    id: 3,
    // A photo of a kit's printed canvas, used to trace its areas (R2 key).
    sql: `ALTER TABLE pictures ADD COLUMN canvas_key TEXT;`,
  },
  {
    id: 4,
    sql: `
-- Invalidate the old reusable profile numbers and login links, and end legacy sessions.
UPDATE profiles SET number = 'retired-' || id;
DELETE FROM sessions;
DROP TABLE login_links;

-- Only a keyed digest is persisted; one outstanding code is allowed per profile.
CREATE TABLE login_codes (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
`,
  },
];

function statements(sql) {
  return sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .map((line) => line.replace(/\s+--.*$/, ''))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

let ready = null;

// Runs pending migrations once per Worker instance.
export function ensureSchema(db) {
  if (!ready) {
    ready = (async () => {
      await db.prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)').run();
      const { results } = await db.prepare('SELECT id FROM schema_migrations').all();
      const done = new Set(results.map((r) => r.id));
      for (const m of MIGRATIONS) {
        if (done.has(m.id)) continue;
        await db.batch([
          ...statements(m.sql).map((s) => db.prepare(s)),
          db.prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)').bind(m.id, Math.floor(Date.now() / 1000)),
        ]);
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

// For tests, which use a fresh database each time.
export function resetSchemaCache() {
  ready = null;
}
