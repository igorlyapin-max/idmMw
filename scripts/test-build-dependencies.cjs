const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { gzipSync } = require('node:zlib');
const https = require('node:https');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { identity } = require('./prisma-engines.cjs');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const lock = require('../package-lock.json');
const id = identity(lock);
const run = promisify(execFile);

test('lockfile version and target must match', () => {
  assert.throws(() => identity(lock, 'other'), /Expected Linux/);
  assert.throws(() => identity({ packages: {} }), /Inconsistent/);
  assert.equal(identity(lock, 'arm64').target, 'linux-arm64-openssl-3.0.x');
});

test('corporate HTTPS mirror, integrity, retry policy and portable cache', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'idmmw-deps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cert = path.join(root, 'ca.crt');
  const key = path.join(root, 'test.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    { stdio: 'ignore' });
  const secret = 'fixture-only-' + process.pid;
  const files = {};
  for (const name of ['libquery_engine.so.node', 'schema-engine']) {
    files[name + '.gz'] = gzipSync(name);
    files[name + '.gz.sha256'] = digest(files[name + '.gz']) + '  ./' + name + '.gz';
    files[name + '.sha256'] = digest(name);
  }
  let fault = 'abort';
  const seen = [];
  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(key) }, (req, res) => {
    seen.push(req.url);
    if (req.headers.authorization !== 'Bearer ' + secret) return res.writeHead(401).end();
    if (fault === 'abort') {
      fault = null;
      return req.socket.destroy();
    }
    if (fault === 'redirect') return res.writeHead(302, { location: 'https://binaries.prisma.sh/' }).end();
    if (fault === 'denied') return res.writeHead(403).end();
    const body = files[path.basename(req.url)];
    if (!body) return res.writeHead(404).end();
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = 'https://127.0.0.1:' + server.address().port + '/mirror/';
  const env = {
    PATH: process.env.PATH, HOME: root, CURL_CA_BUNDLE: cert, NODE_EXTRA_CA_CERTS: cert,
    PRISMA_TOKEN_FILE: path.join(root, 'token'), BUILD_DOWNLOAD_RETRIES: '1',
    BUILD_DOWNLOAD_TIMEOUT_SECONDS: '5', BUILD_DEPENDENCY_MODE: 'corporate',
    PRISMA_ENGINES_MIRROR: base,
  };
  fs.writeFileSync(env.PRISMA_TOKEN_FILE, secret);
  fs.copyFileSync(path.join(__dirname, '../package-lock.json'), path.join(root, 'package-lock.json'));
  const bundle = path.join(root, 'build-inputs/prisma');
  const prepare = overrides => run(process.execPath, [path.join(__dirname, 'prisma-engines.cjs'), bundle],
    { cwd: root, env: { ...env, ...overrides } });
  const output = await prepare();
  assert.ok(!output.stderr.includes(secret));
  assert.match(output.stderr, /attempt=2/);
  assert.equal(seen.length, 7);
  assert.ok(seen.every(url => url.startsWith('/mirror/all_commits/' + id.revision + '/' + id.target + '/')));
  const manifest = fs.readFileSync(path.join(bundle, 'manifest.json'));
  const local = { BUILD_DEPENDENCY_MODE: 'local-engines', PRISMA_BUNDLE_SHA256: digest(manifest) };
  await prepare(local);
  await assert.rejects(prepare({ ...local, PRISMA_BUNDLE_SHA256: '' }), /PRISMA_BUNDLE_SHA256/);
  const wrong = JSON.stringify({ ...JSON.parse(manifest), prisma: 'wrong' });
  fs.writeFileSync(path.join(bundle, 'manifest.json'), wrong);
  await assert.rejects(prepare({ ...local, PRISMA_BUNDLE_SHA256: digest(wrong) }), /version, revision or target/);
  fs.writeFileSync(path.join(bundle, 'manifest.json'), manifest);
  fs.appendFileSync(path.join(bundle, 'schema-engine.gz'), 'bad');
  await assert.rejects(prepare(local), /SHA-256 mismatch: schema-engine.gz/);
  await assert.rejects(prepare({ PRISMA_ENGINES_MIRROR: '' }), /requires an HTTPS URL/);
  await assert.rejects(prepare({ BUILD_DEPENDENCY_MODE: 'public', PRISMA_ENGINES_MIRROR: '' }), /explicit private/);
  await assert.rejects(prepare({ BUILD_DEPENDENCY_MODE: 'public', PRISMA_ENGINES_MIRROR: 'https://binaries.prisma.sh/' }), /explicit private/);
  await assert.rejects(prepare({ PRISMA_ENGINES_MIRROR: 'https://binaries.prisma.sh' }), /internal mirror/);
  await assert.rejects(prepare({ PRISMA_ENGINES_MIRROR: 'https://user:fake@example.org' }), /without credentials/);
  await assert.rejects(prepare({ BUILD_DOWNLOAD_RETRIES: '4' }), /BUILD_DOWNLOAD_RETRIES/);
  await assert.rejects(prepare({ CURL_CA_BUNDLE: '' }), err => /TLS certificate/.test(err.stderr) && !err.stderr.includes('attempt=2'));
  assert.equal(seen.length, 7);
  fault = 'denied';
  await assert.rejects(prepare(), /HTTP 403/);
  fault = 'redirect';
  await assert.rejects(prepare(), /HTTP 302/);
  assert.equal(seen.length, 9);
  fault = null;
  files['libquery_engine.so.node.sha256'] = '0'.repeat(64);
  await assert.rejects(prepare(), /SHA-256 mismatch: libquery_engine.so.node/);
  assert.equal(seen.length, 12);

  // A real npm ci must replace registry.npmjs.org in a locked tarball URL, preserving the mirror path.
  const npm = path.join(root, 'npm');
  fs.mkdirSync(path.join(npm, 'package'), { recursive: true });
  fs.writeFileSync(path.join(npm, 'package/package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  files['fixture.tgz'] = execFileSync('tar', ['-czf', '-', 'package'], { cwd: npm });
  fs.writeFileSync(path.join(npm, 'package.json'), JSON.stringify({ dependencies: { fixture: '1.0.0' } }));
  fs.writeFileSync(path.join(npm, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { fixture: '1.0.0' } },
    'node_modules/fixture': { version: '1.0.0', resolved: 'https://registry.npmjs.org/fixture/-/fixture.tgz',
      integrity: 'sha512-' + createHash('sha512').update(files['fixture.tgz']).digest('base64') },
  } }));
  const npmrc = path.join(root, 'npmrc');
  fs.writeFileSync(npmrc, base.slice(6) + ':_authToken=' + secret);
  const install = overrides => run(process.execPath, [path.join(__dirname, 'build-dependencies.cjs')],
    { cwd: npm, env: { ...env, NPM_CONFIG_REGISTRY: base, NPMRC_FILE: npmrc, ...overrides } });
  await assert.rejects(install({ NPM_CONFIG_REGISTRY: '' }), /NPM_CONFIG_REGISTRY/);
  const npmResult = await install();
  assert.ok(!npmResult.stderr.includes(secret));
  assert.equal(seen.at(-1), '/mirror/fixture/-/fixture.tgz');
  assert.ok(fs.existsSync(path.join(npm, 'node_modules/fixture/package.json')));
  fs.writeFileSync(npmrc, 'registry=https://registry.npmjs.org/');
  await assert.rejects(install(), /registry-scoped/);
  await new Promise(resolve => server.close(resolve));
  await assert.rejects(prepare(), err => /attempt=2.*connect/.test(err.stderr));
});
