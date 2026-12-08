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
`TODO_PASSWORD` (login password; if empty there is no login).
Data lives in the `todo-data` volume (SQLite at `/data/todo.db`).

Login is a single shared password (`TODO_PASSWORD`); sessions last 30 days, changing the password logs everyone out,
and 5 wrong attempts lock out an IP for 15 minutes. Use HTTPS (e.g. a reverse proxy) when exposing it to the internet,
since the password is sent in the clear over plain HTTP.
