import { createServer as createHttpsServer } from 'node:https';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';

const postgres = process.argv.includes('--postgres');
const linuxConfig = process.env.SCIM_SMOKE_LINUX_CONFIG;
delete process.env.SCIM_SMOKE_LINUX_CONFIG;
const liveConfig = process.env.SCIM_SMOKE_CMDB_CONFIG;
delete process.env.SCIM_SMOKE_CMDB_CONFIG;
const tmp = mkdtempSync(join(tmpdir(), 'idmmw-scim-'));
const secret = () => randomBytes(32).toString('hex');
const prisma = 'node_modules/.bin/prisma';
const schema = 'prisma/schema.' + (postgres ? '' : 'sqlite.') + 'prisma';
const provider = () =>
  readFileSync('node_modules/.prisma/client/schema.prisma', 'utf8').match(
    /datasource db\s*\{\s*provider\s*=\s*"([^"]+)"/,
  )[1];
const previous = provider();
const servers = [];
let child, browser, container, csrf, api;
let stdout = '';
const logs = join(tmp, 'operations.log');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const probe = createServer();
const origin = 'https://127.0.0.1:' + (await listen(probe));
probe.close();
const env = {
  ...process.env,
  NODE_ENV: 'development',
  DATABASE_URL: 'file:' + join(tmp, 'test.db'),
  DATABASE_PROVIDER: postgres ? 'postgresql' : 'sqlite',
  PORT: new URL(origin).port,
  LIGHTWEIGHT_MODE: 'true',
  ADMIN_UI_ENABLED: 'true',
  REDIS_ENABLED: 'false',
  KAFKA_ENABLED: 'false',
  HTTP_TLS_ENABLED: 'true',
  HTTP_TLS_KEY_PATH: join(tmp, 'key.pem'),
  HTTP_TLS_CERT_PATH: join(tmp, 'cert.pem'),
  ADMIN_AUTH_ENABLED: 'true',
  ADMIN_AUTH_MODE: 'local',
  ADMIN_AUTH_SESSION_SECRET: secret(),
  ADMIN_AUTH_LOCAL_USERNAME: 'tester',
  ADMIN_AUTH_LOCAL_PASSWORD: secret(),
  INTEGRATION_AUTH_ENABLED: 'true',
  INTEGRATION_AUTH_SECRET: secret(),
  SCIM_PUBLIC_ORIGIN: origin,
  ENCRYPTION_ENABLED: 'true',
  ENCRYPTION_ACTIVE_KEY_ID: 'scim-test',
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  LOG_SINK: 'file',
  LOG_FILE_PATH: logs,
  DebugLogging__Enabled: 'true',
  DebugLogging__Level: 'Verbose',
};

async function cmdb() {
  const users = Array.from({ length: 3 }, (_, i) => ({
    _id: i + 1,
    username: 'seed' + i,
    active: true,
    userGroups: [],
  }));
  const roles = [{ _id: 1, name: 'Readers' }];
  let pause;
  const delayNextRead = () => {
    let notify, resume;
    const arrived = new Promise((r) => (notify = r));
    const release = new Promise((r) => (resume = r));
    pause = async () => {
      pause = null;
      notify();
      await release;
    };
    return { arrived, resume };
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const [, kind, id] = url.pathname.split('/');
    if (req.method === 'GET' && pause) await pause();
    const records = kind === 'roles' ? roles : users;
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    let data = records.find((row) => row._id === Number(id));
    if (req.method === 'POST') {
      data = { _id: records.length + 1, userGroups: [], ...body };
      records.push(data);
      if (body.username === 'lost-response') return res.destroy();
    } else if (req.method === 'PUT') Object.assign(data, body);
    else if (!id) {
      const start = Number(url.searchParams.get('start'));
      data = records.slice(
        start,
        start + Math.min(2, Number(url.searchParams.get('limit'))),
      );
      if (kind === 'users' && url.searchParams.get('detailed') !== 'true')
        data = data.map(({ _id, username, active }) => ({
          _id,
          username,
          active,
        }));
    }
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({ success: true, data, meta: { total: records.length } }),
    );
  });
  servers.push(server);
  return {
    users,
    delayNextRead,
    config: {
      baseUrl: 'http://127.0.0.1:' + (await listen(server)),
      apiPath: '',
      username: 'mock',
      password: secret(),
      authMode: 'basic',
    },
  };
}

async function start() {
  child = spawn(process.execPath, ['dist/main'], {
    env: { ...env, NODE_EXTRA_CA_CERTS: env.HTTP_TLS_CERT_PATH },
  });
  child.stdout.on('data', (b) => {
    stdout += b;
  });
  child.stderr.on('data', (b) => {
    stdout += b;
  });
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) break;
    const login = await api
      .post(origin + '/auth/login', {
        data: { username: 'tester', password: env.ADMIN_AUTH_LOCAL_PASSWORD },
      })
      .catch(() => null);
    if (login?.ok()) {
      csrf = (await login.json()).csrfToken;
      return;
    }
    await delay(250);
  }
  throw new Error('Startup or login failed; check ' + logs);
}
async function stop() {
  if (child && child.exitCode === null && !child.signalCode) {
    const done = once(child, 'exit');
    child.kill('SIGTERM');
    await done;
  }
}
async function admin(method, path, data, status) {
  const res = await api.fetch(origin + '/admin/target-systems' + path, {
    method,
    data,
    headers: { 'X-CSRF-Token': csrf },
  });
  if (status) assert.equal(res.status(), status, path);
  else assert(res.ok(), method + ' ' + path + ' ' + res.status());
  return res.json();
}
async function target(name, config, type = 'cmdbuild') {
  const { id } = await admin('POST', '', { name, label: name, type, config });
  const path = '/' + id + '/scim';
  const info = await admin('GET', path);
  assert.equal(info.enabled, false);
  assert.equal(info.baseUrl, origin + '/scim/v2/' + id + '/');
  return { id, path, ...info };
}
const versions = ({ revision, directoryRevision }) => ({
  revision,
  directoryRevision,
});
async function updateScim(path, settings, status) {
  const current = await admin('GET', path);
  return admin('PATCH', path, { ...versions(current), ...settings }, status);
}
const writable = (t) =>
  t.capabilities.filter((c) => c.available).map((c) => c.operation);
async function enable(t, readOnly = false, allowed = writable(t)) {
  const { password } = await admin(
    'POST',
    t.path + '/rotate',
    versions(await admin('GET', t.path)),
  );
  t.auth =
    'Basic ' + Buffer.from(t.username + ':' + password).toString('base64');
  await updateScim(t.path, {
    enabled: true,
    readOnly,
    allowed: readOnly ? [] : allowed,
  });
  const info = await admin('GET', t.path);
  assert(info.enabled && info.hasKey && !info.keyHash && !info.password);
}
const media = 'application/scim+json';
const create = (userName) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
  userName,
  password: secret(),
});
const patch = (path, value, op = 'replace') => ({
  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
  Operations: [{ op, path, value }],
});
async function scim(t, path, method = 'GET', data = undefined, status = 200) {
  const res = await api.fetch(t.baseUrl + path, {
    method,
    headers: { authorization: t.auth || '', 'content-type': media },
    data: data && JSON.stringify(data),
  });
  assert.equal(res.status(), status, method + ' ' + path + ': ' + res.status());
  if (status === 204) return;
  assert(res.headers()['content-type'].startsWith(media));
  const body = await res.json();
  if (status === 201)
    assert.equal(res.headers().location, t.baseUrl + path + '/' + body.id);
  if (status >= 400) assert.equal(body.status, String(status));
  assert(!body.password);
  return body;
}

const group = (displayName) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
  displayName,
});
async function lifecycle(
  t,
  userName,
  displayName,
  postgres = false,
  mapped = false,
) {
  const payload = create(userName);
  if (!postgres) delete payload.password;
  const u = await scim(t, 'Users', 'POST', payload, 201);
  assert.equal(
    (await scim(t, 'Users?attributes=userName')).Resources[0].active,
    undefined,
  );
  const g = await scim(t, 'Groups', 'POST', group(displayName), 201);
  const path = 'Users/' + u.id,
    role = 'Groups/' + g.id;
  await scim(t, role, 'PATCH', patch('members', [{ value: u.id }], 'add'));
  assert.equal((await scim(t, path)).groups[0].value, g.id);
  await scim(t, path, 'PATCH', patch('active', false));
  assert.equal((await scim(t, path)).active, false);
  assert.equal((await scim(t, 'Groups')).totalResults, 1);
  await scim(t, path, 'PATCH', patch('active', true));
  if (postgres) {
    await scim(t, role, 'PATCH', patch('displayName', 'other'), 405);
    await scim(t, path, 'PATCH', patch('password', secret()));
    const attr =
      'urn:idmmw:params:scim:schemas:extension:database:2.0:User:permissions';
    const grant = (scope) =>
      patch(attr, [{ action: 'GRANT', permission: 'SELECT', scope }], 'add');
    await scim(t, path, 'PATCH', grant('public.forbidden'), 403);
    await scim(t, path, 'PATCH', grant('public.reports'));
    const sql = (cmd) =>
      execFileSync('docker', [
        'exec',
        container,
        'psql',
        '-At',
        '-U',
        'postgres',
        '-c',
        cmd,
      ])
        .toString()
        .trim();
    assert.equal(
      sql("SELECT has_table_privilege('acct_test','public.reports','SELECT')"),
      't',
    );
    await scim(
      t,
      path,
      'PATCH',
      patch(
        attr,
        [{ action: 'REVOKE', permission: 'SELECT', scope: 'public.reports' }],
        'add',
      ),
    );
    assert.equal(
      sql("SELECT has_table_privilege('acct_test','public.reports','SELECT')"),
      'f',
    );
  } else {
    if (mapped) await scim(t, path, 'PATCH', patch('displayName', 'Full name'));
    else await scim(t, path, 'PUT', { ...payload, displayName: 'Full name' });
    assert.equal((await scim(t, path)).displayName, 'Full name');
    await scim(t, role, 'PATCH', patch('displayName', 'New name'));
  }
  await scim(t, role, 'PATCH', patch('members', [{ value: u.id }], 'remove'));
  assert.equal((await scim(t, path)).groups.length, 0);
  await scim(t, role, 'DELETE', undefined, 204);
  await scim(t, path, 'DELETE', undefined, 204);
  await scim(t, path, 'GET', undefined, 404);
  assert.equal((await scim(t, 'Users')).totalResults, 0);
}

async function integration(path, data) {
  const { IntegrationAuthService } =
    await import('../dist/security/integration-auth.service.js');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const method = data ? 'POST' : 'GET';
  const signature = new IntegrationAuthService().signForTest({
    method,
    path: path.split('?')[0],
    timestamp,
    body: data,
    secret: env.INTEGRATION_AUTH_SECRET,
  });
  const response = await api.fetch(origin + path, {
    method,
    data,
    headers: { 'x-idmmw-timestamp': timestamp, 'x-idmmw-signature': signature },
  });
  assert(response.ok(), method + ' ' + path + ' ' + response.status());
  return response.json();
}

async function consultant() {
  const login = 'operator';
  const password = secret(),
    csrfToken = secret(),
    session = 'sid=' + secret();
  const base = '/cloud/cgi/online.cgi';
  const users = Array.from({ length: 503 }, (_, i) => ({
    login: login + '#fixture' + i,
    fio: 'Fixture',
    email: 'fixture' + i + '@example.org',
  }));
  const writes = [];
  let badPage = false,
    suppressNextUpdate = false;
  const escape = (value) =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('"', '&quot;');
  const server = createHttpsServer(
    {
      key: readFileSync(env.HTTP_TLS_KEY_PATH),
      cert: readFileSync(env.HTTP_TLS_CERT_PATH),
    },
    async (req, res) => {
      const url = new URL(req.url, 'https://localhost');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (url.pathname === '/') {
        res.setHeader('set-cookie', 'initial=ok; Path=/');
        return res.end('<input name="client_csrf" value="' + csrfToken + '">');
      }
      const fail = () => {
        res.statusCode = 400;
        res.end('<err/>');
      };
      if (req.headers['x-csrf-token'] !== csrfToken) return fail();
      if (url.pathname === '/login/') {
        if (
          !req.headers.cookie?.includes('initial=ok') ||
          !raw.includes(password)
        )
          return fail();
        res.setHeader('set-cookie', session + '; Path=/');
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify({ authStatus: 'successful' }));
      }
      if (url.pathname !== base || !req.headers.cookie?.includes(session))
        return fail();
      res.setHeader('content-type', 'text/xml');
      if (req.method === 'GET') {
        const p = url.searchParams;
        if (p.get('op') !== 'admusrlist' || p.get('req') !== 'admin')
          return fail();
        const size = Number(p.get('pgsize')),
          start = (Number(p.get('pgnum')) - 1) * size;
        if (badPage && start > 0) return res.end('<html>Sign in</html>');
        const part = users.slice(start, start + size);
        const entries = part.map(
          (u) =>
            '<user login="' +
            escape(u.login) +
            '" purelogin="' +
            escape(u.login.split('#')[1]) +
            '" fio="' +
            escape(u.fio) +
            '" email="' +
            escape(u.email) +
            '" online="0" sessions="0"/>',
        );
        return res.end(
          '<userlist existingusers="' +
            users.length +
            '" shownusersfrom="' +
            (start + 1) +
            '" shownusersto="' +
            (start + part.length) +
            '">' +
            entries.join('') +
            '</userlist>',
        );
      }
      const form = Object.fromEntries(new URLSearchParams(raw));
      if (
        req.method !== 'POST' ||
        form.req !== 'admin' ||
        !form.rnd ||
        /password|pwd|newValue/i.test(raw)
      )
        return fail();
      writes.push(form.op);
      const i = users.findIndex((u) => u.login === (form.login ?? form.logins));
      if (form.op === 'admadd' && form.login && !form.login.includes('#'))
        users.push({
          login: login + '#' + form.login,
          email: form.email,
          fio: form.fio,
        });
      else if (form.op === 'admupd' && i >= 0) {
        if (!suppressNextUpdate)
          Object.assign(users[i], { email: form.email, fio: form.fio });
        suppressNextUpdate = false;
      } else if (form.op === 'admdel' && i >= 0) users.splice(i, 1);
      else return fail();
      res.end('<ok/>');
    },
  );
  servers.push(server);
  const baseUrl = 'https://127.0.0.1:' + (await listen(server));
  const update = {
    req: 'admin',
    rnd: '${rnd}',
    op: 'admupd',
    login: '${managedLogin}',
    email: '${email}',
    fio: '${fullName}',
  };
  const config = {
    baseUrl,
    apiBaseUrl: baseUrl,
    allowedHosts: ['127.0.0.1'],
    login,
    password,
    directoryEnabled: true,
    userListPageSize: 250,
    userCreatePath: base,
    userCreateContentType: 'form',
    userCreatePayload: { ...update, op: 'admadd', login: '${pureLogin}' },
    userUpdatePath: base,
    userUpdateContentType: 'form',
    userUpdatePayload: update,
    userChangePasswordPath: base,
    userChangePasswordContentType: 'form',
    userChangePasswordPayload: update,
    userDeletePath: base,
    userDeleteContentType: 'form',
    userDeletePayload: {
      req: 'admin',
      op: 'admdel',
      rnd: '${rnd}',
      logins: '${managedLogin}',
    },
  };
  const t = await target('scim-consultant', config, 'consultant-plus');
  assert.deepEqual(writable(t).sort(), [
    'user.create',
    'user.resetPassword',
    'user.update',
  ]);
  const test = await admin('POST', '/' + t.id + '/test');
  assert.match(test.message, /503 users, 3 page/);
  const snapshot = await integration('/webhooks/avanpost', {
    eventId: secret(),
    targetSystem: 'scim-consultant',
    operation: 'sync.full',
    payload: { data: {} },
  });
  assert.equal(snapshot.data.users.length, 503);
  const lastLogin = snapshot.data.users.at(-1).managedLogin;
  const usersPath = '/idm/scim-consultant/users';
  assert.equal(
    (await integration(usersPath + '?filter=fixture502&limit=1'))[0]
      .managedLogin,
    lastLogin,
  );
  assert.equal(
    (
      await integration(
        usersPath + '/resolve?login=' + encodeURIComponent(lastLogin),
      )
    ).managedLogin,
    lastLogin,
  );
  assert.equal(
    (await integration(usersPath + '/' + encodeURIComponent(lastLogin)))
      .managedLogin,
    lastLogin,
  );
  await enable(t, false, ['user.create', 'user.update']);
  const urn =
    'urn:idmmw:params:scim:schemas:extension:consultant-plus:2.0:User';
  const reset = patch(urn + ':resetPassword', true);
  const schemas = await scim(t, 'Schemas');
  assert.equal(schemas.totalResults, 1);
  const attrs = schemas.Resources[0].attributes;
  assert(!attrs.some((a) => ['active', 'groups', 'password'].includes(a.name)));
  assert(attrs.find((a) => a.name === 'emails').required);
  await scim(t, 'Groups', 'GET', undefined, 404);
  const last = await scim(t, 'Users?startIndex=501&count=20');
  assert.equal(last.totalResults, 503);
  assert.equal(last.Resources.length, 3);
  assert(!('active' in last.Resources[0]));
  badPage = true;
  await scim(t, 'Users?count=1', 'GET', undefined, 502);
  badPage = false;
  const userName = login + '#scim_test',
    email = 'cp-test@example.org';
  const input = {
    schemas: create('').schemas,
    userName,
    emails: [{ value: email }],
    displayName: 'Example & Co',
    externalId: 'test-consultant',
  };
  for (const invalid of [
    { emails: [] },
    { userName: 'foreign#test' },
    { userName: 'operator#operator' },
    { userName: 'test' },
    { active: true },
  ]) {
    await scim(t, 'Users', 'POST', { ...input, ...invalid }, 400);
  }
  await scim(t, 'Users', 'POST', { ...input, password: secret() }, 405);
  assert.equal(writes.length, 0);
  await admin('PATCH', '/' + t.id, {
    config: {
      ...config,
      userCreatePayload: { ...config.userCreatePayload, login: 'unrelated' },
    },
  });
  await scim(t, 'Users', 'POST', input, 400);
  await admin('PATCH', '/' + t.id, { config });
  assert.equal((await admin('GET', t.path)).pending, null);
  assert.equal(writes.length, 0);
  const created = await scim(t, 'Users', 'POST', input, 201);
  assert.equal(created.userName, userName);
  assert.equal(created.externalId, input.externalId);
  const path = 'Users/' + created.id;
  const match = await scim(
    t,
    'Users?filter=' + encodeURIComponent('userName eq "' + userName + '"'),
  );
  assert.equal(match.Resources[0].id, created.id);
  await scim(t, 'Users', 'POST', input, 409);
  await scim(t, path, 'PUT', input, 405);
  for (const [key, value] of [
    ['active', false],
    ['active', true],
    ['password', secret()],
  ])
    await scim(t, path, 'PATCH', patch(key, value), 405);
  await scim(t, path, 'PATCH', reset, 403);
  await scim(t, path, 'PATCH', patch('displayName', input.displayName));
  assert.deepEqual(writes, ['admadd']);
  await scim(t, path, 'DELETE', undefined, 405);
  const updated = await scim(
    t,
    path,
    'PATCH',
    patch('displayName', 'New label'),
  );
  assert.equal(updated.emails[0].value, email);
  assert.equal(updated.displayName, 'New label');
  await admin('PATCH', '/' + t.id, {
    config: { ...config, scimDeleteEnabled: true },
  });
  await scim(t, path, 'DELETE', undefined, 403);
  await enable(t, false, ['user.resetPassword', 'user.delete', 'user.update']);
  assert.equal(
    (await scim(t, 'ServiceProviderConfig')).changePassword.supported,
    false,
  );
  assert.equal(
    (await scim(t, 'Schemas/' + urn)).attributes[0].returned,
    'never',
  );
  await scim(t, path, 'PATCH', patch(urn + ':resetPassword', false), 400);
  await scim(
    t,
    path,
    'PATCH',
    patch('emails', [{ value: 'changed@example.org' }]),
  );
  const sent = await scim(t, path, 'PATCH', reset);
  assert.equal(sent.displayName, 'New label');
  assert.equal(sent.emails[0].value, 'changed@example.org');
  assert(!sent[urn] && !sent.resetPassword);
  assert.deepEqual(writes, ['admadd', 'admupd', 'admupd', 'admupd']);
  suppressNextUpdate = true;
  await scim(t, path, 'PATCH', patch('displayName', 'Lost'), 502);
  const pending = (await admin('GET', t.path)).pending;
  assert(pending.endsWith(':user.update'));
  await scim(t, path, 'DELETE', undefined, 409);
  assert.equal((await scim(t, path)).displayName, 'New label');
  await admin('POST', t.path + '/reconcile', { pending });
  await scim(t, path, 'DELETE', undefined, 204);
  await scim(t, path, 'GET', undefined, 404);
  assert.equal(users.length, 503);
  assert.deepEqual(writes, [
    'admadd',
    'admupd',
    'admupd',
    'admupd',
    'admupd',
    'admdel',
  ]);
  console.log(
    'PASS local ConsultantPlus HTTPS: 503 records, SCIM discovery, permissions, create, update, email reset request, pending, delete',
  );
  return [password, csrfToken, session, userName, email, t.auth];
}

async function exercise() {
  const a = await cmdb(),
    b = await cmdb();
  const A = await target('scim-a', a.config),
    B = await target('scim-b', b.config);
  await enable(A);
  await enable(B, true);
  const stale = versions(await admin('GET', A.path));
  const concurrent = await Promise.all(
    [1, 2].map(() =>
      api.patch(origin + '/admin/target-systems' + A.path, {
        headers: { 'X-CSRF-Token': csrf },
        data: {
          ...stale,
          enabled: true,
          readOnly: false,
          allowed: writable(A),
        },
      }),
    ),
  );
  assert.deepEqual(concurrent.map((r) => r.status()).sort(), [200, 409]);
  await admin(
    'PATCH',
    A.path,
    { ...stale, enabled: false, readOnly: true },
    409,
  );
  await admin('POST', A.path + '/rotate', stale, 409);
  await scim(A, 'Users');
  const race = await target('scim-race', a.config);
  await enable(race, true);
  const delayRead = a.delayNextRead();
  const reading = scim(race, 'Users', 'GET', undefined, 409);
  await delayRead.arrived;
  try {
    await admin('PATCH', '/' + race.id, { config: b.config });
  } finally {
    delayRead.resume();
  }
  await reading;
  const rebound = await admin('GET', race.path);
  assert.equal(rebound.directoryRevision, race.directoryRevision + 1);
  await admin('POST', race.path + '/rotate', versions(race), 409);
  await enable(race, true);
  assert.equal((await scim(race, 'Users')).totalResults, 3);
  console.log(
    'PASS concurrent settings, stale rotation and delayed read vs rebind',
  );
  const noCsrf = await api.post(
    origin + '/admin/target-systems' + A.path + '/rotate',
  );
  assert.equal(noCsrf.status(), 403);
  const malformed = await api.post(A.baseUrl + 'Users', {
    headers: { authorization: A.auth, 'content-type': media },
    data: '{',
  });
  assert.equal(malformed.status(), 400);
  assert.equal((await malformed.json()).scimType, 'invalidSyntax');
  await scim({ ...B, auth: A.auth }, 'Users', 'GET', undefined, 401);
  await scim(B, 'Users', 'POST', create('blocked'), 403);
  await updateScim(B.path, {
    enabled: true,
    readOnly: false,
    allowed: writable(B),
  });
  for (const path of [
    'ServiceProviderConfig',
    'Schemas',
    'ResourceTypes',
    'Schemas/urn:ietf:params:scim:schemas:core:2.0:User',
  ])
    await scim(A, path);
  assert.equal((await scim(A, 'Users?count=0')).totalResults, 3);
  assert.equal(
    (await scim(A, 'Users?startIndex=2&count=2')).Resources[0].userName,
    'seed1',
  );
  await scim(A, 'Users?filter=invalid', 'GET', undefined, 400);
  const payload = {
    ...create('test-shared'),
    externalId: 'employee-1',
    emails: [{ value: 'test@example.org' }],
  };
  const first = await scim(A, 'Users', 'POST', payload, 201);
  const second = await scim(B, 'Users', 'POST', payload, 201);
  assert.notEqual(first.id, second.id);
  assert.equal(first.externalId, 'employee-1');
  await scim(
    A,
    'Users',
    'POST',
    { ...create('different'), externalId: 'employee-1' },
    409,
  );
  assert.equal(
    (
      await scim(
        A,
        'Users/' + first.id,
        'PATCH',
        patch('displayName', 'SCIM Test'),
      )
    ).displayName,
    'SCIM Test',
  );
  await scim(A, 'Users/' + second.id, 'GET', undefined, 404);
  await scim(B, 'Users/' + first.id, 'PATCH', patch('active', false), 404);
  assert.equal(
    (
      await scim(
        A,
        'Users?filter=' + encodeURIComponent('userName eq "test-shared"'),
      )
    ).Resources[0].id,
    first.id,
  );
  const group = (await scim(A, 'Groups')).Resources[0];
  await scim(
    A,
    'Groups/' + group.id,
    'PATCH',
    patch('members', [{ value: second.id }], 'add'),
    404,
  );
  await scim(
    A,
    'Groups/' + group.id,
    'PATCH',
    patch('members', [{ value: first.id }], 'add'),
  );
  assert.equal(
    (await scim(A, 'Groups/' + group.id)).members[0].value,
    first.id,
  );
  assert.equal((await scim(A, 'Users/' + first.id)).groups[0].value, group.id);
  assert.equal(a.users.at(-1).userGroups.length, 1);
  assert.equal(b.users.at(-1).userGroups.length, 0);
  await scim(
    A,
    'Groups/' + group.id,
    'PATCH',
    patch('members[value eq "' + first.id + '"]', undefined, 'remove'),
  );
  assert.equal(a.users.at(-1).userGroups.length, 0);
  await scim(B, 'Users/' + second.id, 'PATCH', patch('active', false));
  assert(a.users.at(-1).active && !b.users.at(-1).active);
  await scim(B, 'Users/' + second.id, 'PATCH', patch('active', true));
  assert(b.users.at(-1).active);
  await scim(A, 'Users/' + first.id, 'DELETE', undefined, 405);
  assert(a.users.at(-1).active);
  await scim(A, 'Users', 'POST', create('lost-response'), 502);
  await scim(A, 'Users', 'POST', create('lost-response'), 409);
  assert.equal(a.users.filter((x) => x.username === 'lost-response').length, 1);
  const pending = (await admin('GET', A.path)).pending;
  assert(pending.endsWith(':user.create'));
  await scim(A, 'Users', 'POST', create('deferred'), 409);
  await admin('PATCH', '/' + A.id, { name: 'renamed' });
  await stop();
  await start();
  assert.equal((await scim(A, 'Users/' + first.id)).externalId, 'employee-1');
  assert.equal((await admin('GET', A.path)).pending, pending);
  await admin('POST', A.path + '/reconcile', { pending });
  const extra = await scim(
    A,
    'Groups',
    'POST',
    {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:Group'],
      displayName: 'New group',
    },
    201,
  );
  await scim(A, 'Groups/' + extra.id, 'PATCH', patch('displayName', 'Renamed'));
  const old = { ...A };
  await enable(A);
  await scim(old, 'Users', 'GET', undefined, 401);
  await admin('PATCH', '/' + A.id, { enabled: false });
  await scim(A, 'Users', 'GET', undefined, 401);
  await admin('PATCH', '/' + A.id, { enabled: true, config: b.config });
  await scim(A, 'Users', 'GET', undefined, 401);
  assert.equal((await admin('GET', A.path)).hasKey, false);
  console.log(
    'PASS CMDBuild HTTP fixtures: isolation, lifecycle, membership, pagination, retry, rotation, restart',
  );
  const fake = await target('scim-fake', {}, 'fake');
  await enable(fake, false, ['user.create']);
  await scim(
    fake,
    'Groups',
    'POST',
    { schemas: [], displayName: 'unauthorized' },
    403,
  );
  assert(!(await scim(fake, 'ServiceProviderConfig')).patch.supported);
  await enable(fake);
  await lifecycle(fake, 'fixture', 'fixture-group');
  const blocked = await target('scim-unconfigured', {}, 'rest');
  await admin('POST', blocked.path + '/rotate', undefined, 400);
  console.log(
    'PASS stateful fake, projection, operation gates, unconfigured REST',
  );
  const fleet = await target(
    'scim-fleet',
    { provider: 'ssh-sudo-fleet', loginPrefix: 'acct_' },
    'linux',
  );
  assert(fleet.blocked);
  const dirs = [];
  for (const code of ['first', 'second']) {
    const result = await api.post(
      origin + '/admin/linux-fleet/target-systems/' + fleet.id + '/groups',
      { data: { code, name: code }, headers: { 'X-CSRF-Token': csrf } },
    );
    assert.equal(result.status(), 201);
    const { id: scope } = await result.json();
    const query = '?scope=' + scope;
    const info = await admin('GET', fleet.path + query);
    const { password } = await admin(
      'POST',
      fleet.path + '/rotate' + query,
      versions(info),
    );
    await updateScim(fleet.path + query, { enabled: true, readOnly: true });
    dirs.push({
      ...info,
      auth:
        'Basic ' +
        Buffer.from(info.username + ':' + password).toString('base64'),
    });
  }
  assert.notEqual(dirs[0].baseUrl, dirs[1].baseUrl);
  assert.equal((await scim(dirs[0], 'ResourceTypes')).totalResults, 1);
  await scim(
    { ...dirs[0], auth: dirs[1].auth },
    'Users',
    'GET',
    undefined,
    401,
  );
  await scim(dirs[0], 'Groups', 'GET', undefined, 404);
  console.log(
    'PASS two distinct Linux fleet scopes and keys, inventory not published',
  );
  if (linuxConfig) {
    const cfg = JSON.parse(linuxConfig);
    assert(
      cfg.host === '127.0.0.1' &&
        cfg.port === 2222 &&
        cfg.provider === 'ssh-sudo' &&
        cfg.hostFingerprint,
    );
    const prefix = 'sct' + secret().slice(0, 6) + '_';
    const linux = await target(
      'scim-linux',
      {
        ...cfg,
        loginPrefix: prefix,
        physicalDeleteEnabled: true,
        removeHomeOnDelete: true,
      },
      'linux',
    );
    await enable(linux);
    const created = await scim(
      linux,
      'Users',
      'POST',
      create(prefix + 'test'),
      201,
    );
    const path = 'Users/' + created.id;
    for (const active of [false, true]) {
      await scim(linux, path, 'PATCH', patch('active', active));
      assert.equal((await scim(linux, path)).active, active);
    }
    await scim(linux, path, 'PATCH', patch('password', secret()));
    await scim(linux, path, 'DELETE', undefined, 204);
    assert.equal((await scim(linux, 'Users')).totalResults, 0);
    console.log(
      'PASS Linux SSH, create, disable/enable, password, physical deletion',
    );
  }
  if (liveConfig) {
    const config = JSON.parse(liveConfig);
    const live = await target('live-readonly', config);
    await enable(live, true);
    const users = await scim(live, 'Users?count=2');
    const groups = await scim(live, 'Groups');
    assert(users.Resources.length && groups.Resources.length);
    const user = users.Resources[0];
    assert.equal((await scim(live, 'Users/' + user.id)).id, user.id);
    if (users.totalResults > 1)
      assert.equal(
        (await scim(live, 'Users?startIndex=2&count=1')).Resources[0].id,
        users.Resources[1].id,
      );
    for (const group of groups.Resources) {
      assert.equal(
        group.members.some((m) => m.value === user.id),
        user.groups.some((g) => g.value === group.id),
      );
    }
    console.log('PASS CMDBuild live read, pagination, membership');
  }
  if (postgres) {
    const pg = await target(
      'scim-pg',
      { connectionString: env.DATABASE_URL, rolePrefix: 'scim_' },
      'postgres-role',
    );
    await enable(pg, true);
    assert.deepEqual(
      (await scim(pg, 'Users')).Resources.map((x) => x.userName),
      ['scim_reader'],
    );
    await scim(pg, 'Users', 'POST', create('blocked'), 403);
    await updateScim(pg.path, { enabled: true, readOnly: false }, 400);
    const rw = await target(
      'scim-sql-writer',
      {
        connectionString: env.DATABASE_URL,
        rolePrefix: 'acct_',
        managedRolePrefix: 'app_',
        physicalDeleteEnabled: true,
        physicalRoleDeleteEnabled: true,
        permissionPolicyMode: 'managed-allowlist',
        allowedPermissions: ['GRANT', 'REVOKE'].map((action) => ({
          action,
          permission: 'SELECT',
          scope: 'TABLE::public.reports',
        })),
      },
      'postgres-role',
    );
    await enable(rw);
    await scim(rw, 'Users', 'POST', create('foreign'), 400);
    await lifecycle(rw, 'acct_test', 'app_reader', true);
    const tables = await target(
      'scim-tables',
      {
        client: 'pg',
        connection: env.DATABASE_URL,
        scimProfile: {
          users: {
            resource: 'people',
            id: 'id',
            name: 'uname',
            active: 'enabled',
            description: 'label',
          },
          groups: { resource: 'teams', id: 'id', name: 'title' },
          members: { resource: 'team_links', user: 'person', group: 'team' },
          operations: [
            'user.create',
            'user.active',
            'user.update',
            'user.delete',
            'group.create',
            'group.update',
            'group.delete',
            'group.members',
          ],
        },
      },
      'db',
    );
    await enable(tables);
    await lifecycle(tables, 'user', 'team', false, true);
    console.log('PASS mapped DB tables, role-independent lifecycle');
    const batch = await target(
      'scim-paging',
      {
        client: 'pg',
        connection: env.DATABASE_URL,
        scimProfile: {
          users: {
            resource: 'batch',
            id: 'id',
            name: 'uname',
            active: 'enabled',
          },
        },
      },
      'db',
    );
    await enable(batch, true);
    const page = await scim(batch, 'Users?startIndex=501&count=500');
    assert.equal(page.totalResults, 503);
    assert.equal(page.itemsPerPage, 3);
    console.log('PASS page beyond 500 rows');
    console.log(
      'PASS PostgreSQL read-only, users, groups, membership, permissions, physical deletion',
    );
  }
  const sensitive = await consultant();
  const legacy = await target(
    'scim-old-uid',
    { provider: 'ssh-sudo', loginPrefix: 'acct_' },
    'linux',
  );
  await enable(legacy);
  const { PrismaClient } = await import('@prisma/client');
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  try {
    const old = await db.scimResource.create({
      data: {
        targetSystemId: legacy.id,
        kind: 'Users',
        nativeId: '1090',
        externalId: 'old',
      },
    });
    const { pending } = await admin('GET', legacy.path);
    assert.match(pending, /^linux:uid-review:/);
    await scim(legacy, 'Users', 'GET', undefined, 409);
    await admin('POST', legacy.path + '/reconcile', { pending });
    assert.equal(await db.scimResource.count({ where: { id: old.id } }), 0);
    await admin('POST', legacy.path + '/reconcile', { pending }, 409);
  } finally {
    await db.$disconnect();
  }
  const paused = await target('scim-paused', (await cmdb()).config);
  await enable(paused);
  await scim(paused, 'Users', 'POST', create('lost-response'), 502);
  const t = await target('scim-browser', a.config);
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.goto(origin + '/target-systems');
  const modal = page.getByRole('dialog');
  await page
    .getByRole('row')
    .filter({ hasText: 'scim-fleet' })
    .getByRole('button', { name: 'SCIM' })
    .click();
  const scope = modal.getByRole('combobox');
  await scope.selectOption(dirs[0].scope);
  await modal.getByText('Rotate password').waitFor();
  await modal.getByLabel('SCIM enabled').uncheck();
  page.once('dialog', (d) => d.dismiss());
  await scope.selectOption(dirs[1].scope);
  assert.equal(await scope.inputValue(), dirs[0].scope);
  assert(!(await modal.getByLabel('SCIM enabled').isChecked()));
  await modal.getByRole('button', { name: 'Close' }).click();
  await page
    .getByRole('row')
    .filter({ hasText: 'scim-paused' })
    .getByRole('button', { name: 'SCIM' })
    .click();
  const confirm = modal.getByRole('button', { name: 'Confirm reconciliation' });
  await confirm.waitFor();
  assert(await confirm.isEnabled());
  await modal.getByLabel('Read only').check();
  assert(await confirm.isDisabled());
  await modal.getByLabel('Read only').uncheck();
  await modal.getByRole('button', { name: 'Close' }).click();
  await page
    .getByRole('row')
    .filter({ hasText: 'scim-fleet' })
    .getByRole('button', { name: 'Edit' })
    .click();
  await page.locator('#config-groupMappingEnabled').check();
  assert.equal(
    await page.locator('#config-groupMappingTarget').inputValue(),
    'posix',
  );
  const updated = page.waitForResponse(
    (res) =>
      res.url().endsWith('/target-systems/' + fleet.id) &&
      res.request().method() === 'PATCH',
  );
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  assert.equal((await updated).status(), 200);
  assert.equal(
    (await admin('GET', '/' + fleet.id)).config.groupMappingTarget,
    'posix',
  );
  await page.reload();
  await page
    .getByRole('row')
    .filter({ hasText: 'scim-consultant' })
    .getByRole('button', { name: 'SCIM' })
    .click();
  const cp = page.getByRole('dialog');
  await cp.getByText('Request reset by email').waitFor();
  assert(await cp.getByLabel('user.disable').isDisabled());
  assert(await cp.getByLabel('user.resetPassword').isChecked());
  await cp.getByRole('button', { name: 'Close' }).click();
  const cpRow = page.getByRole('row').filter({ hasText: 'scim-consultant' });
  await cpRow.getByRole('button', { name: 'Edit' }).click();
  assert(await page.locator('#config-directoryEnabled').isChecked());
  assert(await page.locator('#config-scimDeleteEnabled').isChecked());
  assert.equal(
    await page.locator('#config-userChangePasswordContentType').inputValue(),
    'form',
  );
  const size = page.locator('#config-userListPageSize');
  await size.fill('501');
  const save = page.getByRole('button', { name: 'Update', exact: true });
  await save.click();
  await page.getByText('Enter an integer from 1 to 500').waitFor();
  await size.fill('100');
  await page.locator('#config-scimDeleteEnabled').uncheck();
  await save.click();
  await page.getByText('Updated successfully').waitFor();
  await cpRow.getByRole('button', { name: 'Test', exact: true }).click();
  await page.getByText(/Directory verified: 503 users, 6 page/).waitFor();
  await cpRow.getByRole('button', { name: 'SCIM' }).click();
  await cp.getByText('Requires userDeletePath and scimDeleteEnabled').waitFor();
  assert(await cp.getByLabel('user.delete').isDisabled());
  await cp.getByRole('button', { name: 'Close' }).click();
  const button = page
    .getByRole('row')
    .filter({ hasText: 'scim-browser' })
    .getByRole('button', { name: 'SCIM' });
  await button.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Copy Base URL' }).click();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    t.baseUrl,
  );
  await dialog.getByText('Generate password').click();
  await dialog.getByRole('button', { name: 'Show password' }).click();
  assert.equal(
    await dialog
      .getByLabel('Password (shown once)', { exact: true })
      .getAttribute('type'),
    'text',
  );
  await dialog.getByRole('button', { name: 'Hide password' }).click();
  const key = await dialog
    .getByLabel('Password (shown once)', { exact: true })
    .inputValue();
  await dialog.getByLabel('SCIM enabled').check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByText('Saved').waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await button.click();
  await dialog.getByText('Rotate password').waitFor();
  assert(await dialog.getByLabel('SCIM enabled').isChecked());
  assert.equal(
    await dialog.getByLabel('Password (shown once)', { exact: true }).count(),
    0,
  );
  await dialog.getByLabel('Read only').uncheck();
  await dialog.getByLabel('user.active').check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByText('Saved').waitFor();
  assert.deepEqual((await admin('GET', t.path)).allowed, ['user.active']);
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 850 });
    const box = await dialog.boundingBox();
    assert(
      box &&
        box.width > 200 &&
        box.height > 100 &&
        box.x >= 0 &&
        box.x + box.width <= width,
    );
    await dialog.screenshot({ path: join(tmp, 'scim-' + width + '.png') });
  }
  t.auth = 'Basic ' + Buffer.from(t.username + ':' + key).toString('base64');
  await scim(t, 'Users');
  await updateScim(t.path, { enabled: true, readOnly: true });
  await dialog.getByLabel('Read only').check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await dialog.getByText(/Latest settings reloaded/).waitFor();
  assert.equal(await dialog.getByText('Saved').count(), 0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await updateScim(t.path, { enabled: false, readOnly: true });
  await scim(t, 'Users', 'GET', undefined, 401);
  await stop();
  const sink = readFileSync(logs, 'utf8');
  for (const output of [stdout, sink]) {
    assert(
      output.includes('scim.completed') && output.includes('scim.request'),
    );
    for (const event of [
      'consultant.directory.completed',
      'consultant.directory.failure',
      'consultant.directory.page',
      'consultant.user.verification.failure',
    ])
      assert(output.includes(event), event);
    for (const value of [
      ...sensitive,
      payload.password,
      payload.userName,
      key,
      t.auth,
      A.auth,
    ])
      assert(!output.includes(value), 'Unexpected sensitive log field');
  }
  console.log('PASS Chrome UI, SCIM readback, stdout and file redaction');
}

try {
  console.log('SCIM test artifacts: ' + tmp);
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      env.HTTP_TLS_KEY_PATH,
      '-out',
      env.HTTP_TLS_CERT_PATH,
    ],
    { stdio: 'ignore' },
  );
  if (postgres) {
    const password = secret();
    container = execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-d',
        '-e',
        'POSTGRES_PASSWORD',
        '-p',
        '127.0.0.1::5432',
        'postgres:17-alpine',
      ],
      { env: { ...process.env, POSTGRES_PASSWORD: password } },
    )
      .toString()
      .trim();
    const port = execFileSync('docker', ['port', container, '5432/tcp'])
      .toString()
      .trim()
      .split(':')
      .pop();
    env.DATABASE_URL =
      'postgresql://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
    for (let i = 0; i < 40; i++) {
      try {
        execFileSync(
          'docker',
          [
            'exec',
            container,
            'pg_isready',
            '-h',
            '127.0.0.1',
            '-U',
            'postgres',
          ],
          { stdio: 'ignore' },
        );
        break;
      } catch {
        await delay(500);
      }
    }
    execFileSync('docker', [
      'exec',
      container,
      'psql',
      '-U',
      'postgres',
      '-c',
      'CREATE ROLE scim_reader LOGIN',
    ]);
  }
  const args = ['--schema', schema];
  execFileSync(prisma, ['generate', ...args], { env, stdio: 'inherit' });
  assert.equal(provider(), env.DATABASE_PROVIDER);
  execFileSync(
    prisma,
    [
      ...(postgres ? ['migrate', 'deploy'] : ['db', 'push', '--skip-generate']),
      ...args,
    ],
    { env, stdio: 'inherit' },
  );
  if (postgres)
    execFileSync('docker', [
      'exec',
      container,
      'psql',
      '-U',
      'postgres',
      '-c',
      `CREATE TABLE reports (id int);
       CREATE TABLE people (id serial PRIMARY KEY, uname text UNIQUE, enabled boolean, label text);
       CREATE TABLE teams (id serial PRIMARY KEY,title text UNIQUE);
       CREATE TABLE team_links (person int REFERENCES people,team int REFERENCES teams,PRIMARY KEY(person,team));
       CREATE TABLE batch AS SELECT id,'login'||id AS uname,true as enabled FROM generate_series(1,503) id`,
    ]);
  execFileSync('npm', ['run', 'build'], { env, stdio: 'inherit' });
  execFileSync('npm', ['--prefix', 'ui', 'run', 'build'], {
    env,
    stdio: 'inherit',
  });
  const chrome = await chromium.launch({
    executablePath: '/usr/bin/google-chrome',
  });
  browser = await chrome.newContext({ ignoreHTTPSErrors: true });
  await browser.grantPermissions(['clipboard-read', 'clipboard-write'], {
    origin,
  });
  api = browser.request;
  await start();
  await exercise();
} finally {
  await stop();
  await browser?.browser()?.close();
  for (const server of servers) server.close();
  if (container) execFileSync('docker', ['stop', container]);
  if (previous !== provider()) {
    execFileSync(
      prisma,
      [
        'generate',
        '--schema',
        'prisma/schema.' + (previous === 'sqlite' ? 'sqlite.' : '') + 'prisma',
      ],
      { stdio: 'inherit' },
    );
    assert.equal(provider(), previous);
  }
}
