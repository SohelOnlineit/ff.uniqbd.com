#!/usr/bin/env bash
# Get the Let's Encrypt certificate with certbot (webroot) and switch nginx to HTTPS.
# DNS for the domain must already point at this server.
set -euo pipefail
[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo bash deploy/ubuntu/enable-tls.sh" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/site.env.sh"
command -v certbot >/dev/null || { echo "certbot missing: sudo apt-get install -y certbot" >&2; exit 1; }

install -d -m 755 "${ACME_ROOT}"
certbot certonly --webroot -w "${ACME_ROOT}" -d "${DOMAIN}" \
  --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring \
  --deploy-hook "${NGINX_BIN} -s reload"

CONF="${NGINX_VHOST_DIR}/${DOMAIN}.conf"
cp -a "${CONF}" "/root/${DOMAIN}.conf.bak" 2>/dev/null || true
install -m 644 "${SCRIPT_DIR}/nginx-${DOMAIN}.conf" "${CONF}"
if ! "${NGINX_BIN}" -t; then
  echo "nginx test failed; putting the old file back" >&2
  cp -a "/root/${DOMAIN}.conf.bak" "${CONF}"
  exit 1
fi
"${NGINX_BIN}" -s reload
echo "==> TLS enabled for ${DOMAIN}"
