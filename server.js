const express   = require('express');
const crypto    = require('crypto');
const path      = require('path');
const rateLimit = require('express-rate-limit');
const { pool, init } = require('./database');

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

// Parse the options JSON column back to an array.
// pg returns BIGINT columns as strings; convert closes_at to a number here
// so the rest of the code can compare it with Date.now() without surprises.
function parsePoll(row) {
  if (!row) return null;
  return {
    ...row,
    options:   JSON.parse(row.options),
    closes_at: row.closes_at != null ? Number(row.closes_at) : null,
  };
}

// If the poll's timer has expired, mark it closed in the DB and return the
// updated object. Called lazily on every request that touches a poll.
async function autoClose(poll) {
  if (poll.status === 'open' && poll.closes_at && Date.now() >= poll.closes_at) {
    await pool.query('UPDATE polls SET status = $1 WHERE id = $2', ['closed', poll.id]);
    return { ...poll, status: 'closed' };
  }
  return poll;
}

// Tally votes and return { total, breakdown }.
// pg returns COUNT(*) as a string; parse it explicitly.
async function getResults(pollId, options) {
  const { rows } = await pool.query(
    'SELECT choice, COUNT(*) AS count FROM votes WHERE poll_id = $1 GROUP BY choice',
    [pollId]
  );
  const total = rows.reduce((s, r) => s + parseInt(r.count, 10), 0);
  const breakdown = options.map(opt => {
    const row   = rows.find(r => r.choice === opt);
    const count = row ? parseInt(row.count, 10) : 0;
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

app.post('/api/polls', limitCreatePoll, async (req, res) => {
  try {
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
      const { rows } = await pool.query('SELECT 1 FROM polls WHERE join_code = $1', [c]);
      if (rows.length === 0) { join_code = c; break; }
    }
    if (!join_code) return res.status(500).json({ error: 'Could not generate a unique code.' });

    const secret_code = randomCode(20);
    const mins        = Number(duration_minutes) || 0;
    const closes_at   = mins > 0 ? Date.now() + mins * 60 * 1000 : null;

    await pool.query(
      `INSERT INTO polls (join_code, secret_code, title, description, vote_type, options, closes_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [join_code, secret_code, title.trim(), description?.trim() || null,
       vote_type, JSON.stringify(opts), closes_at]
    );

    res.json({ join_code, secret_code });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Get poll (public) ────────────────────────────────────────────────────────

app.get('/api/polls/:code', limitGetPoll, async (req, res) => {
  try {
    const { rows } = await pool.query(
      'SELECT * FROM polls WHERE join_code = $1',
      [req.params.code.toUpperCase()]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Poll not found.' });
    let poll = parsePoll(rows[0]);
    poll = await autoClose(poll);

    const resp = {
      join_code:   poll.join_code,
      title:       poll.title,
      description: poll.description,
      vote_type:   poll.vote_type,
      options:     poll.options,
      status:      poll.status,
      closes_at:   poll.closes_at,
    };

    if (poll.status === 'closed') Object.assign(resp, await getResults(poll.id, poll.options));

    res.json(resp);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Submit vote ──────────────────────────────────────────────────────────────

app.post('/api/polls/:code/vote', limitVote, async (req, res) => {
  try {
    const { choice } = req.body;
    const ip = req.ip;

    const { rows } = await pool.query(
      'SELECT * FROM polls WHERE join_code = $1',
      [req.params.code.toUpperCase()]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Poll not found.' });
    let poll = parsePoll(rows[0]);
    poll = await autoClose(poll);
    if (poll.status === 'closed') return res.status(400).json({ error: 'This poll is already closed.' });
    if (!poll.options.includes(choice)) return res.status(400).json({ error: 'Invalid choice.' });

    if (ip) {
      const dup = await pool.query(
        'SELECT 1 FROM votes WHERE poll_id = $1 AND ip = $2',
        [poll.id, ip]
      );
      if (dup.rows.length > 0)
        return res.status(400).json({ error: 'You have already voted on this poll.' });
    }

    await pool.query(
      'INSERT INTO votes (poll_id, choice, ip) VALUES ($1, $2, $3)',
      [poll.id, choice, ip ?? null]
    );
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Creator: verify + info ───────────────────────────────────────────────────

app.post('/api/polls/:code/creator', async (req, res) => {
  try {
    const { secret_code } = req.body;
    const { rows } = await pool.query(
      'SELECT * FROM polls WHERE join_code = $1',
      [req.params.code.toUpperCase()]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Poll not found.' });
    let poll = parsePoll(rows[0]);
    if (poll.secret_code !== secret_code) return res.status(403).json({ error: 'Invalid creator secret.' });
    poll = await autoClose(poll);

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
      Object.assign(resp, await getResults(poll.id, poll.options));
    } else {
      const cnt = await pool.query(
        'SELECT COUNT(*) AS cnt FROM votes WHERE poll_id = $1',
        [poll.id]
      );
      resp.total_votes = parseInt(cnt.rows[0].cnt, 10);
    }

    res.json(resp);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Close poll ───────────────────────────────────────────────────────────────

app.post('/api/polls/:code/close', async (req, res) => {
  try {
    const { secret_code } = req.body;
    const { rows } = await pool.query(
      'SELECT id, secret_code FROM polls WHERE join_code = $1',
      [req.params.code.toUpperCase()]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Poll not found.' });
    if (rows[0].secret_code !== secret_code) return res.status(403).json({ error: 'Invalid creator secret.' });

    await pool.query('UPDATE polls SET status = $1 WHERE id = $2', ['closed', rows[0].id]);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Internal server error.' });
  }
});

// ── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

init()
  .then(() => {
    app.listen(PORT, () => console.log(`PollAnon running → http://localhost:${PORT}`));
  })
  .catch(err => {
    console.error('Failed to initialise database:', err.message);
    process.exit(1);
  });
