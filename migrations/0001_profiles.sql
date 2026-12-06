-- Profiles, sign-in, saved pictures and progress photos.
CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,          -- random 6-digit profile number
  email TEXT NOT NULL UNIQUE,           -- lower-cased, never shown publicly
  display_name TEXT NOT NULL,
  hand TEXT NOT NULL DEFAULT 'right',
  created_at INTEGER NOT NULL
);

-- kind: 'email' (full access, from an email login link) or 'number' (view and paint only)
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_profile ON sessions(profile_id);

CREATE TABLE login_links (
  token_hash TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- Failed number tries and emails sent, counted per key in a time window.
CREATE TABLE rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE pictures (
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
CREATE INDEX pictures_profile ON pictures(profile_id, updated_at DESC);

CREATE TABLE photos (
  id TEXT PRIMARY KEY,
  picture_id TEXT NOT NULL REFERENCES pictures(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  image_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'upload', -- camera | upload
  created_at INTEGER NOT NULL
);
CREATE INDEX photos_picture ON photos(picture_id, created_at);
