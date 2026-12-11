# manage.uniqbd.com on the Ubuntu VPS

- Code: `/var/www/manage.uniqbd.com` (git clone of this repo), owned by system user `uniqmanage`.
- Service: `manage-uniqbd` (systemd), Node on `127.0.0.1:3010`. AmarPin uses 3000/4000, AuGetway 3100/4100.
- Database: local PostgreSQL, role `ffapp`, database `ff_uniqbd`. server.js runs `psql`/`pg_dump`.
- nginx + TLS: aaPanel site `manage.uniqbd.com` with aaPanel's SSL. In its site file the default
  `location /` and PHP/static rules are replaced by
  `include /www/server/panel/vhost/nginx/manage-uniqbd/proxy.conf;`, which install.sh keeps in step with
  `nginx-manage.uniqbd.com.snippet.conf`. Saving the site's settings in aaPanel may rewrite the file.
- Logs: `journalctl -u manage-uniqbd`, `/www/wwwlogs/manage.uniqbd.com*.log`.

`.env` (mode 600, never in git) needs `NODE_ENV=production`, `PORT=3010`, `HOST=127.0.0.1`,
`PG*` and `AUTH_SECRET`. `AUTH_SECRET` encrypts stored account data: keep the old value when
moving an existing database, or that data can no longer be read.

First time: clone, write `.env`, create the database, then
`sudo bash deploy/ubuntu/install.sh`, then add the include line to the aaPanel site file.

Update: `sudo bash /var/www/manage.uniqbd.com/deploy/ubuntu/redeploy.sh` (pulls main, backs up the DB to
`/var/backups/manage-uniqbd`, restarts).
