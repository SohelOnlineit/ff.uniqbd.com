# manage.uniqbd.com on the Ubuntu VPS

- Code: `/var/www/manage.uniqbd.com` (git clone of this repo), owned by system user `uniqmanage`.
- Service: `manage-uniqbd` (systemd), Node on `127.0.0.1:3010`. AmarPin uses 3000/4000, AuGetway 3100/4100.
- Database: local PostgreSQL, role `ffapp`, database `ff_uniqbd`. server.js runs `psql`/`pg_dump`.
- nginx: aaPanel nginx, file `/www/server/panel/vhost/nginx/manage.uniqbd.com.conf` (not an aaPanel site).
- TLS: certbot webroot (`/var/www/letsencrypt`); renewal reloads aaPanel nginx.
- Logs: `journalctl -u manage-uniqbd`, `/www/wwwlogs/manage.uniqbd.com*.log`.

`.env` (mode 600, never in git) needs `NODE_ENV=production`, `PORT=3010`, `HOST=127.0.0.1`,
`PG*` and `AUTH_SECRET`. `AUTH_SECRET` encrypts stored account data: keep the old value when
moving an existing database, or that data can no longer be read.

First time: clone, write `.env`, create the database, then
`sudo bash deploy/ubuntu/install.sh` and, once DNS points here, `sudo bash deploy/ubuntu/enable-tls.sh`.

Update: `sudo bash /var/www/manage.uniqbd.com/deploy/ubuntu/redeploy.sh` (pulls main, backs up the DB to
`/var/backups/manage-uniqbd`, restarts).
