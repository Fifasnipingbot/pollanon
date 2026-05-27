const Database = require('better-sqlite3');
const path     = require('path');

const db = new Database(path.join(__dirname, 'polls.db'));

// Enable WAL mode for better concurrent read performance
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS polls (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    join_code   TEXT    UNIQUE NOT NULL,
    secret_code TEXT    UNIQUE NOT NULL,
    title       TEXT    NOT NULL,
    description TEXT,
    vote_type   TEXT    NOT NULL CHECK(vote_type IN ('yes_no', 'multiple')),
    options     TEXT    NOT NULL,
    status      TEXT    NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'closed')),
    closes_at   INTEGER,
    created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );

  CREATE TABLE IF NOT EXISTS votes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    poll_id    INTEGER NOT NULL REFERENCES polls(id),
    choice     TEXT    NOT NULL,
    ip         TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
  );

  CREATE INDEX IF NOT EXISTS idx_polls_join_code ON polls(join_code);
  CREATE INDEX IF NOT EXISTS idx_votes_poll_id   ON votes(poll_id);
`);

// Migrate existing databases that pre-date the ip column.
// SQLite throws if the column already exists; we suppress that error.
try {
  db.exec('ALTER TABLE votes ADD COLUMN ip TEXT');
} catch {
  // column already present — nothing to do
}

// Create the ip index only after the column is guaranteed to exist.
db.exec('CREATE INDEX IF NOT EXISTS idx_votes_poll_ip ON votes(poll_id, ip)');

module.exports = db;
