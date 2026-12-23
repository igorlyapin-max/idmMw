const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const env = process.env;
const mode = env.BUILD_DEPENDENCY_MODE || 'public';
const retries = env.BUILD_DOWNLOAD_RETRIES || '3';
const timeout = env.BUILD_DOWNLOAD_TIMEOUT_SECONDS || '180';

function validate() {
  if (!['public', 'corporate', 'local-engines'].includes(mode)) throw Error('Invalid BUILD_DEPENDENCY_MODE');
  if (!/^[0-3]$/.test(retries)) throw Error('BUILD_DOWNLOAD_RETRIES must be 0..3');
  if (!/^[1-9]\d{0,3}$/.test(timeout) || Number(timeout) > 1800)
    throw Error('BUILD_DOWNLOAD_TIMEOUT_SECONDS must be 1..1800');
}

function endpoint(name, fallback) {
  const value = env[name] || (mode === 'corporate' ? '' : fallback);
  if (!value || !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[a-z0-9._~/-]*)?$/i.test(value))
    throw Error(name + ' requires an HTTPS URL without credentials or query parameters');
  const url = new URL(value);
  if (mode === 'corporate' && /(^|\.)(npmjs\.(org|com)|prisma\.sh|debian\.org)\.?$/i.test(url.hostname))
    throw Error(name + ' must be an internal mirror in corporate mode');
  return url.href.replace(/\/?$/, '/');
}

function log(message) {
  console.error('[' + new Date().toISOString() + '] ' + message);
}

function install() {
  const registry = endpoint('NPM_CONFIG_REGISTRY', 'https://registry.npmjs.org/');
  const packages = Object.values(JSON.parse(fs.readFileSync('package-lock.json')).packages);
  if (packages.some(pkg => pkg.resolved && !pkg.resolved.startsWith('https://registry.npmjs.org/')))
    throw Error('Unexpected package-lock source; review registry replacement before installing');
  const npmrc = env.NPMRC_FILE || '/run/secrets/npmrc';
  if (fs.existsSync(npmrc)) {
    for (const line of fs.readFileSync(npmrc, 'utf8').split(/\r?\n/)) {
      if (line.trim() && !/^\/\/[^=\s]+:(_authToken|_auth|username|_password)=.+$/.test(line))
        throw Error('npmrc secret must contain only registry-scoped credentials');
    }
    env.NPM_CONFIG_USERCONFIG = npmrc;
  }
  Object.assign(env, {
    NPM_CONFIG_REGISTRY: registry,
    NPM_CONFIG_REPLACE_REGISTRY_HOST: 'always',
    NPM_CONFIG_FETCH_RETRIES: retries,
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT: '1000',
    NPM_CONFIG_FETCH_RETRY_FACTOR: '2',
    NPM_CONFIG_FETCH_TIMEOUT: String(Number(timeout) * 1000),
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FUND: 'false',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    SCARF_ANALYTICS: 'false',
    CHECKPOINT_DISABLE: '1',
    // Fail closed if a lifecycle script does not find the verified native cache.
    PRISMA_ENGINES_MIRROR: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost,' + (env.NO_PROXY || env.no_proxy || ''),
  });
  env.no_proxy = env.NO_PROXY;
  const prefix = path.resolve(process.execPath, '../..');
  if (fs.existsSync(path.join(prefix, 'include/node/node.h'))) {
    env.npm_config_build_from_source = 'true';
    env.npm_config_nodedir = prefix;
  } else {
    throw Error('Expected local Node headers for offline native compilation');
  }
  const started = Date.now();
  log('npm ci stage=' + path.basename(process.cwd()) + ' mode=' + mode + ' registry=' + new URL(registry).host +
    ' retries=' + retries + ' timeout=' + timeout + 's');
  const result = spawnSync('npm', ['ci', '--cache', '.npm', '--prefer-offline'], { stdio: 'inherit' });
  if (result.status !== 0) throw Error('npm ci failed; check npm registry DNS, CA, proxy, authorization and postinstall output');
  log('npm ci complete elapsedMs=' + (Date.now() - started));
}

function main(fn) {
  try {
    validate();
    fn();
  } catch (error) {
    log('Build dependency error: ' + error.message);
    process.exitCode = 1;
  }
}

function apt() {
  const sources = '/etc/apt/sources.list.d/debian.sources';
  if (fs.existsSync('/etc/apt/sources.list') ||
      fs.readdirSync('/etc/apt/sources.list.d').some(file => file !== 'debian.sources' && /\.(list|sources)$/.test(file)))
    throw Error('Unexpected additional APT sources');
  log('APT mode=' + mode + ' retries=' + retries + ' timeout=' + timeout + 's');
  if (mode !== 'corporate' && !env.DEBIAN_MIRROR && !env.DEBIAN_SECURITY_MIRROR) return;
  const mirrors = ['DEBIAN_MIRROR', 'DEBIAN_SECURITY_MIRROR'].map(name => endpoint(name).replace(/\/$/, ''));
  let index = 0;
  const updated = fs.readFileSync(sources, 'utf8').replace(/^URIs:.*$/gm, () => 'URIs: ' + mirrors[index++]);
  if (index !== 2) throw Error('Expected Debian and Debian security sources');
  fs.writeFileSync(sources, updated);
}

if (require.main === module) main(process.argv[2] === 'apt' ? apt : install);
module.exports = { mode, retries: Number(retries), timeout, log, endpoint, main, validate };
