#!/usr/bin/env bash
# Pull the latest main and restart the service. Usage: sudo bash deploy/ubuntu/redeploy.sh
# server.js uses only Node built-ins, so there is no npm install step.
set -euo pipefail
[[ "${EUID}" -eq 0 ]] || { echo "Run as root: sudo bash deploy/ubuntu/redeploy.sh" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/site.env.sh"
cd "${APP_ROOT}"

echo "==> Pull"
sudo -u "${APP_USER}" git -C "${APP_ROOT}" pull --ff-only
sudo -u "${APP_USER}" git -C "${APP_ROOT}" log -1 --oneline
node --check server.js

echo "==> Database backup"
BACKUP_DIR="/var/backups/manage-uniqbd"
install -d -o root -g root -m 700 "${BACKUP_DIR}"
TMP="$(mktemp /tmp/manage-uniqbd-dump.XXXXXX)"
chown "${APP_USER}:${APP_USER}" "${TMP}"
chmod 600 "${TMP}"
if sudo -u "${APP_USER}" bash -c 'set -a; source .env; set +a; PGPASSWORD="$PGPASSWORD" pg_dump -h "${PGHOST:-127.0.0.1}" -p "${PGPORT:-5432}" -U "${PGUSER:-ffapp}" -d "${PGDATABASE:-ff_uniqbd}" --format=custom --file="$0"' "${TMP}" && [[ -s "${TMP}" ]]; then
  DUMP="${BACKUP_DIR}/manage-uniqbd-$(date -u +%Y%m%d%H%M%S).dump"
  mv "${TMP}" "${DUMP}"
  chown root:root "${DUMP}"
  echo "Backup ${DUMP}"
  mapfile -t OLD < <(ls -1t "${BACKUP_DIR}"/manage-uniqbd-*.dump 2>/dev/null || true)
  [[ "${#OLD[@]}" -le 7 ]] || rm -f "${OLD[@]:7}"
else
  rm -f "${TMP}"
  echo "Database backup failed; not restarting." >&2
  exit 1
fi

echo "==> Restart"
install -m 644 "${SCRIPT_DIR}/${SERVICE}.service" "/etc/systemd/system/${SERVICE}.service"
systemctl daemon-reload
systemctl enable "${SERVICE}"
systemctl restart "${SERVICE}"
sleep 3
systemctl is-active "${SERVICE}"
curl -sS -o /dev/null -w "local: %{http_code}\n" "http://127.0.0.1:${PORT}/"
curl -sS -o /dev/null -w "https://${DOMAIN}: %{http_code}\n" "https://${DOMAIN}/" || true
echo "==> Redeploy complete"
