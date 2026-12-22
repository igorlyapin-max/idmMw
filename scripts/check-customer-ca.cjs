const { X509Certificate } = require('node:crypto');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');

const directory = process.argv[2];
const files = readdirSync(directory).filter(name => /\.(crt|pem)$/.test(name)).sort();
if (process.env.CUSTOMER_CA_REQUIRED === 'true' && !files.length) {
  throw new Error('CUSTOMER_CA_REQUIRED=true but no certs/customer-ca/*.crt or *.pem was provided');
}

// Emit only parsed public certificates. A PEM key, placeholder or broken chain
// must not silently turn a required trust bundle into an empty one.
for (const file of files) {
  const pem = readFileSync(join(directory, file), 'utf8');
  const certificates = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
  const blocks = pem.match(certificates);
  if (!blocks || pem.replace(certificates, '').trim()) {
    throw new Error('Expected public PEM certificates only in certs/customer-ca');
  }
  for (const block of blocks) {
    const cert = new X509Certificate(block);
    if (!cert.ca) throw new Error('Expected a CA certificate in certs/customer-ca');
    console.log(cert.toString());
  }
}
