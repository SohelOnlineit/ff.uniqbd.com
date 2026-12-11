#!/usr/bin/env bash
# First-time setup (safe to run again): system user, folder rights, systemd unit,
# HTTP-only nginx site. Does not touch amarpin.com, pay.uniqbd.com or the database.
set -euo pipefail
[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo bash deploy/ubuntu/install.sh" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/site.env.sh"

if ss -ltn "sport = :${PORT}" | grep -q LISTEN && ! systemctl is-active --quiet "${SERVICE}"; then
  echo "Port ${PORT} is already used by something else:" >&2
  ss -ltnp "sport = :${PORT}" >&2
  exit 1
fi
command -v psql >/dev/null && command -v pg_dump >/dev/null || { echo "psql/pg_dump missing" >&2; exit 1; }
[[ -f "${APP_ROOT}/.env" ]] || { echo "Create ${APP_ROOT}/.env first (see .env.example)" >&2; exit 1; }

echo "==> User ${APP_USER}"
id -u "${APP_USER}" >/dev/null 2>&1 || useradd --system --home-dir "${APP_ROOT}" --shell /usr/sbin/nologin "${APP_USER}"

echo "==> Folder rights"
install -d -o "${APP_USER}" -g "${APP_USER}" -m 750 "${APP_ROOT}/data" "${APP_ROOT}/data/backups"
chown -R "${APP_USER}:${APP_USER}" "${APP_ROOT}"
chmod 750 "${APP_ROOT}"
chmod 600 "${APP_ROOT}/.env"
# nginx does not read files from here (it only proxies), so no group access is needed.

echo "==> systemd"
install -m 644 "${SCRIPT_DIR}/${SERVICE}.service" "/etc/systemd/system/${SERVICE}.service"
systemctl daemon-reload
systemctl enable "${SERVICE}"
systemctl restart "${SERVICE}"

echo "==> nginx (HTTP only until enable-tls.sh)"
install -d -m 755 "${ACME_ROOT}"
CONF="${NGINX_VHOST_DIR}/${DOMAIN}.conf"
if [[ -f "${CONF}" ]] && grep -q "listen 443" "${CONF}"; then
  echo "    ${CONF} already has TLS; left as is"
else
  install -m 644 "${SCRIPT_DIR}/nginx-${DOMAIN}.http.conf" "${CONF}"
fi
"${NGINX_BIN}" -t
"${NGINX_BIN}" -s reload

sleep 3
systemctl --no-pager --lines=15 status "${SERVICE}" || true
curl -sS -o /dev/null -w "local http ${PORT}: %{http_code}\n" "http://127.0.0.1:${PORT}/" || true
echo "==> Install complete"
