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

Options (environment or `.env`): `TODO_PORT` (default 3000), `TZ` (default UTC, e.g. `Europe/Berlin`).
Data lives in the `todo-data` volume (SQLite at `/data/todo.db`).

There is no authentication: keep it on your LAN or behind a reverse proxy that adds auth.
