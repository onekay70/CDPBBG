# Cyber Dynasty PBBG v0.6

Node.js 22.5+ (node:sqlite bawaan, tiada npm install).

    cd pbbg
    node server.js            # http://localhost:3000

## Admin (CLI, di server)
    node server.js admin grant <nama>      # jadikan admin (daftar akaun dulu di game)
    node server.js admin revoke <nama>
    node server.js reset-password <nama> <katalaluanbaru>
    node server.js unban <nama>
    node server.js backup
    node server.js stats
Admin dilantik hanya melalui CLI (akses shell), bukan melalui game. Panel ADMIN muncul untuk akaun admin.

## Backup
Auto setiap BACKUP_HOURS (6) jam + sebelum rollover minggu/musim. Simpan BACKUP_KEEP (14) terkini dalam DATA_DIR/backups.
Restore: hentikan server, salin fail backup menjadi DATA_DIR/cyber.db, padam cyber.db-wal & cyber.db-shm, mula semula.

## HTTPS
- Hos dengan proxy (Render/Railway/Nginx): TRUST_PROXY=1 FORCE_HTTPS=1  (TLS ditamatkan oleh proxy).
- TLS terus: TLS_CERT=/path/fullchain.pem TLS_KEY=/path/privkey.pem [HTTP_REDIRECT_PORT=80] PORT=443

## ENV
PORT, DATA_DIR, TZ_OFFSET_HOURS(8), WAR_JOIN_HOURS(12), SEASON_WEEKS(4), SEASON_CARRY(0.2), SEASON_MIN_FIGHTS(5), MATCH_MIN_POOL(5),
BACKUP_HOURS(6), BACKUP_KEEP(14), SESSION_DAYS(30), REG_PER_HOUR(5), TRUST_PROXY, FORCE_HTTPS, TLS_CERT, TLS_KEY, HTTP_REDIRECT_PORT
