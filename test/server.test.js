import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApp } from '../src/server.js';

const ADMIN_TOKEN = 'test-admin-token';

async function startTestApp(t) {
  const directory = mkdtempSync(join(tmpdir(), 'lcotw-test-'));
  const app = createApp({
    databasePath: join(directory, 'votes.sqlite'),
    adminToken: ADMIN_TOKEN,
    voteHashSecret: 'test-vote-secret',
  });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const address = app.server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    app.close();
    rmSync(directory, { recursive: true, force: true });
  });

  return {
    baseUrl,
    request(path, options = {}) {
      return fetch(`${baseUrl}${path}`, options);
    },
    adminHeaders: {
      Authorization: `Bearer ${ADMIN_TOKEN}`,
      'Content-Type': 'application/json',
    },
  };
}

async function createCandidate(app, overrides = {}) {
  const response = await app.request('/api/admin/candidates', {
    method: 'POST',
    headers: app.adminHeaders,
    body: JSON.stringify({
      name: 'Example Candidate',
      category: 'Long-running saga',
      summary: 'A short, sourced summary for the public profile.',
      details: 'Additional factual context.',
      sources: [{ label: 'Public article', url: 'https://example.com/article' }],
      ...overrides,
    }),
  });
  return { response, candidate: await response.json() };
}

test('serves the app and refuses unauthorized candidate management', async (t) => {
  const app = await startTestApp(t);
  const page = await app.request('/');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(await page.text(), /Lolcow of the Year/);

  const unauthorized = await app.request('/api/admin/candidates');
  assert.equal(unauthorized.status, 401);
});

test('creates candidates, serves profiles, and keeps archived candidates off the public ballot', async (t) => {
  const app = await startTestApp(t);
  const { response, candidate } = await createCandidate(app);
  assert.equal(response.status, 201);
  assert.equal(candidate.slug, 'example-candidate');

  const profile = await app.request(`/api/candidates/${candidate.slug}`);
  assert.equal(profile.status, 200);
  assert.equal((await profile.json()).sources[0].url, 'https://example.com/article');

  const invalidSource = await createCandidate(app, {
    name: 'Unsafe source',
    sources: [{ label: 'Bad link', url: 'javascript:alert(1)' }],
  });
  assert.equal(invalidSource.response.status, 400);

  const invalidField = await createCandidate(app, { name: 7 });
  assert.equal(invalidField.response.status, 400);

  const archived = await app.request(`/api/admin/candidates/${candidate.id}`, {
    method: 'PATCH',
    headers: app.adminHeaders,
    body: JSON.stringify({ active: false }),
  });
  assert.equal(archived.status, 200);
  assert.equal((await archived.json()).active, false);
  assert.deepEqual(await (await app.request('/api/candidates')).json(), []);
  assert.equal((await app.request(`/api/candidates/${candidate.slug}`)).status, 404);
});

test('counts one vote per network during the anti-abuse window and exposes aggregates only', async (t) => {
  const app = await startTestApp(t);
  const { candidate } = await createCandidate(app);
  const vote = () => app.request('/api/votes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ candidateId: candidate.id }),
  });

  assert.equal((await vote()).status, 201);
  const repeatedVote = await vote();
  assert.equal(repeatedVote.status, 429);

  const results = await (await app.request('/api/results')).json();
  assert.equal(results.length, 1);
  assert.equal(results[0].votes, 1);
  assert.equal('addressHash' in results[0], false);
  assert.equal('ballots' in results[0], false);
});
