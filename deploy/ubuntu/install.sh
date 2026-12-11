#!/usr/bin/env bash
# First-time setup (safe to run again): system user, folder rights, systemd unit,
# nginx proxy snippet. Does not touch amarpin.com, pay.uniqbd.com or the database.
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

echo "==> nginx snippet"
# Site file keeps aaPanel's certificate paths; PHP/static rules are replaced by the proxy.
install -d -m 755 /www/server/panel/vhost/nginx/manage-uniqbd
install -m 644 "${SCRIPT_DIR}/nginx-${DOMAIN}.snippet.conf" /www/server/panel/vhost/nginx/manage-uniqbd/proxy.conf
SITE_CONF="${NGINX_VHOST_DIR}/${DOMAIN}.conf"
[[ -f "${SITE_CONF}" ]] || { echo "Add the site ${DOMAIN} with SSL in aaPanel first" >&2; exit 1; }
[[ -f "/root/${DOMAIN}.conf.aapanel" ]] || cp -a "${SITE_CONF}" "/root/${DOMAIN}.conf.aapanel"
cp -a "${SITE_CONF}" "/root/${DOMAIN}.conf.bak"
install -m 644 "${SCRIPT_DIR}/aapanel-site.conf" "${SITE_CONF}"
if ! "${NGINX_BIN}" -t; then
  echo "nginx test failed; putting the old site file back" >&2
  cp -a "/root/${DOMAIN}.conf.bak" "${SITE_CONF}"
  exit 1
fi
"${NGINX_BIN}" -s reload

sleep 3
systemctl --no-pager --lines=15 status "${SERVICE}" || true
curl -sS -o /dev/null -w "local http ${PORT}: %{http_code}\n" "http://127.0.0.1:${PORT}/" || true
echo "==> Install complete"
