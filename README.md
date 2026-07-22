# uptime-kuma-autoconf

[Uptime Kuma](https://github.com/louislam/uptime-kuma) with its admin user, Discord notifier and monitors auto-provisioned from env vars on first boot (idempotent).

## Bootstrap

```sh
cp .env.example .env   # then edit it (admin password, monitors, Discord webhook)
docker compose up -d
```

Open http://localhost:3010.
