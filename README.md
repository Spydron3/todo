# Todo

Self-hosted, mobile-friendly todo list in a single small Docker container.
Tasks can repeat (daily, weekdays, weekly, monthly), and a stats tab shows how often tasks were completed.

## Run

```sh
curl -O https://raw.githubusercontent.com/Spydron3/todo/main/docker-compose.yml
docker compose up -d
```

Open http://localhost:3000. The image (`ghcr.io/spydron3/todo`, amd64/arm64/armv7) is pulled automatically;
if it can't be pulled, run from a clone with `docker compose up -d --build` to build it locally.

Options (environment or `.env`): `TODO_PORT` (default 3000), `TZ` (default UTC, e.g. `Europe/Berlin`).
Data lives in the `todo-data` volume (SQLite at `/data/todo.db`).

There is no authentication: keep it on your LAN or behind a reverse proxy that adds auth.
