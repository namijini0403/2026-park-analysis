// node --test tests/test_portal_allowlist.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const {createAllowlistGate, parseAllowedEmails} = require('../portal-allowlist.cjs');

const origin = 'https://app.example.test';
const host = 'app.example.test';

function portal(email) {
  return async (url, options) => {
    if (!url.includes('/api/teacher/sso/session')) throw new Error('unexpected ' + url);
    if (options.headers.Authorization !== 'Bearer good') return {status: 401, ok: false, json: async () => ({})};
    return {status: 200, ok: true, json: async () => ({ok: true, user: {email, role: 'teacher', label: 'x'}})};
  };
}

function gateFor(list, email = 'Allowed@Example.com') {
  return createAllowlistGate({allowedEmails: parseAllowedEmails(list), app: 'beyond', origin, secure: false, fetchImpl: portal(email)});
}

async function run(gate, {method = 'GET', url = '/', cookie, accept = 'text/html', headers = {}} = {}) {
  const req = {method, url, headers: {host, accept, ...(cookie ? {cookie} : {}), ...headers}};
  const res = {
    status: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, h = {}) { this.status = status; for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; },
    end(body = '') { this.body = String(body); },
  };
  const passed = await gate(req, res);
  return {passed, req, res};
}

test('parseAllowedEmails trims, lowercases and drops junk', () => {
  assert.deepEqual([...parseAllowedEmails(' A@x.com, b@Y.com ,,nope')], ['a@x.com', 'b@y.com']);
  assert.equal(parseAllowedEmails(undefined).size, 0);
});

test('health stays public', async () => {
  const {passed, res} = await run(gateFor(''), {url: '/health'});
  assert.equal(passed, false);
  assert.equal(res.status, 200);
});

test('allowlisted portal user passes (case-insensitive)', async () => {
  const {passed, req} = await run(gateFor('allowed@example.com'), {cookie: 'seokam_app_test=good'});
  assert.equal(passed, true);
  assert.equal(req.portalUser.email, 'Allowed@Example.com');
});

test('portal user not in list gets 403 without the list', async () => {
  for (const accept of ['text/html', 'application/json']) {
    const {passed, req, res} = await run(gateFor('someone@example.com,other@example.com'), {cookie: 'seokam_app_test=good', accept});
    assert.equal(passed, false);
    assert.equal(res.status, 403);
    assert.equal(req.portalUser, undefined);
    assert.ok(!res.body.includes('someone@example.com') && !res.body.includes('other@example.com'));
    assert.ok(res.body.includes('지정된 계정만'));
  }
});

test('empty or missing list blocks everyone', async () => {
  for (const list of ['', undefined, ' , ']) {
    const {passed, res} = await run(gateFor(list), {cookie: 'seokam_app_test=good', url: '/api/chat', method: 'POST', accept: 'application/json', headers: {origin}});
    assert.equal(passed, false);
    assert.equal(res.status, 403);
  }
});

test('no portal session: pages redirect, APIs 401, including update-center', async () => {
  const gate = gateFor('allowed@example.com');
  for (const url of ['/', '/update-center', '/index.html']) {
    const {passed, res} = await run(gate, {url});
    assert.equal(passed, false);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/__portal/start');
  }
  for (const [method, url] of [['GET', '/api/update-center/sources'], ['POST', '/api/update-center/scan'], ['POST', '/api/update-center/rollback'], ['POST', '/api/chat']]) {
    const {passed, res} = await run(gate, {method, url, accept: 'application/json', headers: {'x-update-center-token': 'anything', origin}});
    assert.equal(passed, false);
    assert.ok([401, 403].includes(res.status), `${method} ${url} -> ${res.status}`);
  }
});

test('invalid session cookie is cleared and blocked', async () => {
  const {passed, res} = await run(gateFor('allowed@example.com'), {cookie: 'seokam_app_test=bad', url: '/api/update-center/events', accept: 'application/json'});
  assert.equal(passed, false);
  assert.equal(res.status, 401);
});

test('cross-site writes are refused even for allowlisted users', async () => {
  const {passed, res} = await run(gateFor('allowed@example.com'), {cookie: 'seokam_app_test=good', method: 'POST', url: '/api/update-center/scan', accept: 'application/json', headers: {origin: 'https://evil.example'}});
  assert.equal(passed, false);
  assert.equal(res.status, 403);
});

test('update-center handler still refuses token-less callers without a portal user', async () => {
  const handler = require('../api/update-center.js');
  const res = {statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, writeHead(s) { this.statusCode = s; }, end(b = '') { this.body = String(b); }};
  await handler({method: 'GET', url: '/api/update-center/sources', headers: {}}, res);
  assert.equal(res.statusCode, 401);
});
