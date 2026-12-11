# Todo

Self-hosted, mobile-friendly todo list in a single small Docker container.
Tasks can repeat (daily, weekdays, weekly, monthly), and a stats tab shows how often tasks were completed.

## Run

```sh
curl -O https://raw.githubusercontent.com/Spydron3/todo/main/docker-compose.yml
docker compose up -d
```

Open http://localhost:3000. The image (`ghcr.io/spydron3/todo`, amd64/arm64) is pulled automatically;
To build locally instead (from a clone):
`docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

**Portainer:** Stacks → Add stack → Web editor, paste `docker-compose.yml`, and set `TODO_PORT` / `TZ` under
"Environment variables" (see `sample.env`).

Options (environment or `.env`, see `sample.env`): `TODO_PORT` (default 3000), `TZ` (default UTC, e.g. `Europe/Vienna`),
`TODO_ADMIN_USER` / `TODO_PASSWORD` (first administrator, see Users below).
Data lives in the `todo-data` volume (SQLite at `/data/todo.db`).

The top of the page shows the weather (current, today's range and rain chance, next two days) from the public
[Open-Meteo](https://open-meteo.com) API. The server fetches and caches it for 10 minutes, so browsers never contact
Open-Meteo; only the coordinates are sent. Set `WEATHER_NAME`/`WEATHER_LAT`/`WEATHER_LON` for your location (default Vienna) or `WEATHER=off`.

## Users

Every user has their own tasks and statistics. On first start an administrator is created from `TODO_ADMIN_USER`
(default `admin`) and `TODO_PASSWORD`; if no password is set, a random one is printed in the container log.
Upgrading from the single-user version: existing tasks and statistics are adopted by that administrator.

Administrators add users, reset passwords and delete users in the **Account** tab; everyone can change their own
password there. Passwords are stored as scrypt hashes, sessions last 30 days and end when the password changes,
and 5 wrong attempts lock out an IP for 15 minutes. `TODO_PASSWORD` is only used on first start; if you lock yourself out,
start once with `TODO_ADMIN_RESET=true` and a new `TODO_PASSWORD`. Use HTTPS when exposing
it to the internet, since passwords are sent in the clear over plain HTTP.

### HTTPS

The app itself speaks plain HTTP. The compose file includes an optional [Caddy](https://caddyserver.com) proxy that
terminates TLS with automatic certificates:

```
TODO_DOMAIN=todo.example.com docker compose --profile https up -d
```

Ports 80 and 443 must reach the host and the domain's DNS must point to it (Let's Encrypt). With `localhost` or no
`TODO_DOMAIN`, Caddy uses a local self-signed certificate. In Portainer set `COMPOSE_PROFILES=https` and `TODO_DOMAIN`.
To avoid exposing plain HTTP, remove the `ports:` entry of the `todo` service. Already have a proxy (nginx, Traefik)?
Keep it and make sure it sends `X-Forwarded-Proto: https`.
