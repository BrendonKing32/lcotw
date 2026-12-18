import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { isIP } from 'node:net';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = resolve(ROOT, 'public');
const RATE_LIMIT_MS = 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 8 * 1024;
const MIME_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function openDatabase(databasePath) {
  if (databasePath !== ':memory:') mkdirSync(dirname(resolve(databasePath)), { recursive: true });

  const db = new DatabaseSync(databasePath);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS candidates (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      summary TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      sources TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS vote_totals (
      candidate_id INTEGER PRIMARY KEY REFERENCES candidates(id),
      total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0)
    );
    CREATE TABLE IF NOT EXISTS rate_limits (
      address_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `);
  return db;
}

function candidateFromRow(row) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    category: row.category,
    summary: row.summary,
    details: row.details,
    sources: JSON.parse(row.sources),
    active: Boolean(row.active),
    votes: row.votes ?? 0,
  };
}

function readJson(request) {
  return new Promise((resolveBody, rejectBody) => {
    let data = '';
    let tooLarge = false;
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      if (tooLarge) return;
      data += chunk;
      if (Buffer.byteLength(data) > MAX_BODY_BYTES) {
        tooLarge = true;
        rejectBody(Object.assign(new Error('Request body is too large.'), { status: 413 }));
      }
    });
    request.on('end', () => {
      if (tooLarge) return;
      try {
        resolveBody(JSON.parse(data));
      } catch {
        rejectBody(Object.assign(new Error('Request body must be valid JSON.'), { status: 400 }));
      }
    });
    request.on('error', rejectBody);
  });
}

function sendJson(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

function sendError(response, status, message) {
  sendJson(response, status, { error: message });
}

function readCandidateInput(body, current = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('Candidate data must be an object.'), { status: 400 });
  }

  for (const field of ['name', 'category', 'summary', 'details']) {
    if (body[field] !== undefined && typeof body[field] !== 'string') {
      throw Object.assign(new Error(`${field} must be a string.`), { status: 400 });
    }
  }
  const name = body.name === undefined ? current.name ?? '' : body.name.trim();
  const category = body.category === undefined ? current.category ?? 'Candidate' : body.category.trim();
  const summary = body.summary === undefined ? current.summary ?? '' : body.summary.trim();
  const details = body.details === undefined ? current.details ?? '' : body.details.trim();
  const sources = body.sources === undefined ? current.sources ?? [] : body.sources;

  if (!name || name.length > 80) {
    throw Object.assign(new Error('Name must be between 1 and 80 characters.'), { status: 400 });
  }
  if (category.length > 48) {
    throw Object.assign(new Error('Category must be 48 characters or fewer.'), { status: 400 });
  }
  if (!summary || summary.length > 280) {
    throw Object.assign(new Error('Summary must be between 1 and 280 characters.'), { status: 400 });
  }
  if (details.length > 800) {
    throw Object.assign(new Error('Details must be 800 characters or fewer.'), { status: 400 });
  }
  if (!Array.isArray(sources) || sources.length > 5) {
    throw Object.assign(new Error('Provide up to five source links.'), { status: 400 });
  }

  const validatedSources = sources.map((source) => {
    if (!source || typeof source.label !== 'string' || typeof source.url !== 'string') {
      throw Object.assign(new Error('Each source needs a label and URL.'), { status: 400 });
    }
    const label = source.label.trim();
    let url;
    try {
      url = new URL(source.url);
    } catch {
      throw Object.assign(new Error('Source URLs must be valid HTTP or HTTPS links.'), { status: 400 });
    }
    if (!label || label.length > 80 || !['http:', 'https:'].includes(url.protocol)) {
      throw Object.assign(new Error('Source labels must be 1–80 characters and URLs must use HTTP or HTTPS.'), { status: 400 });
    }
    return { label, url: url.href };
  });

  return { name, category: category || 'Candidate', summary, details, sources: validatedSources };
}

function makeSlug(db, name) {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48) || 'candidate';
  const exists = db.prepare('SELECT 1 FROM candidates WHERE slug = ?');
  let slug = base;
  for (let suffix = 2; exists.get(slug); suffix += 1) slug = `${base.slice(0, 43)}-${suffix}`;
  return slug;
}

function candidateSelect(db, where = '', params = []) {
  const rows = db.prepare(`
    SELECT c.*, COALESCE(v.total, 0) AS votes
    FROM candidates c
    LEFT JOIN vote_totals v ON v.candidate_id = c.id
    ${where}
  `).all(...params);
  return rows.map(candidateFromRow);
}

function isAdmin(request, adminToken) {
  if (!adminToken) return false;
  const authorization = request.headers.authorization ?? '';
  const prefix = 'Bearer ';
  if (!authorization.startsWith(prefix)) return false;
  const supplied = Buffer.from(authorization.slice(prefix.length));
  const expected = Buffer.from(adminToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function sameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function isJsonRequest(request) {
  return request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function clientAddress(request, trustProxy) {
  if (trustProxy) {
    const forwarded = request.headers['x-forwarded-for'];
    const first = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
    if (isIP(first)) return first;
  }
  return request.socket.remoteAddress ?? 'unknown';
}

function staticResponse(response, file) {
  const extension = extname(file);
  response.writeHead(200, {
    'Content-Type': MIME_TYPES[extension],
    'Cache-Control': extension === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  response.end(readFileSync(file));
}

export function createApp({
  databasePath = process.env.DATABASE_PATH ?? resolve(ROOT, 'data/votes.sqlite'),
  adminToken = process.env.ADMIN_TOKEN ?? '',
  voteHashSecret = process.env.VOTE_HASH_SECRET ?? randomBytes(32).toString('hex'),
  trustProxy = process.env.TRUST_PROXY === '1',
} = {}) {
  const db = openDatabase(databasePath);
  const cleanupRateLimits = db.prepare('DELETE FROM rate_limits WHERE expires_at <= ?');
  cleanupRateLimits.run(Date.now());
  const cleanupTimer = setInterval(() => cleanupRateLimits.run(Date.now()), 60 * 60 * 1000);
  cleanupTimer.unref();
  const server = createHttpServer((request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    response.setHeader('X-Frame-Options', 'DENY');
    response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");

    void handleRequest(request, response).catch((error) => {
      if (response.headersSent || response.destroyed) return;
      if (error.status) {
        sendError(response, error.status, error.message);
        return;
      }
      console.error(error);
      sendError(response, 500, 'An unexpected server error occurred.');
    });
  });

  async function handleRequest(request, response) {
    const url = new URL(request.url, 'http://localhost');
    const method = request.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/api/health') {
      sendJson(response, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/candidates') {
      sendJson(response, 200, candidateSelect(db, 'WHERE c.active = 1 ORDER BY c.name COLLATE NOCASE'));
      return;
    }

    if (method === 'GET' && url.pathname === '/api/results') {
      sendJson(response, 200, candidateSelect(db, 'WHERE c.active = 1 ORDER BY votes DESC, c.name COLLATE NOCASE'));
      return;
    }

    const profileMatch = url.pathname.match(/^\/api\/candidates\/([a-z0-9-]+)$/);
    if (method === 'GET' && profileMatch) {
      const [candidate] = candidateSelect(db, 'WHERE c.slug = ? AND c.active = 1', [profileMatch[1]]);
      if (!candidate) {
        sendError(response, 404, 'Candidate not found.');
        return;
      }
      sendJson(response, 200, candidate);
      return;
    }

    if (method === 'GET' && url.pathname === '/api/admin/candidates') {
      if (!isAdmin(request, adminToken)) {
        sendError(response, adminToken ? 401 : 503, adminToken ? 'Admin token required.' : 'Candidate management is not configured.');
        return;
      }
      sendJson(response, 200, candidateSelect(db, 'ORDER BY c.created_at DESC'));
      return;
    }

    const adminCandidateMatch = url.pathname.match(/^\/api\/admin\/candidates\/(\d+)$/);
    if (method === 'POST' && url.pathname === '/api/admin/candidates') {
      if (!isAdmin(request, adminToken)) {
        sendError(response, adminToken ? 401 : 503, adminToken ? 'Admin token required.' : 'Candidate management is not configured.');
        return;
      }
      if (!sameOrigin(request)) {
        sendError(response, 403, 'Cross-origin requests are not allowed.');
        return;
      }
      if (!isJsonRequest(request)) {
        sendError(response, 415, 'Content-Type must be application/json.');
        return;
      }
      const input = readCandidateInput(await readJson(request));
      const now = new Date().toISOString();
      const result = db.prepare(`
        INSERT INTO candidates (slug, name, category, summary, details, sources, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(makeSlug(db, input.name), input.name, input.category, input.summary, input.details, JSON.stringify(input.sources), now, now);
      db.prepare('INSERT INTO vote_totals (candidate_id, total) VALUES (?, 0)').run(result.lastInsertRowid);
      const [candidate] = candidateSelect(db, 'WHERE c.id = ?', [result.lastInsertRowid]);
      sendJson(response, 201, candidate);
      return;
    }

    if (method === 'PATCH' && adminCandidateMatch) {
      if (!isAdmin(request, adminToken)) {
        sendError(response, adminToken ? 401 : 503, adminToken ? 'Admin token required.' : 'Candidate management is not configured.');
        return;
      }
      if (!sameOrigin(request)) {
        sendError(response, 403, 'Cross-origin requests are not allowed.');
        return;
      }
      if (!isJsonRequest(request)) {
        sendError(response, 415, 'Content-Type must be application/json.');
        return;
      }
      const id = Number(adminCandidateMatch[1]);
      const [existing] = candidateSelect(db, 'WHERE c.id = ?', [id]);
      if (!existing) {
        sendError(response, 404, 'Candidate not found.');
        return;
      }
      const body = await readJson(request);
      const input = readCandidateInput(body, existing);
      const active = body.active === undefined ? existing.active : body.active;
      if (typeof active !== 'boolean') {
        sendError(response, 400, 'Active must be true or false.');
        return;
      }
      db.prepare(`
        UPDATE candidates
        SET name = ?, category = ?, summary = ?, details = ?, sources = ?, active = ?, updated_at = ?
        WHERE id = ?
      `).run(input.name, input.category, input.summary, input.details, JSON.stringify(input.sources), Number(active), new Date().toISOString(), id);
      const [candidate] = candidateSelect(db, 'WHERE c.id = ?', [id]);
      sendJson(response, 200, candidate);
      return;
    }

    if (method === 'POST' && url.pathname === '/api/votes') {
      if (!sameOrigin(request)) {
        sendError(response, 403, 'Cross-origin requests are not allowed.');
        return;
      }
      if (!isJsonRequest(request)) {
        sendError(response, 415, 'Content-Type must be application/json.');
        return;
      }
      const body = await readJson(request);
      if (!Number.isSafeInteger(body?.candidateId) || body.candidateId < 1) {
        sendError(response, 400, 'Choose a valid candidate.');
        return;
      }
      const candidate = db.prepare('SELECT id FROM candidates WHERE id = ? AND active = 1').get(body.candidateId);
      if (!candidate) {
        sendError(response, 404, 'Candidate not found or not accepting votes.');
        return;
      }

      const addressHash = createHmac('sha256', voteHashSecret).update(clientAddress(request, trustProxy)).digest('hex');
      const now = Date.now();
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM rate_limits WHERE expires_at <= ?').run(now);
        if (db.prepare('SELECT 1 FROM rate_limits WHERE address_hash = ?').get(addressHash)) {
          db.exec('ROLLBACK');
          sendError(response, 429, 'A vote from this network has already been counted in the last 24 hours.');
          return;
        }
        db.prepare('INSERT INTO rate_limits (address_hash, expires_at) VALUES (?, ?)').run(addressHash, now + RATE_LIMIT_MS);
        db.prepare('UPDATE vote_totals SET total = total + 1 WHERE candidate_id = ?').run(candidate.id);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      sendJson(response, 201, { accepted: true, message: 'Your vote is in. Thanks for taking part!' });
      return;
    }

    if (method === 'GET' && (url.pathname === '/' || url.pathname === '/admin' || /^\/candidates\/[a-z0-9-]+$/.test(url.pathname))) {
      staticResponse(response, resolve(PUBLIC_DIR, 'index.html'));
      return;
    }

    if (method === 'GET' && ['/app.js', '/styles.css'].includes(url.pathname)) {
      staticResponse(response, resolve(PUBLIC_DIR, url.pathname.slice(1)));
      return;
    }

    sendError(response, 404, 'Not found.');
  }

  return {
    server,
    close() {
      clearInterval(cleanupTimer);
      db.close();
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535.');

  const app = createApp();
  app.server.listen(port, () => {
    console.log(`Lolcow of the Year listening on http://localhost:${port}`);
    if (!process.env.ADMIN_TOKEN) console.warn('Set ADMIN_TOKEN to enable candidate management.');
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => app.server.close(() => {
      app.close();
      process.exit(0);
    }));
  }
}
