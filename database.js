const { Pool } = require('pg');

if (!process.env.DATABASE_URL) {
  console.warn(
    'WARNING: DATABASE_URL is not set.' +
    ' Falling back to local PostgreSQL (host: localhost, database: pollanon).'
  );
}

// When DATABASE_URL is present (production / hosted) use it directly.
// When absent (local dev) fall back to local defaults — requires a running
// PostgreSQL instance with a "pollanon" database.
const pool = new Pool(
  process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : { host: 'localhost', database: 'pollanon' }
);

// Run once at startup to create tables and indexes that do not yet exist.
// Multiple semicolon-separated statements are fine here because pool.query
// without parameters uses the simple query protocol.
async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS polls (
      id          SERIAL  PRIMARY KEY,
      join_code   TEXT    UNIQUE NOT NULL,
      secret_code TEXT    UNIQUE NOT NULL,
      title       TEXT    NOT NULL,
      description TEXT,
      vote_type   TEXT    NOT NULL CHECK(vote_type IN ('yes_no', 'multiple')),
      options     TEXT    NOT NULL,
      status      TEXT    NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed')),
      closes_at   BIGINT,
      created_at  BIGINT  NOT NULL
        DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    CREATE TABLE IF NOT EXISTS votes (
      id         SERIAL   PRIMARY KEY,
      poll_id    INTEGER  NOT NULL REFERENCES polls(id),
      choice     TEXT     NOT NULL,
      ip         TEXT,
      created_at BIGINT   NOT NULL
        DEFAULT (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT
    );

    CREATE INDEX IF NOT EXISTS idx_polls_join_code ON polls(join_code);
    CREATE INDEX IF NOT EXISTS idx_votes_poll_id   ON votes(poll_id);

    -- Add ip column if this is an existing database that pre-dates it
    ALTER TABLE votes ADD COLUMN IF NOT EXISTS ip TEXT;

    CREATE INDEX IF NOT EXISTS idx_votes_poll_ip ON votes(poll_id, ip);
  `);
}

module.exports = { pool, init };
