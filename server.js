const express   = require('express');
const crypto    = require('crypto');
const path      = require('path');
const rateLimit = require('express-rate-limit');
const db        = require('./database');

const app = express();

// ── Helpers ──────────────────────────────────────────────────────────────────

const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function randomCode(len) {
  const bytes = crypto.randomBytes(len * 2);
  let s = '';
  for (let i = 0; i < bytes.length && s.length < len; i++) {
    s += CHARS[bytes[i] % CHARS.length];
  }
  return s;
}

// Parse the options JSON column back to an array
function parsePoll(row) {
  if (!row) return null;
  return { ...row, options: JSON.parse(row.options) };
}

// If the poll's timer has expired, mark it closed in the DB and return the
// updated object. Called lazily on every request that touches a poll.
function autoClose(poll) {
  if (poll.status === 'open' && poll.closes_at && Date.now() >= poll.closes_at) {
    db.prepare('UPDATE polls SET status = ? WHERE id = ?').run('closed', poll.id);
    return { ...poll, status: 'closed' };
  }
  return poll;
}

// Tally votes from the DB and return { total, breakdown } in the same shape
// that the JSON store previously computed in JS.
function getResults(pollId, options) {
  const rows  = db.prepare(
    'SELECT choice, COUNT(*) AS count FROM votes WHERE poll_id = ? GROUP BY choice'
  ).all(pollId);
  const total = rows.reduce((s, r) => s + r.count, 0);
  const breakdown = options.map(opt => {
    const row   = rows.find(r => r.choice === opt);
    const count = row ? row.count : 0;
    return { choice: opt, count, percent: total > 0 ? Math.round((count / total) * 100) : 0 };
  });
  return { total, breakdown };
}

// ── Rate limiters ────────────────────────────────────────────────────────────

function jsonLimiter(max, windowMs) {
  return rateLimit({
    max,
    windowMs,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (req, res) =>
      res.status(429).json({ error: 'Too many requests. Please try again later.' }),
  });
}

const limitCreatePoll = jsonLimiter(10, 60 * 60 * 1000);   // 10/hour
const limitVote       = jsonLimiter(20, 60 * 60 * 1000);   // 20/hour
const limitGetPoll    = jsonLimiter(60, 60 * 60 * 1000);   // 60/hour

// ── Middleware ───────────────────────────────────────────────────────────────

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ── Create poll ──────────────────────────────────────────────────────────────

app.post('/api/polls', limitCreatePoll, (req, res) => {
  const { title, description, vote_type, options, duration_minutes } = req.body;

  if (!title?.trim())
    return res.status(400).json({ error: 'Title is required.' });
  if (!['yes_no', 'multiple'].includes(vote_type))
    return res.status(400).json({ error: 'Invalid vote type.' });

  let opts;
  if (vote_type === 'yes_no') {
    opts = ['Yes', 'No'];
  } else {
    if (!Array.isArray(options) || options.length < 2)
      return res.status(400).json({ error: 'Provide at least 2 options.' });
    opts = options.map(o => String(o).trim()).filter(Boolean);
    if (opts.length < 2)
      return res.status(400).json({ error: 'Provide at least 2 non-empty options.' });
    if (opts.length > 10)
      return res.status(400).json({ error: 'Maximum 10 options allowed.' });
  }

  // Generate a join code that doesn't already exist in the DB
  let join_code;
  for (let i = 0; i < 30; i++) {
    const c = randomCode(4);
    if (!db.prepare('SELECT 1 FROM polls WHERE join_code = ?').get(c)) {
      join_code = c;
      break;
    }
  }
  if (!join_code) return res.status(500).json({ error: 'Could not generate a unique code.' });

  const secret_code = randomCode(20);
  const mins        = Number(duration_minutes) || 0;
  const closes_at   = mins > 0 ? Date.now() + mins * 60 * 1000 : null;

  db.prepare(`
    INSERT INTO polls (join_code, secret_code, title, description, vote_type, options, closes_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(join_code, secret_code, title.trim(), description?.trim() || null,
         vote_type, JSON.stringify(opts), closes_at);

  res.json({ join_code, secret_code });
});

// ── Get poll (public) ────────────────────────────────────────────────────────

app.get('/api/polls/:code', limitGetPoll, (req, res) => {
  let poll = parsePoll(
    db.prepare('SELECT * FROM polls WHERE join_code = ?').get(req.params.code.toUpperCase())
  );
  if (!poll) return res.status(404).json({ error: 'Poll not found.' });
  poll = autoClose(poll);

  const resp = {
    join_code:   poll.join_code,
    title:       poll.title,
    description: poll.description,
    vote_type:   poll.vote_type,
    options:     poll.options,
    status:      poll.status,
    closes_at:   poll.closes_at,
  };

  if (poll.status === 'closed') Object.assign(resp, getResults(poll.id, poll.options));

  res.json(resp);
});

// ── Submit vote ──────────────────────────────────────────────────────────────

app.post('/api/polls/:code/vote', limitVote, (req, res) => {
  const { choice } = req.body;
  const ip = req.ip;

  let poll = parsePoll(
    db.prepare('SELECT * FROM polls WHERE join_code = ?').get(req.params.code.toUpperCase())
  );
  if (!poll) return res.status(404).json({ error: 'Poll not found.' });
  poll = autoClose(poll);
  if (poll.status === 'closed') return res.status(400).json({ error: 'This poll is already closed.' });
  if (!poll.options.includes(choice)) return res.status(400).json({ error: 'Invalid choice.' });

  if (ip && db.prepare('SELECT 1 FROM votes WHERE poll_id = ? AND ip = ?').get(poll.id, ip)) {
    return res.status(400).json({ error: 'You have already voted on this poll.' });
  }

  db.prepare('INSERT INTO votes (poll_id, choice, ip) VALUES (?, ?, ?)').run(poll.id, choice, ip ?? null);
  res.json({ success: true });
});

// ── Creator: verify + info ───────────────────────────────────────────────────

app.post('/api/polls/:code/creator', (req, res) => {
  const { secret_code } = req.body;
  let poll = parsePoll(
    db.prepare('SELECT * FROM polls WHERE join_code = ?').get(req.params.code.toUpperCase())
  );
  if (!poll) return res.status(404).json({ error: 'Poll not found.' });
  if (poll.secret_code !== secret_code) return res.status(403).json({ error: 'Invalid creator secret.' });
  poll = autoClose(poll);

  const resp = {
    join_code:   poll.join_code,
    title:       poll.title,
    description: poll.description,
    vote_type:   poll.vote_type,
    options:     poll.options,
    status:      poll.status,
    closes_at:   poll.closes_at,
  };

  if (poll.status === 'closed') {
    Object.assign(resp, getResults(poll.id, poll.options));
  } else {
    resp.total_votes = db.prepare(
      'SELECT COUNT(*) AS cnt FROM votes WHERE poll_id = ?'
    ).get(poll.id).cnt;
  }

  res.json(resp);
});

// ── Close poll ───────────────────────────────────────────────────────────────

app.post('/api/polls/:code/close', (req, res) => {
  const { secret_code } = req.body;
  const row = db.prepare(
    'SELECT id, secret_code FROM polls WHERE join_code = ?'
  ).get(req.params.code.toUpperCase());
  if (!row) return res.status(404).json({ error: 'Poll not found.' });
  if (row.secret_code !== secret_code) return res.status(403).json({ error: 'Invalid creator secret.' });

  db.prepare('UPDATE polls SET status = ? WHERE id = ?').run('closed', row.id);
  res.json({ success: true });
});

// ── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`PollAnon running → http://localhost:${PORT}`));
