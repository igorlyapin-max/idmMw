const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { mode, retries, timeout, log, endpoint, main } = require('./build-dependencies.cjs');

const binaries = { 'libquery_engine.so.node': 'libquery-engine', 'schema-engine': 'schema-engine' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const limit = 64 * 1024 * 1024;

function identity(lock, arch = process.arch) {
  const version = name => lock.packages['node_modules/' + name]?.version;
  const prisma = version('prisma');
  const revision = version('@prisma/engines-version')?.match(/\.([a-f0-9]{40})$/)?.[1];
  if (!revision || !prisma || ['@prisma/engines', '@prisma/client'].some(name => version(name) !== prisma))
    throw Error('Inconsistent Prisma versions or missing engines revision in package-lock.json');
  const target = { x64: 'debian-openssl-3.0.x', arm64: 'linux-arm64-openssl-3.0.x' }[arch];
  if (!target || process.platform !== 'linux') throw Error('Expected Linux Bookworm amd64 or arm64');
  return { prisma, revision, target };
}

function download(url, dest, token) {
  const file = path.basename(dest);
  const args = ['--disable', '--silent', '--proto', '=https', '--max-time', timeout,
    '--max-filesize', String(file.endsWith('.sha256') ? 4096 : limit),
    '--output', dest, '--write-out', '%{http_code} %{size_download} %{http_connect} %{time_namelookup} %{time_appconnect}'];
  if (token) args.push('--header', '@-');
  const errors = { 5: 'proxy DNS', 6: 'DNS', 7: 'connect', 18: 'partial transfer', 28: 'timeout',
    35: 'TLS handshake', 52: 'empty reply', 55: 'send', 56: 'connection reset', 60: 'TLS certificate', 77: 'CA bundle' };
  for (let attempt = 1; ; attempt++) {
    const start = Date.now();
    const result = spawnSync('curl', [...args, url], {
      encoding: 'utf8', input: token ? 'Authorization: Bearer ' + token + '\n' : '',
    });
    const [http, bytes, proxy, dns, tls] = (result.stdout || '').split(' ');
    const proxyFailed = Number(proxy) >= 400;
    const status = proxyFailed ? proxy : http;
    const code = proxyFailed ? 0 : result.status;
    const reason = code === 0 ? 'HTTP ' + status : errors[code] || 'curl exit ' + code;
    log('Prisma GET ' + file + ' attempt=' + attempt + ' elapsedMs=' + (Date.now() - start) +
      ' bytes=' + (bytes || 0) + ' dnsSec=' + dns + ' tlsReadySec=' + tls + (proxyFailed ? ' proxy ' : ' ') + reason);
    if (code === 0 && status === '200') return;
    const transient = code === 0 ? /^(408|429|5\d\d)$/.test(status) : [5, 6, 7, 18, 28, 52, 55, 56].includes(code);
    if (!transient || attempt > retries) throw Error('Prisma ' + file + ': ' + reason);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 * 2 ** (attempt - 1));
  }
}

function read(dir, name, max) {
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > max) throw Error('Missing or invalid Prisma input: ' + name);
  return fs.readFileSync(file);
}

function prepare(id, dir, cache) {
  const local = mode === 'local-engines';
  const prefix = 'all_commits/' + id.revision + '/' + id.target + '/';
  let token, base;
  const manifest = { ...id, hashes: {} };
  if (local) {
    const raw = read(dir, 'manifest.json', 4096);
    if (sha(raw) !== process.env.PRISMA_BUNDLE_SHA256) throw Error('PRISMA_BUNDLE_SHA256 mismatch');
    const supplied = JSON.parse(raw);
    if (Object.keys(id).some(key => supplied[key] !== id[key]))
      throw Error('Prisma bundle version, revision or target mismatch; regenerate from package-lock.json');
  } else {
    base = endpoint('PRISMA_ENGINES_MIRROR', 'https://binaries.prisma.sh/');
    const secret = process.env.PRISMA_TOKEN_FILE || '/run/secrets/prisma_token';
    if (fs.existsSync(secret)) {
      if (!process.env.PRISMA_ENGINES_MIRROR || /(^|\.)prisma\.sh\.?$/i.test(new URL(base).hostname))
        throw Error('Prisma bearer token requires an explicit private PRISMA_ENGINES_MIRROR');
      token = fs.readFileSync(secret, 'utf8').trim();
      if (!/^[a-zA-Z0-9._~+/=-]+$/.test(token)) throw Error('Invalid Prisma bearer token');
    }
    fs.mkdirSync(dir, { recursive: true });
    log('Prisma mirror=' + new URL(base).host);
  }
  log('Prisma mode=' + mode + ' version=' + id.prisma + ' path=' + prefix);
  fs.mkdirSync(cache, { recursive: true });
  for (const [name, cacheName] of Object.entries(binaries)) {
    if (!local) {
      for (const suffix of ['.gz.sha256', '.sha256', '.gz']) {
        download(base + prefix + name + suffix, path.join(dir, name + suffix), token);
      }
    }
    const verify = (file, bytes) => {
      const digest = sha(bytes);
      const expected = read(dir, file + '.sha256', 4096).toString().match(/^([a-f0-9]{64})(?:\s|$)/)?.[1];
      if (digest !== expected) throw Error('SHA-256 mismatch: ' + file);
      manifest.hashes[file] = digest;
    };
    const archive = read(dir, name + '.gz', limit);
    verify(name + '.gz', archive);
    const binary = gunzipSync(archive, { maxOutputLength: limit });
    verify(name, binary);
    const dest = path.join(cache, cacheName);
    fs.writeFileSync(dest, binary, { mode: 0o755 });
    fs.writeFileSync(dest + '.sha256', manifest.hashes[name]);
    fs.writeFileSync(dest + '.gz.sha256', manifest.hashes[name + '.gz']);
    log('Prisma verified ' + name + ' bytes=' + binary.length);
  }
  const data = JSON.stringify(manifest) + '\n';
  if (local && sha(data) !== process.env.PRISMA_BUNDLE_SHA256) throw Error('Prisma bundle content mismatch');
  if (!local) fs.writeFileSync(path.join(dir, 'manifest.json'), data);
  log('PRISMA_BUNDLE_SHA256=' + sha(data));
}

function verifyInstalled(id, cache, generated) {
  const query = 'libquery_engine-' + id.target + '.so.node';
  const files = {
    ['@prisma/engines/' + query]: 'libquery-engine',
    ['@prisma/engines/schema-engine-' + id.target]: 'schema-engine',
  };
  if (generated) files['.prisma/client/' + query] = 'libquery-engine';
  for (const [file, name] of Object.entries(files)) {
    if (sha(read('node_modules', file, limit)) !== read(cache, name + '.sha256', 64).toString())
      throw Error('Installed engine mismatch: ' + file);
  }
  log('Prisma installed engines verified');
}

if (require.main === module) main(() => {
  const id = identity(JSON.parse(fs.readFileSync('package-lock.json')));
  const cache = path.join(os.homedir(), '.cache/prisma/master', id.revision, id.target);
  const action = process.argv[2];
  if (action === 'verify' || action === 'generated') return verifyInstalled(id, cache, action === 'generated');
  prepare(id, mode === 'local-engines' ? 'build-inputs/prisma' : (process.argv[2] || '/opt/engines'), cache);
});
module.exports = { identity, prepare, download };
