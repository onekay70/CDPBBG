# Cyber Dynasty PBBG

Requires Node.js 22.13+.

```sh
npm ci
npm start
```

The default URL is http://localhost:3000. Local mode creates `cyber.db` in `DATA_DIR` (the project directory by default). To use Turso Cloud, set `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` in the hosting environment or a private `.env` file. An existing database can be reused. The game creates missing tables and indexes at startup.

The import script is for a deliberate one-time import into a fresh database. Keep the SQL dump outside Git and pass its path explicitly with `node import-turso.mjs /path/to/private-dump.sql`. Backups and migration dumps contain account data.

## Admin CLI

```sh
node server.js admin grant <name>
node server.js admin revoke <name>
node server.js reset-password <name> <new-password>
node server.js unban <name>
node server.js stats
```

The player must register before an admin role can be granted. The Admin tab then appears in the game.

## Backup and restore

Local SQLite: run `node server.js backup` or use **Backup now** in Admin. The server also takes snapshots every `BACKUP_HOURS` hours (default 6, set to 0 to disable). The newest `BACKUP_KEEP` snapshots (default 14) live in `DATA_DIR/backups`. Keep a copy outside that directory for disaster recovery.

To restore locally, stop the game, preserve the current database and its `-wal` and `-shm` files separately, replace the database with a copy of the chosen snapshot, then restart. The restored file must not be paired with the old database's sidecar files. Use a test data directory to check a restore before replacing a live database.

Turso Cloud: use its backup and recovery tools for the target database. Local snapshot commands are available only for SQLite file URLs.

## Deployment

Use one game-server instance initially. The database transaction now covers both reads and writes for an action, but throttling and scheduler coordination have not been validated across replicas.

- Behind a trusted TLS proxy, use `TRUST_PROXY=1 FORCE_HTTPS=1` and keep the origin accessible only from the proxy.
- For direct TLS, set `TLS_CERT`, `TLS_KEY` and `PORT`. Use `HTTP_REDIRECT_PORT` if needed.
- Game options include `TZ_OFFSET_HOURS`, `WAR_JOIN_HOURS`, `SEASON_WEEKS`, `SEASON_CARRY`, `SEASON_MIN_FIGHTS`, `MATCH_MIN_POOL`, `SESSION_DAYS` and `REG_PER_HOUR`.
