const app = document.querySelector('#app');
let adminToken = '';
let refreshTimer;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

async function api(path, options = {}) {
  const headers = new Headers(options.headers ?? {});
  if (options.body) headers.set('Content-Type', 'application/json');
  if (adminToken) headers.set('Authorization', `Bearer ${adminToken}`);
  const response = await fetch(path, { ...options, headers });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'Something went wrong.');
  return body;
}

function setPage(...children) {
  app.replaceChildren(...children);
}

function makeHeader(eyebrow, title, copy) {
  const hero = node('section', 'hero');
  hero.append(node('p', 'eyebrow', eyebrow), node('h1', '', title), node('p', 'hero-copy', copy));
  return hero;
}

function candidateCard(candidate, index) {
  const link = node('a', 'candidate-card');
  link.href = `/candidates/${encodeURIComponent(candidate.slug)}`;
  const rank = node('span', 'rank mono', String(index + 1).padStart(2, '0'));
  const info = node('div');
  info.append(node('div', 'candidate-name', candidate.name), node('p', 'candidate-summary', candidate.summary));
  const votes = node('div', 'candidate-votes');
  votes.append(node('span', 'vote-count', Number(candidate.votes).toLocaleString()), node('span', 'vote-label', 'votes'));
  link.append(rank, info, votes);
  return link;
}

async function renderHome() {
  setPage(makeHeader('THE PEOPLE HAVE A POLL', 'The year in internet chaos.', 'A very unofficial roll call of the moments that kept the timeline refreshing. Cast one vote, check the live board, and keep it about the public work—not private lives.'));
  const heading = node('div', 'section-heading');
  heading.append(node('h2', '', 'Live leaderboard'), node('span', 'section-kicker', 'THE COUNT SO FAR'));
  const board = node('section', 'leaderboard');
  app.append(heading, board);

  async function refreshBoard() {
    try {
      const candidates = await api('/api/results');
      board.replaceChildren();
      if (!candidates.length) {
        board.append(node('div', 'empty-state', 'The ballot is being assembled. Candidate profiles will appear here once they are added.'));
        return;
      }
      candidates.forEach((candidate, index) => board.append(candidateCard(candidate, index)));
    } catch (error) {
      board.replaceChildren(node('div', 'error-box', error.message));
    }
  }

  await refreshBoard();
  refreshTimer = setInterval(() => void refreshBoard(), 15000);
}

async function renderCandidate(slug) {
  const back = node('a', 'back-link', '← Back to the leaderboard');
  back.href = '/';
  const loading = node('p', 'loading', 'Loading candidate…');
  setPage(back, loading);
  try {
    const candidate = await api(`/api/candidates/${encodeURIComponent(slug)}`);
    const profile = node('article', 'profile-card');
    profile.append(
      node('p', 'profile-meta', candidate.category),
      node('h1', 'profile-title', candidate.name),
      node('p', 'profile-summary', candidate.summary),
    );
    if (candidate.details) profile.append(node('p', 'profile-details', candidate.details));
    profile.append(node('p', 'profile-votes', `${Number(candidate.votes).toLocaleString()} votes on the board`));
    const button = node('button', 'vote-button', 'Cast my vote');
    button.type = 'button';
    const feedback = node('p', 'vote-feedback');
    feedback.setAttribute('role', 'status');
    button.addEventListener('click', async () => {
      button.disabled = true;
      feedback.className = 'vote-feedback';
      feedback.textContent = 'Sending your vote…';
      try {
        const result = await api('/api/votes', {
          method: 'POST',
          body: JSON.stringify({ candidateId: candidate.id }),
        });
        feedback.textContent = result.message;
      } catch (error) {
        feedback.className = 'vote-feedback error';
        feedback.textContent = error.message;
        button.disabled = error.message.includes('24 hours');
      }
    });
    profile.append(button, feedback);
    addSources(profile, candidate.sources);
    setPage(back, profile);
  } catch (error) {
    setPage(back, node('div', 'error-box', error.message));
  }
}

function addSources(container, sources) {
  if (!sources.length) return;
  container.append(node('h2', '', 'Sources'));
  const list = node('ul', 'source-list');
  for (const source of sources) {
    const item = node('li');
    const link = node('a', '', source.label);
    link.href = source.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    item.append(link);
    list.append(item);
  }
  container.append(list);
}

function addField(form, labelText, name, { value = '', type = 'text', maxLength, hint, required = false } = {}) {
  const label = node('label', 'field');
  label.append(node('span', '', labelText));
  const input = type === 'textarea' ? node('textarea') : node('input');
  if (type !== 'textarea') input.type = type;
  input.name = name;
  input.value = value;
  if (maxLength) input.maxLength = maxLength;
  input.required = required;
  label.append(input);
  if (hint) label.append(node('span', 'field-hint', hint));
  form.append(label);
  return input;
}

function readSources(value) {
  return value.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => {
    const separator = line.indexOf('|');
    if (separator < 1) throw new Error('Enter each source as “Label | https://example.com”.');
    return { label: line.slice(0, separator).trim(), url: line.slice(separator + 1).trim() };
  });
}

function sourcesText(sources) {
  return sources.map((source) => `${source.label} | ${source.url}`).join('\n');
}

function candidateForm(candidate, onSaved, { create = false } = {}) {
  const form = node('form', 'admin-form');
  const name = addField(form, 'Display name', 'name', { value: candidate?.name ?? '', maxLength: 80, required: true });
  const category = addField(form, 'Category', 'category', { value: candidate?.category ?? 'Candidate', maxLength: 48 });
  const summary = addField(form, 'Short profile', 'summary', { value: candidate?.summary ?? '', type: 'textarea', maxLength: 280, required: true });
  const details = addField(form, 'Additional context', 'details', { value: candidate?.details ?? '', type: 'textarea', maxLength: 800, hint: 'Keep it brief, factual, and limited to appropriate public information.' });
  const sources = addField(form, 'Sources (one per line)', 'sources', { value: sourcesText(candidate?.sources ?? []), type: 'textarea', hint: 'Format: Label | https://example.com (up to five links).' });
  let active;
  if (!create) {
    const label = node('label', 'checkbox-field');
    active = document.createElement('input');
    active.type = 'checkbox';
    active.name = 'active';
    active.checked = candidate.active;
    label.append(active, node('span', '', 'Candidate is active and appears in the ballot'));
    form.append(label);
  }
  const button = node('button', 'primary-button', create ? 'Add candidate' : 'Save changes');
  button.type = 'submit';
  form.append(button);
  const message = node('p', 'admin-message');
  message.setAttribute('role', 'status');
  form.append(message);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    message.className = 'admin-message';
    message.textContent = 'Saving…';
    try {
      const body = {
        name: name.value,
        category: category.value,
        summary: summary.value,
        details: details.value,
        sources: readSources(sources.value),
      };
      if (!create) body.active = active.checked;
      await api(create ? '/api/admin/candidates' : `/api/admin/candidates/${candidate.id}`, {
        method: create ? 'POST' : 'PATCH',
        body: JSON.stringify(body),
      });
      message.textContent = 'Saved.';
      if (create) form.reset();
      await onSaved();
    } catch (error) {
      message.className = 'admin-message error';
      message.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  return form;
}

async function renderAdmin() {
  const back = node('a', 'back-link', '← Back to the leaderboard');
  back.href = '/';
  const hero = makeHeader('SITE ADMIN', 'Set the ballot.', 'Manage the candidate list and keep the public profiles clear, concise, and sourced.');
  const layout = node('div', 'admin-layout');
  const addPanel = node('section', 'admin-panel');
  addPanel.append(node('h2', '', 'Admin access'), node('p', '', 'Enter the server-side admin token to manage candidate profiles. The token stays in this page’s memory only.'));
  const authForm = node('form', 'admin-form');
  const tokenInput = addField(authForm, 'Admin token', 'token', { type: 'password', required: true });
  const authButton = node('button', 'primary-button', 'Load candidates');
  authButton.type = 'submit';
  authForm.append(authButton);
  const authMessage = node('p', 'admin-message');
  authMessage.setAttribute('role', 'status');
  authForm.append(authMessage);
  addPanel.append(authForm);

  const contentPanel = node('section', 'admin-panel');
  contentPanel.append(node('h2', '', 'Candidate profiles'));
  const createHeading = node('h3', '', 'Add a candidate');
  contentPanel.append(createHeading, candidateForm(null, loadCandidates, { create: true }));
  const listHeading = node('h3', '', 'Current candidates');
  const list = node('div');
  contentPanel.append(listHeading, list);

  async function loadCandidates() {
    adminToken = tokenInput.value;
    try {
      const candidates = await api('/api/admin/candidates');
      authMessage.className = 'admin-message';
      authMessage.textContent = `Loaded ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}.`;
      list.replaceChildren();
      if (!candidates.length) list.append(node('p', 'loading', 'No candidates yet.'));
      for (const candidate of candidates) {
        const item = node('article', 'admin-candidate');
        item.append(node('h3', '', candidate.name), node('small', '', `${candidate.active ? 'Active' : 'Archived'} · ${candidate.votes} votes`));
        item.append(candidateForm(candidate, loadCandidates));
        list.append(item);
      }
    } catch (error) {
      adminToken = '';
      authMessage.className = 'admin-message error';
      authMessage.textContent = error.message;
      list.replaceChildren();
    }
  }

  authForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    adminToken = tokenInput.value;
    authButton.disabled = true;
    await loadCandidates();
    authButton.disabled = false;
  });
  layout.append(addPanel, contentPanel);
  setPage(back, hero, layout);
}

function render() {
  clearInterval(refreshTimer);
  const path = window.location.pathname;
  if (path === '/admin') {
    void renderAdmin();
    return;
  }
  const match = path.match(/^\/candidates\/([a-z0-9-]+)$/);
  if (match) {
    void renderCandidate(decodeURIComponent(match[1]));
    return;
  }
  void renderHome();
}

render();
