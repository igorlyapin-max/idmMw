# Customer CA build context

Place customer CA certificates here only on the controlled build host when the
Docker build must trust an internal registry, package mirror, npm proxy, PAM, DB
or integration endpoint.

Accepted file suffixes are `.crt` and `.pem`. Real certificate files in this
directory are ignored by Git. Only public CA certificates in PEM format are
accepted, one or more per file directly in this directory. Never put private
keys here. Docker validates them before installing dependencies, then copies
only the resulting public bundle into the runtime stage.

Set `CUSTOMER_CA_REQUIRED=true` for release builds that must fail when no
customer CA file is present.
