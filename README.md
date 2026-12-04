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

## Elite Hunts and weekly boss

- **Chrome Revenant** unlocks at level 8 and costs 15 energy. A win always drops 1 Elite Alloy and has a 12% chance to drop one of four Rare equipment pieces (3% each).
- **Neon Warden** unlocks at level 12 and costs 25 energy. A win always drops 1 Warden Fragment and can also drop Neon Dragon Exo-Armor (2%) or Jadefang Blade (8%). Each player can win once per game week. A defeat still costs energy and allows another attempt. The boss resets at the same weekly boundary as Gang War.
- The Fabricator crafts Rare gear with Elite Alloy and forges Neon Dragon Exo-Armor with 10 Warden Fragments, 4 Jade Cores and 1,000 gold. Materials and gear can be traded through the existing Market.
- Fixed ATK and DEF bonuses follow the existing Arena scaling. Special gear effects apply only to Hunts.
- The update uses the existing player and inventory storage. An existing database can be reused without a schema migration.

## Forge upgrades

Open the **Forge** tab to upgrade an equipped weapon or armor. Each upgrade always succeeds when its materials are available. The displayed bonus is the total for that tier and applies in Hunts. A weapon adds ATK and armor adds DEF.

| Tier | Hunt bonus | Cost for this step |
| --- | --- | --- |
| +1 | +1 ATK or DEF | 6 Circuit Scrap and 40 gold |
| +2 | +2 ATK or DEF | 2 Elite Alloy and 100 gold |
| +3 | +3 ATK or DEF | 4 Elite Alloy, 1 Jade Core and 200 gold |

The upgrade follows the item when taken off, listed, bought or returned from the Market. Each tier has its own inventory stack. The shop's buyback price uses the base item price. Arena calculations use the base equipment stats.

No database migration is needed. Older player inventories and listings are compatible with the Forge release. Versions before the Forge cannot interpret upgraded item IDs, so restore a pre-Forge backup if rolling the server back after upgrades have been created.

## Gear sets and comparisons

- Jade Phantom pairs Jadefang Blade with Ghostweave Mantle and adds 8 HP to Jadefang's victory heal, for up to 26 HP after a Hunt win.
- Chrome Vanguard pairs Kestrel Arc Sabre with Bastion Carapace and adds 3 percentage points to Hunt crit chance, for 16% total with Kestrel and the base crit chance.
- A set activates when both pieces are equipped. Any combination of Forge tiers works. Set bonuses apply in Hunts.
- The Bag shows set progress and missing pieces. Open **Compare** on equipment in the Bag or Market to see the equipped item, base and Forge stat differences, and any set bonus that would activate or be lost.

## Daily Contracts

Open **Contracts** to see your progress and claim each reward once per game day.

| Contract | Objective | Reward |
| --- | --- | --- |
| Hunt Patrol | Win three Hunts | 3 Circuit Scrap |
| Net-Run Shift | Claim a Net-Run after at least one minute | 50 gold |
| Revenant Bounty | Defeat Chrome Revenant (level 8+) | 1 Elite Alloy in addition to the Hunt loot |

Contracts reset at midnight in the game's configured timezone. Hunt victories count on the day the player wins. Net-Runs count on the day the player claims the run. Unclaimed contract rewards expire at the reset. Progress is tracked from this release onward and uses the existing player data without a database migration.

## Gang Raid and loadouts

- **Gang → Gang Raid** opens Siege Colossus. Each gang has a shared 2,200 HP boss that resets with Gang War. Members at level 8+ can make one 20-energy attempt per game day across all gangs. An attempt allows up to four combat rounds. Damage persists even if the player is knocked out.
- Raids use Hunt gear stats, Forge upgrades and set perks. Victory-heal gear can restore HP after a survived attempt. A raid attempt does not count as a Solo Hunt for Daily Contracts.
- When a gang clears the raid, everyone who dealt damage to that boss receives 150 gold and 1 Jade Core in the shared reward inbox. Claim the reward there once. Earned rewards do not expire at weekly reset.
- **Loadouts** has two slots, Hunt and Arena. Equip your preferred weapon and armor, select **Save current gear**, then apply the preset from Loadouts or its matching combat tab. Applying swaps both equipment slots into place. Saved Forge tiers keep their identity. A preset that references equipment listed on the Market or sold must be updated or the gear returned to the Bag before applying.
- Existing player and gang data can be reused without a database migration.
