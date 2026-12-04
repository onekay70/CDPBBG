// Cyber Dynasty PBBG v0.6 - Turso (@libsql/client) + admin + account security
// Run: node server.js
// CLI: node server.js admin grant <name> | admin revoke <name> | reset-password <name> <newpass> | unban <name> | stats
require('dotenv').config();
const http = require('http'), https = require('https'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { createClient } = require('@libsql/client');
const { setTimeout: wait } = require('node:timers/promises');

const E = process.env;
const PORT = +(E.PORT || 3000);
const DATA_DIR = path.resolve(E.DATA_DIR || __dirname);
const LOCAL_DB = !E.TURSO_DATABASE_URL || E.TURSO_DATABASE_URL.startsWith('file:');
const DB_URL = E.TURSO_DATABASE_URL || require('node:url').pathToFileURL(path.join(DATA_DIR, 'cyber.db')).href;
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = Math.max(1, Number.parseInt(E.BACKUP_KEEP, 10) || 14);
const BACKUP_HOURS = Number(E.BACKUP_HOURS ?? 6);
fs.mkdirSync(DATA_DIR, { recursive: true });
const TZ = +(E.TZ_OFFSET_HOURS ?? 8), JOIN_H = +(E.WAR_JOIN_HOURS ?? 12), SEASON_WEEKS = +(E.SEASON_WEEKS ?? 4), CARRY = +(E.SEASON_CARRY ?? 0.2), MIN_FIGHTS = +(E.SEASON_MIN_FIGHTS ?? 5);
const MM_MIN_POOL = +(E.MATCH_MIN_POOL ?? 5);
const SESSION_DAYS = +(E.SESSION_DAYS ?? 30), MAX_SESSIONS = 5, REG_PER_HOUR = +(E.REG_PER_HOUR ?? 5);
const TRUST_PROXY = E.TRUST_PROXY === '1', FORCE_HTTPS = E.FORCE_HTTPS === '1', TLS_CERT = E.TLS_CERT, TLS_KEY = E.TLS_KEY;
const COOKIE = 'cd_sid';

// ================= storage layer (Turso / libSQL) =================
const db = createClient({
  url: DB_URL,
  authToken: E.TURSO_AUTH_TOKEN || undefined,
});

const key = s => String(s).toLowerCase(), clamp = (v, a, b) => Math.max(a, Math.min(b, v));
let UP = new Map(), UG = new Map();
const RAW = new WeakMap();
const KV = { war: null, lastWar: null, season: null, lastSeason: null, announce: null }, KVC = {};

// Helper akses pantas daripada cache dalam transaksi semasa
const P = k => {
  if (!k) return null;
  return UP.get(key(k)) || null;
};
const G = k => {
  if (!k) return null;
  return UG.get(key(k)) || null;
};
const delGang = (k, t) => {
  UG.delete(key(k));
  t._delGangs.add(key(k));
};

async function initDb() {
  if (LOCAL_DB) await db.execute('PRAGMA journal_mode = WAL');
  await db.batch([
    `CREATE TABLE IF NOT EXISTS players(k TEXT PRIMARY KEY,name TEXT,token TEXT,lv INT,xp INT,rep INT,sf INT,sw INT,sl INT,gang TEXT,data TEXT NOT NULL,seen INT)`,
    `CREATE INDEX IF NOT EXISTS i_rep ON players(rep DESC,sw DESC)`,
    `CREATE INDEX IF NOT EXISTS i_lv ON players(lv)`,
    `CREATE TABLE IF NOT EXISTS gangs(k TEXT PRIMARY KEY,rep INT,data TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS market(id INTEGER PRIMARY KEY AUTOINCREMENT,seller TEXT,item TEXT,qty INT,price INT)`,
    `CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY AUTOINCREMENT,g TEXT,n TEXT,t TEXT,ts INT)`,
    `CREATE TABLE IF NOT EXISTS rewards(id INTEGER PRIMARY KEY AUTOINCREMENT,pk TEXT,data TEXT)`,
    `CREATE INDEX IF NOT EXISTS i_rw ON rewards(pk)`,
    `CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT)`,
    `CREATE TABLE IF NOT EXISTS sessions(h TEXT PRIMARY KEY,pk TEXT,created INT,last INT)`,
    `CREATE INDEX IF NOT EXISTS i_ses ON sessions(pk)`,
    `CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,ts INT,actor TEXT,action TEXT,target TEXT,detail TEXT)`
  ], 'write');
  try { await db.execute('ALTER TABLE players ADD COLUMN seen INT'); } catch {}

  const kvRes = await db.execute('SELECT k, v FROM kv');
  for (const r of kvRes.rows) {
    KV[r.k] = JSON.parse(r.v);
    KVC[r.k] = r.v;
  }
}

// Pramuat semua pemain/geng terlibat ke dalam cache memori sebelum fungsi transaksi dijalankan
async function loadAllState(sql, stateToken) {
  UP = new Map();
  UG = new Map();
  const kvRes = await sql.execute('SELECT k, v FROM kv');
  for (const k in KV) { KV[k] = null; delete KVC[k]; }
  for (const r of kvRes.rows) {
    KV[r.k] = JSON.parse(r.v);
    KVC[r.k] = r.v;
  }

  // Rollovers need every player. Normal polling only needs the local matchmaking pool.
  const scoped = stateToken && KV.war?.week === weekId() && KV.season?.id === seasonId();
  const playerQuery = scoped ? {
    sql: `WITH me AS (
            SELECT players.lv FROM players JOIN sessions ON players.k = sessions.pk
            WHERE sessions.h=? AND sessions.last>=?
          )
          SELECT k, data FROM players
          WHERE lv BETWEEN (SELECT lv - 5 FROM me) AND (SELECT lv + 5 FROM me)`,
    args: [sha(stateToken), Date.now() - SESSION_DAYS * 864e5]
  } : 'SELECT k, data FROM players';
  const [gRes, pRes] = await Promise.all([
    sql.execute('SELECT k, data FROM gangs'),
    sql.execute(playerQuery)
  ]);
  for (const r of gRes.rows) {
    const g = JSON.parse(r.data);
    RAW.set(g, r.data);
    UG.set(r.k, g);
  }
  for (const r of pRes.rows) {
    const p = JSON.parse(r.data);
    RAW.set(p, r.data);
    ensure(p);
    UP.set(r.k, p);
  }
}

// Baris gilir (mutex) transaksi supaya penulisan ke Turso tidak bertindih
let txQueue = Promise.resolve();
function serialize(fn) {
  const task = txQueue.then(fn);
  txQueue = task.catch(() => {});
  return task;
}

async function beginWrite() {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction('write');
    } catch (error) {
      if (error.code !== 'SQLITE_BUSY' || attempt === 4) throw error;
      // Retry only before any game operation has started.
      await wait(25 * 2 ** attempt + crypto.randomInt(15));
    }
  }
}

function tx(fn, stateToken) {
  return serialize(async () => {
    const sql = await beginWrite();
    const ctxTx = { sql, _delGangs: new Set(), _sqls: [] };
    try {
      await loadAllState(sql, stateToken);
      const res = await fn(ctxTx);
      const stmts = ctxTx._sqls;
      for (const dk of ctxTx._delGangs) {
        stmts.push({ sql: 'DELETE FROM gangs WHERE k=?', args: [dk] });
      }
      for (const [k, p] of UP) {
        const s = JSON.stringify(p);
        if (s !== RAW.get(p)) {
          stmts.push({
            sql: `INSERT INTO players(k,name,token,lv,xp,rep,sf,sw,sl,gang,data,seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                  ON CONFLICT(k) DO UPDATE SET name=excluded.name,token=excluded.token,lv=excluded.lv,xp=excluded.xp,
                  rep=excluded.rep,sf=excluded.sf,sw=excluded.sw,sl=excluded.sl,gang=excluded.gang,data=excluded.data,seen=excluded.seen`,
            args: [k, p.name, null, p.lv, p.xp, p.rep || 0, p.sf || 0, p.sw || 0, p.sl || 0, p.gang || null, s, p.seen || 0]
          });
        }
      }
      for (const [k, g] of UG) {
        if (ctxTx._delGangs.has(k)) continue;
        const s = JSON.stringify(g);
        if (s !== RAW.get(g)) {
          stmts.push({
            sql: 'INSERT OR REPLACE INTO gangs(k,rep,data) VALUES(?,?,?)',
            args: [k, g.rep, s]
          });
        }
      }
      for (const n in KV) {
        const s = JSON.stringify(KV[n]);
        if (s !== KVC[n]) {
          stmts.push({ sql: 'INSERT OR REPLACE INTO kv(k,v) VALUES(?,?)', args: [n, s] });
        }
      }
      if (stmts.length) await sql.batch(stmts);
      await sql.commit();
      return res;
    } finally {
      sql.close();
    }
  });
}

const qRun = (ctxTx, sql, args = []) => ctxTx._sqls.push({ sql, args });
async function flushSql(ctxTx) {
  if (ctxTx._sqls.length) await ctxTx.sql.batch(ctxTx._sqls.splice(0));
}
const audit = (ctxTx, actor, action, target, detail) =>
  qRun(ctxTx, 'INSERT INTO audit(ts,actor,action,target,detail) VALUES(?,?,?,?,?)', [Date.now(), actor, action, target || '', detail || '']);

const backupName = /^cyber-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9]{8}\.db$/;
function listBackups() {
  if (!LOCAL_DB || !fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter(entry => entry.isFile() && backupName.test(entry.name))
    .map(entry => {
      const { size, mtimeMs: ts } = fs.statSync(path.join(BACKUP_DIR, entry.name));
      return { name: entry.name, size, ts };
    })
    .sort((a, b) => b.ts - a.ts || b.name.localeCompare(a.name));
}

async function backupNow() {
  if (!LOCAL_DB) throw 'For Turso Cloud, manage backups and restore from Turso.';
  return serialize(async () => {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const name = `cyber-${stamp}-${crypto.randomBytes(4).toString('hex')}.db`;
    const file = path.join(BACKUP_DIR, name);
    const temporary = file + '.partial';
    try {
      await db.execute({ sql: 'VACUUM INTO ?', args: [temporary] });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    for (const old of listBackups().slice(BACKUP_KEEP)) fs.rmSync(path.join(BACKUP_DIR, old.name), { force: true });
    return name;
  });
}

// ================= game data =================
const TICK = 20000, MAX_ENERGY = 100, AFK_CAP_MIN = 480, GANG_COST = 500, GANG_MAX = 20, PVP_COST = 15, REV_COST = 8;
const PVP_DAY_MAX = 25, PVP_PER_TARGET_DAY = 3, HITS_PER_HOUR = 3, SHIELD_MS = 180000, GEAR_PVP = 0.3;
const WAR_MIN_MEMBERS = 3, WAR_MIN_POINTS = 10, WAR_MEMBER_CAP = 60, WAR_MIN_CONTRIB = 3;
const WAR_PRIZES = [{ bank: 3000, rep: 20, gold: 500, core: 5 }, { bank: 1500, rep: 10, gold: 250, core: 3 }, { bank: 800, rep: 5, gold: 100, core: 1 }];
const TIERS = [{ n: 'Initiate 新', min: 0, gold: 0, core: 0 }, { n: 'Runner 客', min: 100, gold: 100, core: 0 }, { n: 'Samurai 武', min: 250, gold: 250, core: 1 }, { n: 'Warlord 将', min: 500, gold: 500, core: 2 }, { n: 'Dragon 龙', min: 900, gold: 900, core: 3 }, { n: 'Emperor 帝', min: 1500, gold: 1500, core: 5 }];
const RANK_PRIZES = [{ gold: 2000, core: 10, title: 'Champion' }, { gold: 1000, core: 6, title: 'Runner-up' }, { gold: 500, core: 4 }];
const TOP10_PRIZE = { gold: 250, core: 2 };
const tierIdx = rep => { let i = 0; TIERS.forEach((t, j) => { if (rep >= t.min) i = j; }); return i; }, tierOf = rep => TIERS[tierIdx(rep)];
const ITEMS = {
  tea: { n: 'Nano-Tea', type: 'use', heal: 60, price: 15 }, tea2: { n: 'Nano-Tea+', type: 'use', heal: 150, price: 40 }, stim: { n: 'Overclock Stim', type: 'use', energy: 30, price: 60 },
  w1: { n: 'Plasma Katana', type: 'weapon', v: 6, price: 80 }, w2: { n: 'Neural Brush Staff', type: 'weapon', v: 12, price: 200 }, w3: { n: 'Dragon Vein Blade', rarity: 'uncommon', type: 'weapon', v: 25, price: 600 },
  a1: { n: 'Carbon Hanfu', type: 'armor', v: 4, price: 70 }, a2: { n: 'Holo Silk Robe', type: 'armor', v: 9, price: 180 }, a3: { n: 'Mandate Exo-Armor', rarity: 'uncommon', type: 'armor', v: 18, price: 550 },
  wc1: { n: 'Scrap Cutter', type: 'weapon', v: 10, price: 120 }, wc2: { n: 'Jade Pulse Blade', rarity: 'uncommon', type: 'weapon', v: 20, price: 400 },
  ac1: { n: 'Circuit Weave Vest', type: 'armor', v: 8, price: 100 }, ac2: { n: 'Jade Aegis', rarity: 'uncommon', type: 'armor', v: 15, price: 380 },
  scrap: { n: 'Circuit Scrap', type: 'junk', price: 6 }, core: { n: 'Jade Core', type: 'junk', price: 40 },
  jadefang: { n: 'Jadefang Blade', type: 'weapon', rarity: 'rare', v: 26, price: 800, huntHeal: 18 },
  kestrel: { n: 'Kestrel Arc Sabre', type: 'weapon', rarity: 'rare', v: 28, price: 850, huntCrit: 5 },
  ghostweave: { n: 'Ghostweave Mantle', type: 'armor', rarity: 'rare', v: 18, price: 760, huntGuard: 20 },
  bastion: { n: 'Bastion Carapace', type: 'armor', rarity: 'rare', v: 22, price: 820 },
  neon_dragon: { n: 'Neon Dragon Exo-Armor', type: 'armor', rarity: 'legendary', v: 26, price: 1800, huntGuard: 45 },
  elite_alloy: { n: 'Elite Alloy', type: 'material', rarity: 'uncommon', price: 30 },
  warden_fragment: { n: 'Warden Fragment', type: 'material', rarity: 'rare', price: 100 }
};
const GEAR_SETS = [
  { name: 'Jade Phantom', wep: 'jadefang', arm: 'ghostweave', huntHeal: 8 },
  { name: 'Chrome Vanguard', wep: 'kestrel', arm: 'bastion', huntCrit: 3 }
];
const FORGE_COSTS = [
  { scrap: 6, gold: 40 },
  { elite_alloy: 2, gold: 100 },
  { elite_alloy: 4, core: 1, gold: 200 }
];
for (const [key, item] of Object.entries(ITEMS)) {
  if (item.type !== 'weapon' && item.type !== 'armor') continue;
  // Each tier is a distinct inventory and Market item with the same base stats.
  for (let level = 1; level <= FORGE_COSTS.length; level++) {
    ITEMS[`${key}+${level}`] = { ...item, n: `${item.n} +${level}`, forgeLevel: level, baseKey: key };
  }
}
const SHOP = ['tea', 'w1', 'w2', 'w3', 'a1', 'a2', 'a3'];
const RECIPES = {
  tea2: { scrap: 3, gold: 10 }, stim: { core: 2, scrap: 5 },
  wc1: { scrap: 8, core: 1, gold: 50 }, ac1: { scrap: 10, gold: 40 },
  wc2: { core: 3, scrap: 10, gold: 150 }, ac2: { core: 4, scrap: 8, gold: 200 },
  jadefang: { elite_alloy: 5, core: 2, gold: 350 },
  kestrel: { elite_alloy: 6, core: 2, gold: 400 },
  ghostweave: { elite_alloy: 4, core: 2, gold: 300 },
  bastion: { elite_alloy: 6, core: 2, gold: 400 },
  neon_dragon: { warden_fragment: 10, core: 4, gold: 1000 }
};
const CHROME_REVENANT = {
  n: 'Chrome Revenant', kind: 'elite', lv: 8, hp: 155, atk: 26, def: 8, xp: 55, g: [30, 52],
  energy: 15, material: 'elite_alloy', gearDrops: [
    ['jadefang', 3], ['kestrel', 3], ['ghostweave', 3], ['bastion', 3]
  ]
};
const MOBS = [
  { n: 'Rogue Drone', lv: 1, hp: 40, atk: 8, def: 1, xp: 12, g: [6, 12] }, { n: 'Jiangshi.exe', lv: 3, hp: 70, atk: 12, def: 3, xp: 22, g: [10, 20] },
  { n: 'Corp Samurai', lv: 6, hp: 120, atk: 20, def: 6, xp: 40, g: [20, 36] }, { n: 'Neon Oni', lv: 10, hp: 220, atk: 34, def: 10, xp: 80, g: [40, 70] },
  { n: 'Emperor AI Fragment', lv: 15, hp: 420, atk: 55, def: 18, xp: 160, g: [90, 150] },
  CHROME_REVENANT,
  {
    n: 'Neon Warden', kind: 'weekly', lv: 12, hp: 260, atk: 37, def: 12, xp: 110, g: [60, 100],
    energy: 25, material: 'warden_fragment', gearDrops: [['neon_dragon', 2], ['jadefang', 8]]
  }
];
const RAID_BOSS = { n: 'Siege Colossus', hp: 2200, atk: 34, def: 14, level: 8, energy: 20, rounds: 4 };
const RAID_REWARD = { gold: 150, core: 1 };
const LOADOUTS = { hunt: 'Hunt', arena: 'Arena' };
const DAILY_CONTRACTS = {
  hunt: { title: 'Hunt Patrol', objective: 'Win 3 Hunts.', target: 3, level: 1, reward: { scrap: 3 } },
  net_run: { title: 'Net-Run Shift', objective: 'Claim a Net-Run after at least 1 minute.', target: 1, level: 1, reward: { gold: 50 } },
  revenant: { title: 'Revenant Bounty', objective: 'Defeat Chrome Revenant.', target: 1, level: CHROME_REVENANT.lv, reward: { elite_alloy: 1 } }
};
const ri = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
const maxhp = p => 100 + p.lv * 15, gear = (p, s) => p[s] ? ITEMS[p[s]].v : 0;
const gangOf = p => G(p.gang), gbonus = p => { const g = gangOf(p); return g ? g.level * 2 : 0; };
const atk = p => 8 + p.lv * 2 + gear(p, 'wep') + gbonus(p), def = p => 2 + p.lv + gear(p, 'arm') + gbonus(p);
const baseItemKey = key => ITEMS[key]?.baseKey || key;
const activeHuntSet = p => GEAR_SETS.find(set => set.wep === baseItemKey(p.wep) && set.arm === baseItemKey(p.arm));
const huntAttack = p => atk(p) + (ITEMS[p.wep]?.forgeLevel || 0);
const huntDefense = p => def(p) + (ITEMS[p.arm]?.forgeLevel || 0);
const pAtk = p => 8 + p.lv * 2 + Math.floor((gear(p, 'wep') + gbonus(p)) * GEAR_PVP), pDef = p => 2 + p.lv + Math.floor((gear(p, 'arm') + gbonus(p)) * GEAR_PVP);
const mitig = d => 60 / (60 + d);

const weekId = (now = Date.now()) => Math.floor((Math.floor((now + TZ * 3600e3) / 864e5) + 3) / 7);
const weekEnd = id => ((id + 1) * 7 - 3) * 864e5 - TZ * 3600e3;
const huntLevel = mob => mob.kind ? mob.lv : Math.max(1, mob.lv - 2);
const specialHunt = (mob, index) => ({
  index, n: mob.n, kind: mob.kind, lv: huntLevel(mob), hp: mob.hp, atk: mob.atk, energy: mob.energy,
  material: mob.material, gearDrops: mob.gearDrops
});
const seasonId = (now = Date.now()) => Math.floor(weekId(now) / SEASON_WEEKS);
const seasonEnd = id => weekEnd(id * SEASON_WEEKS + SEASON_WEEKS - 1);
const dayKey = (now = Date.now()) => new Date(now + TZ * 3600e3).toISOString().slice(0, 10);
const reward = (ctxTx, pk, r) => qRun(ctxTx, 'INSERT INTO rewards(pk,data) VALUES(?,?)', [pk, JSON.stringify(r)]);
const pending = async (ctxTx, pk) => {
  const res = await ctxTx.sql.execute({ sql: 'SELECT data FROM rewards WHERE pk=?', args: [pk] });
  return res.rows.map(r => JSON.parse(r.data));
};

function rollWar(ctxTx) {
  const cur = weekId();
  if (!KV.war) { KV.war = { week: cur, scores: {}, members: {} }; return; }
  if (KV.war.week === cur) return;
  const prev = KV.war, ranked = Object.entries(prev.scores).filter(([k, s]) => s >= WAR_MIN_POINTS && G(k) && G(k).members.length >= WAR_MIN_MEMBERS).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const top = [];
  ranked.forEach(([k, s], i) => {
    const g = G(k), pr = WAR_PRIZES[i]; g.bank += pr.bank; g.rep += pr.rep; top.push({ rank: i + 1, name: g.name, points: s });
    const contrib = prev.members[k] || {}; let mvp = null, best = 0;
    for (const [pk, pts] of Object.entries(contrib)) {
      if (pts < WAR_MIN_CONTRIB || !P(pk)) continue;
      reward(ctxTx, pk, { kind: 'war', label: `Gang War W${prev.week} #${i + 1} (${g.name})`, gold: pr.gold, core: pr.core });
      if (pts > best) { best = pts; mvp = pk; }
    }
    if (i === 0 && mvp) P(mvp).titles.push('War MVP W' + prev.week);
  });
  KV.lastWar = { week: prev.week, top }; KV.war = { week: cur, scores: {}, members: {} };
}

function rollSeason(ctxTx) {
  const cur = seasonId();
  if (!KV.season) { KV.season = { id: cur, no: 1 }; return; }
  if (KV.season.id === cur) return;
  const no = KV.season.no, all = Array.from(UP.values());
  const q = all.filter(p => p.sf >= MIN_FIGHTS).sort((a, b) => b.rep - a.rep || b.sw - a.sw), top = [];
  q.forEach((p, i) => {
    const pk = key(p.name), t = tierOf(p.rep);
    if (t.gold || t.core) reward(ctxTx, pk, { kind: 'season', label: `Season ${no} tier: ${t.n}`, gold: t.gold, core: t.core });
    const rp = RANK_PRIZES[i] || (i < 10 ? TOP10_PRIZE : null);
    if (rp) { reward(ctxTx, pk, { kind: 'season', label: `Season ${no} rank #${i + 1}`, gold: rp.gold, core: rp.core }); if (rp.title) p.titles.push(`Season ${no} ${rp.title}`); }
    p.career.push({ season: no, rank: i + 1, rep: p.rep, tier: t.n }); if (i < 10) top.push({ rank: i + 1, name: p.name, rep: p.rep, tier: t.n });
  });
  all.forEach(p => { p.rep = Math.floor(p.rep * CARRY); p.sf = 0; p.sw = 0; p.sl = 0; });
  KV.lastSeason = { no, top, players: q.length }; KV.season = { id: cur, no: no + 1 };
}
const rollover = ctxTx => { rollWar(ctxTx); rollSeason(ctxTx); };

function ensure(p) {
  p.rep = p.rep || 0; p.pw = p.pw || 0; p.pl = p.pl || 0; p.sf = p.sf || 0; p.sw = p.sw || 0; p.sl = p.sl || 0;
  p.career = p.career || []; p.gang = p.gang && G(p.gang) ? p.gang : null; p.notes = p.notes || []; p.cd = p.cd || {};
  p.shield = p.shield || 0; p.hits = p.hits || []; p.rev = p.rev || {}; p.titles = p.titles || [];
  p.day = p.day || { d: '', n: 0, per: {} }; p.gangSince = p.gangSince || 0; delete p.token; return p;
}
function refresh(p) {
  const now = Date.now(), t = Math.floor((now - p.ts) / TICK);
  if (t > 0) { p.energy = Math.min(MAX_ENERGY, p.energy + t); p.hp = Math.min(maxhp(p), p.hp + Math.ceil(maxhp(p) * 0.02) * t); p.ts += t * TICK; }
}
function addItem(p, k, q = 1) { p.inv[k] = (p.inv[k] || 0) + q; if (p.inv[k] <= 0) delete p.inv[k]; }
function dailyContractsView(p) {
  const day = dayKey();
  const state = p.dailyContracts?.day === day ? p.dailyContracts : null;
  const resetsAt = Date.parse(`${day}T00:00:00Z`) + 864e5 - TZ * 3600e3;
  return {
    day, resetsAt,
    entries: Object.entries(DAILY_CONTRACTS).map(([id, contract]) => ({
      id, ...contract, progress: state?.progress[id] || 0, claimed: !!state?.claimed[id]
    }))
  };
}
function recordContract(p, id, day) {
  const contract = DAILY_CONTRACTS[id];
  if (p.lv < contract.level) return;
  if (p.dailyContracts?.day !== day) p.dailyContracts = { day, progress: {}, claimed: {} };
  const progress = p.dailyContracts.progress;
  progress[id] = Math.min(contract.target, (progress[id] || 0) + 1);
}
function fightHunt(p, mob, hp, rounds = Infinity) {
  const weapon = ITEMS[p.wep];
  const armor = ITEMS[p.arm];
  const set = activeHuntSet(p);
  const critChance = (8 + (weapon?.huntCrit || 0) + (set?.huntCrit || 0)) / 100;
  const attack = huntAttack(p);
  const defense = huntDefense(p);
  const log = [`You encounter ${mob.n} (HP ${hp}).`];
  if (set) log.push(`${set.name} set bonus active.`);
  let enemyHp = hp;
  for (let round = 0; enemyHp > 0 && p.hp > 0 && round < rounds; round++) {
    let damage = Math.max(1, Math.round(attack * (0.85 + Math.random() * 0.3) - mob.def / 2));
    const crit = Math.random() < critChance;
    if (crit) damage = Math.round(damage * 1.6);
    enemyHp -= damage;
    log.push(`You hit for ${damage}${crit ? ' (CRIT)' : ''}.`);
    if (enemyHp <= 0) break;
    let incoming = Math.max(1, Math.round(mob.atk * (0.85 + Math.random() * 0.3) - defense / 2));
    if (round === 0 && armor?.huntGuard) {
      const guarded = Math.max(1, Math.round(incoming * (1 - armor.huntGuard / 100)));
      if (guarded < incoming) log.push(`${armor.n} absorbs ${incoming - guarded} damage.`);
      incoming = guarded;
    }
    p.hp = Math.max(0, p.hp - incoming);
    log.push(`${mob.n} hits you for ${incoming}.`);
  }
  return { enemyHp, log };
}

function recoverHuntHp(p, log) {
  const weapon = ITEMS[p.wep];
  const heal = (weapon?.huntHeal || 0) + (activeHuntSet(p)?.huntHeal || 0);
  const recovered = Math.min(heal, maxhp(p) - p.hp);
  if (recovered > 0) {
    p.hp += recovered;
    log.push(`${weapon.n} restores ${recovered} HP.`);
  }
}

function raidState(g, week) {
  return g.raid?.week === week ? g.raid : { week, hp: RAID_BOSS.hp, contributors: [] };
}

function gangRaidView(p) {
  const g = gangOf(p);
  if (!g || !g.members.includes(p.name)) return null;
  const now = Date.now();
  const week = weekId(now);
  const raid = raidState(g, week);
  return {
    boss: RAID_BOSS, reward: RAID_REWARD, gang: p.gang, week, day: dayKey(now),
    resetsAt: weekEnd(week), hp: raid.hp, attackedToday: p.raidDay === dayKey(now),
    contributors: [...raid.contributors].sort((a, b) => b.damage - a.damage || a.name.localeCompare(b.name))
  };
}

function loadoutName(b) {
  const name = b?.name;
  if (typeof name !== 'string' || !Object.hasOwn(LOADOUTS, name)) throw 'Unknown loadout.';
  return name;
}

function spendMaterials(p, cost) {
  const materials = Object.entries(cost);
  for (const [key, qty] of materials) {
    const available = key === 'gold' ? p.gold : p.inv[key] || 0;
    if (available < qty) throw 'Missing materials.';
  }
  for (const [key, qty] of materials) {
    if (key === 'gold') p.gold -= qty;
    else addItem(p, key, -qty);
  }
}
function levelUp(p, msgs) { while (p.xp >= p.lv * 50) { p.xp -= p.lv * 50; p.lv++; p.hp = maxhp(p); msgs.push('LEVEL UP! You are now Lv' + p.lv); } }
function note(p, t) { p.notes.push({ t, ts: Date.now() }); p.notes = p.notes.slice(-10); }
function gview(g) { return { name: g.name, leader: g.leader, level: g.level, bank: g.bank, rep: g.rep, members: g.members.map(m => (P(m) || {}).name || m), upcost: 1000 * g.level }; }
async function view(p, ctxTx) {
  const g = gangOf(p), ti = tierIdx(p.rep), t = TIERS[ti], nx = TIERS[ti + 1];
  const sesRes = await ctxTx.sql.execute({ sql: 'SELECT COUNT(*) c FROM sessions WHERE pk=? AND last>=?', args: [key(p.name), Date.now() - SESSION_DAYS * 864e5] });
  return {
    name: p.name, admin: !!p.admin, hasRecovery: !!p.rec, sessions: Number(sesRes.rows[0].c), muted: (p.mute || 0) > Date.now(),
    title: p.titles[p.titles.length - 1] || null, lv: p.lv, xp: p.xp, need: p.lv * 50, hp: p.hp, maxhp: maxhp(p), energy: p.energy, maxenergy: MAX_ENERGY,
    tutorial: p.tutorial || null, gold: p.gold, atk: atk(p), def: def(p), huntAtk: huntAttack(p), huntDef: huntDefense(p), pvpAtk: pAtk(p), pvpDef: pDef(p), wep: p.wep, arm: p.arm, inv: p.inv, afk: p.afk, wins: p.wins,
    rep: p.rep, tier: t.n, nextTier: nx ? { n: nx.n, min: nx.min } : null, sf: p.sf, sw: p.sw, sl: p.sl, pw: p.pw, pl: p.pl,
    career: p.career.slice(-5), shield: p.shield, notes: p.notes, gang: g ? gview(g) : null, items: ITEMS, gearSets: GEAR_SETS, contracts: dailyContractsView(p), loadouts: p.loadouts || {}
  };
}

// ================= account security =================
const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 32);
const hashPw = (pw, salt) => scrypt(pw, salt).toString('hex');
function checkHash(pw, salt, hex) { const a = scrypt(String(pw), salt), b = Buffer.from(hex || '', 'hex'); return b.length === a.length && crypto.timingSafeEqual(a, b); }
const verifyPw = (p, pw) => checkHash(pw, p.salt, p.hash);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const RESERVED = ['admin', 'administrator', 'system', 'mod', 'moderator', 'gm', 'support', 'staff', 'root', 'server'];
const WEAK = ['password', '12345678', '123456789', 'qwertyui', '11111111', 'abcd1234', 'password1', 'iloveyou', '00000000', 'admin123'];
function checkPw(pw, name) {
  pw = String(pw || ''); if (pw.length < 8) throw 'Password must be at least 8 characters.'; if (pw.length > 128) throw 'Password too long.';
  if (WEAK.includes(pw.toLowerCase()) || (pw.toLowerCase().includes(String(name).toLowerCase()) && name.length >= 3)) throw 'Password is too easy to guess.';
  if (/^(.)\1+$/.test(pw)) throw 'Password is too easy to guess.';
}
const ALPHA = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
const newRecovery = () => Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join('')).join('-');
const normRec = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function setRecovery(p) { const code = newRecovery(), salt = crypto.randomBytes(16).toString('hex'); p.rec = { salt, hash: hashPw(normRec(code), salt) }; return code; }
async function newSession(ctxTx, pk) {
  const token = crypto.randomBytes(32).toString('hex'), now = Date.now();
  qRun(ctxTx, 'INSERT INTO sessions(h,pk,created,last) VALUES(?,?,?,?)', [sha(token), pk, now, now]);
  const oldRes = await ctxTx.sql.execute({ sql: 'SELECT h FROM sessions WHERE pk=? ORDER BY last DESC', args: [pk] });
  oldRes.rows.slice(MAX_SESSIONS - 1).forEach(r => qRun(ctxTx, 'DELETE FROM sessions WHERE h=?', [r.h]));
  return token;
}
async function sessionPlayer(ctxTx, token) {
  if (!token) return null;
  const h = sha(token), res = await ctxTx.sql.execute({ sql: 'SELECT pk,last FROM sessions WHERE h=?', args: [h] }), r = res.rows[0], now = Date.now();
  if (!r) return null;
  if (now - Number(r.last) > SESSION_DAYS * 864e5) { qRun(ctxTx, 'DELETE FROM sessions WHERE h=?', [h]); return null; }
  if (now - Number(r.last) > 600e3) qRun(ctxTx, 'UPDATE sessions SET last=? WHERE h=?', [now, h]);
  return P(r.pk);
}
const fails = new Map();
function throttle(k) { const f = fails.get(k); if (f && f.until > Date.now()) throw `Too many attempts. Try again in ${Math.ceil((f.until - Date.now()) / 60000)} min.`; }
function failed(k, max) { const f = fails.get(k) || { n: 0, first: Date.now(), until: 0 }; if (Date.now() - f.first > 900e3) { f.n = 0; f.first = Date.now(); } f.n++; if (f.n >= max) { f.until = Date.now() + 900e3; f.n = 0; } fails.set(k, f); }
const regLog = new Map();
setInterval(() => { const n = Date.now(); for (const [k, f] of fails) if (f.until < n && n - f.first > 900e3) fails.delete(k); for (const [k, v] of regLog) if (!v.some(t => n - t < 3600e3)) regLog.delete(k); }, 600e3).unref();

// ---- tier matchmaking ----
function repRange(ti, g) { const lo = TIERS[Math.max(0, ti - g)].min, hi = ti + g + 1 >= TIERS.length ? 1e9 : TIERS[ti + g + 1].min - 1; return [lo, hi]; }
function inPool(p, x, g) {
  if (x === p || isBanned(x)) return false;
  if (Math.abs(x.lv - p.lv) > 5) return false;
  if (p.gang && x.gang === p.gang) return false;
  const [lo, hi] = repRange(tierIdx(p.rep), g);
  return x.rep >= lo && x.rep <= hi;
}
function allowedGap(p) {
  const all = Array.from(UP.values());
  for (const g of [1, 2, 3]) { if (all.filter(x => inPool(p, x, g)).length >= MM_MIN_POOL) return g; }
  return 5;
}
function arenaRows(p, g) {
  return Array.from(UP.values())
    .filter(x => inPool(p, x, g))
    .sort((a, b) => Math.abs(a.rep - p.rep) - Math.abs(b.rep - p.rep) || (Math.random() - 0.5))
    .slice(0, 15);
}
const repGain = (gap, tg) => clamp(10 + 3 * gap + 5 * tg, 2, 30), repLoss = (gap, tg) => clamp(5 - gap - 2 * tg, 1, 12);

function odds(a, t) {
  const hpA = Math.max(a.hp, 1), hpT = Math.max(t.hp, Math.floor(maxhp(t) * 0.5));
  const dA = pAtk(a) * mitig(pDef(t)), dT = pAtk(t) * mitig(pDef(a)); const r = (hpA / dT) / (hpT / dA);
  return r >= 1.3 ? 'Easy' : r >= 0.85 ? 'Even' : r >= 0.6 ? 'Hard' : 'Very hard';
}
function duel(a, b, bhp) {
  const L = []; let ah = a.hp, bh = bhp, r = 0, aTurn = Math.random() < 0.5; const aa = pAtk(a), ad = pDef(a), ba = pAtk(b), bd = pDef(b);
  L.push(aTurn ? `${a.name} strikes first.` : `${b.name} strikes first.`);
  while (ah > 0 && bh > 0 && r++ < 80) {
    if (aTurn) { let d = Math.max(1, Math.round(aa * (0.75 + Math.random() * 0.5) * mitig(bd))); if (Math.random() < 0.08) d = Math.round(d * 1.6); bh -= d; L.push(`${a.name} hits ${b.name} for ${d}.`); }
    else { let e = Math.max(1, Math.round(ba * (0.75 + Math.random() * 0.5) * mitig(ad))); if (Math.random() < 0.08) e = Math.round(e * 1.6); ah -= e; L.push(`${b.name} hits ${a.name} for ${e}.`); }
    aTurn = !aTurn;
  }
  const win = bh <= 0 || (ah > 0 && ah / maxhp(a) > bh / maxhp(b)); return { log: L, win, ahp: Math.max(1, ah) };
}
function warScore(p, t, gm) {
  const g = gangOf(p); if (!g || !KV.war) return 0; if (Date.now() - p.gangSince < JOIN_H * 3600e3) return -1;
  let pts = gangOf(t) ? (gm > 1 ? 4 : gm < 1 ? 1 : 3) : 1; const m = KV.war.members[p.gang] = KV.war.members[p.gang] || {}, pk = key(p.name);
  pts = Math.min(pts, WAR_MEMBER_CAP - (m[pk] || 0)); if (pts <= 0) return 0;
  m[pk] = (m[pk] || 0) + pts; KV.war.scores[p.gang] = (KV.war.scores[p.gang] || 0) + pts; return pts;
}
const isBanned = p => { if (!p.ban) return false; if (p.ban.until === 0 || p.ban.until > Date.now()) return true; delete p.ban; return false; };

const A = {
  hunt(p, b) {
    const idx = Number(b.mob);
    const mob = MOBS[idx];
    if (b.mob == null || b.mob === '' || !Number.isInteger(idx) || !mob) throw 'Unknown hunt.';
    const week = weekId();
    const energy = mob.energy || 10;
    if (p.lv < huntLevel(mob)) throw `Too strong! Need Lv${huntLevel(mob)}.`;
    if (mob.kind === 'weekly' && p.wardenWinWeek === week) throw 'You already defeated Neon Warden this week.';
    if (p.afk) throw 'You are busy with an AFK task.';
    if (p.energy < energy) throw `Not enough energy (${energy}).`;
    if (p.hp < maxhp(p) * 0.2) throw 'HP too low. Heal or rest.';

    p.energy -= energy;
    const { log } = fightHunt(p, mob, mob.hp);
    if (p.hp <= 0) {
      p.hp = 1;
      const lost = Math.floor(p.gold * 0.1);
      p.gold -= lost;
      log.push(`You were defeated and lost ${lost} gold.`);
      return { log };
    }

    const gold = ri(...mob.g);
    p.gold += gold;
    p.xp += mob.xp;
    p.wins++;
    const contractDay = dayKey();
    recordContract(p, 'hunt', contractDay);
    if (mob === CHROME_REVENANT) recordContract(p, 'revenant', contractDay);
    log.push(`Victory! +${mob.xp} XP, +${gold} gold.`);
    recoverHuntHp(p, log);
    if (mob.kind) {
      if (mob.kind === 'weekly') p.wardenWinWeek = week;
      addItem(p, mob.material);
      log.push(`Guaranteed drop: ${ITEMS[mob.material].n}.`);
      let roll = Math.random() * 100;
      for (const [item, chance] of mob.gearDrops) {
        if (roll < chance) {
          addItem(p, item);
          log.push(`${ITEMS[item].rarity.toUpperCase()} DROP: ${ITEMS[item].n}!`);
          break;
        }
        roll -= chance;
      }
    } else {
      if (Math.random() < 0.5) {
        const qty = ri(1, 2);
        addItem(p, 'scrap', qty);
        log.push(`Drop: ${qty}x Circuit Scrap`);
      }
      if (Math.random() < 0.08 + idx * 0.04) { addItem(p, 'core'); log.push('Rare drop: Jade Core!'); }
    }
    levelUp(p, log);
    return { log };
  },
  afk_start(p) { if (p.afk) throw 'Already on a task.'; p.afk = { start: Date.now() }; return {}; },
  afk_claim(p) {
    if (!p.afk) throw 'No active task.'; const mins = Math.min(AFK_CAP_MIN, Math.floor((Date.now() - p.afk.start) / 60000)); p.afk = null;
    const g = Math.round(mins * (1 + p.lv * 0.5)), x = Math.round(mins * (1 + p.lv * 0.3)), L = [`Task ended after ${mins} min: +${g} gold, +${x} XP.`];
    if (mins > 0) {
      if (p.tutorial) p.tutorial.afk = true;
      recordContract(p, 'net_run', dayKey());
    }
    p.gold += g; p.xp += x; const s = Math.floor(mins / 10), c = Math.floor(mins / 60); if (s) { addItem(p, 'scrap', s); L.push(`Found ${s}x Circuit Scrap.`); } if (c) { addItem(p, 'core', c); L.push(`Found ${c}x Jade Core.`); }
    levelUp(p, L); return { log: L };
  },
  contract_claim(p, b) {
    const id = b?.id;
    if (typeof id !== 'string' || !Object.hasOwn(DAILY_CONTRACTS, id)) throw 'Unknown contract.';
    const day = dayKey();
    if (b.day !== day) throw 'The daily contracts have reset. Open Contracts again to refresh.';
    const contract = DAILY_CONTRACTS[id];
    if (p.lv < contract.level) throw `Need Lv${contract.level}.`;
    const state = p.dailyContracts;
    if (state?.day !== day || (state.progress[id] || 0) < contract.target) throw 'Contract incomplete.';
    if (state.claimed[id]) throw 'Contract reward already claimed today.';
    state.claimed[id] = true;
    const payout = [];
    for (const [key, qty] of Object.entries(contract.reward)) {
      if (key === 'gold') { p.gold += qty; payout.push(`${qty} gold`); }
      else { addItem(p, key, qty); payout.push(`${qty}× ${ITEMS[key].n}`); }
    }
    return { log: [`Contract claimed: ${contract.title} · ${payout.join(', ')}.`] };
  },
  buy(p, b) { const k = b.key, it = ITEMS[k]; if (!SHOP.includes(k)) throw 'Not sold here.'; if (p.gold < it.price) throw 'Not enough gold.'; p.gold -= it.price; addItem(p, k); return { log: ['Bought ' + it.n] }; },
  sell(p, b) { const it = ITEMS[b.key]; if (!it || !p.inv[b.key]) throw 'No such item.'; addItem(p, b.key, -1); p.gold += Math.floor(it.price / 2); return { log: ['Sold ' + it.n + ' for ' + Math.floor(it.price / 2)] }; },
  equip(p, b) { const it = ITEMS[b.key]; if (!it || !p.inv[b.key]) throw 'No such item.'; if (it.type === 'weapon') { if (p.wep) addItem(p, p.wep); p.wep = b.key; } else if (it.type === 'armor') { if (p.arm) addItem(p, p.arm); p.arm = b.key; } else throw 'Cannot equip.'; addItem(p, b.key, -1); return { log: ['Equipped ' + it.n] }; },
  use(p, b) {
    const it = ITEMS[b.key]; if (!it || it.type !== 'use' || !p.inv[b.key]) throw 'Cannot use.'; addItem(p, b.key, -1);
    if (it.heal) {
      if (p.tutorial && p.hp < maxhp(p)) p.tutorial.heal = true;
      p.hp = Math.min(maxhp(p), p.hp + it.heal);
    } if (it.energy) p.energy = Math.min(MAX_ENERGY, p.energy + it.energy); return { log: ['Used ' + it.n] };
  },
  craft(p, b) {
    if (!Object.hasOwn(RECIPES, b.key)) throw 'Unknown recipe.';
    spendMaterials(p, RECIPES[b.key]);
    addItem(p, b.key);
    return { log: ['Crafted ' + ITEMS[b.key].n + '!'] };
  },
  forge(p, b) {
    const slot = b?.slot;
    if (slot !== 'wep' && slot !== 'arm') throw 'Choose a weapon or armor slot.';
    const key = p[slot];
    const item = ITEMS[key];
    if (!item || item.type !== (slot === 'wep' ? 'weapon' : 'armor')) throw 'Equip gear to upgrade it.';
    if (b.key !== key) throw 'Your equipped gear changed. Check the Forge before trying again.';
    const level = item.forgeLevel || 0;
    const cost = FORGE_COSTS[level];
    if (!cost) throw 'This gear is already at +3.';
    const upgraded = `${item.baseKey || key}+${level + 1}`;
    spendMaterials(p, cost);
    p[slot] = upgraded;
    for (const loadout of Object.values(p.loadouts || {})) {
      if (loadout[slot] === key) loadout[slot] = upgraded;
    }
    return { log: [`Forge complete: ${ITEMS[upgraded].n} (+${level + 1} Hunt ${slot === 'wep' ? 'ATK' : 'DEF'}).`] };
  },
  market_list(p, b, ctxTx) {
    const q = Math.max(1, b.qty | 0), pr = Math.floor(b.price); if (!Object.hasOwn(ITEMS, b.key) || (p.inv[b.key] || 0) < q) throw 'Not enough items.'; if (!(pr > 0 && pr <= 1e9)) throw 'Bad price.';
    addItem(p, b.key, -q); qRun(ctxTx, 'INSERT INTO market(seller,item,qty,price) VALUES(?,?,?,?)', [p.name, b.key, q, pr]); return { log: ['Listed on market.'] };
  },
  async market_buy(p, b, ctxTx) {
    const res = await ctxTx.sql.execute({ sql: 'SELECT * FROM market WHERE id=?', args: [b.id | 0] }), m = res.rows[0];
    if (!m) throw 'Listing gone.'; if (m.seller === p.name) throw 'Your own listing.';
    const cost = Number(m.price) * Number(m.qty); if (p.gold < cost) throw 'Not enough gold.'; p.gold -= cost; addItem(p, m.item, Number(m.qty));
    const s = P(m.seller); if (s) s.gold += Math.floor(cost * 0.95); qRun(ctxTx, 'DELETE FROM market WHERE id=?', [m.id]); return { log: ['Bought from market (5% tax to seller).'] };
  },
  async market_cancel(p, b, ctxTx) {
    const res = await ctxTx.sql.execute({ sql: 'SELECT * FROM market WHERE id=? AND seller=?', args: [b.id | 0, p.name] }), m = res.rows[0];
    if (!m) throw 'Not found.'; addItem(p, m.item, Number(m.qty)); qRun(ctxTx, 'DELETE FROM market WHERE id=?', [m.id]); return { log: ['Listing cancelled.'] };
  },
  chat(p, b, ctxTx) {
    if ((p.mute || 0) > Date.now()) throw 'You are muted.'; const t = String(b.msg || '').slice(0, 200).trim(); if (!t) throw 'Empty.'; const g = b.ch === 'gang' ? p.gang : null; if (b.ch === 'gang' && !g) throw 'You have no gang.';
    qRun(ctxTx, 'INSERT INTO chat(g,n,t,ts) VALUES(?,?,?,?)', [g, p.name, t, Date.now()]);
    qRun(ctxTx, 'DELETE FROM chat WHERE id < (SELECT COALESCE(MAX(id),0) - 500 FROM chat)'); return {};
  },
  pvp(p, b) {
    const t = P(b.target); if (!t || t === p) throw 'Invalid target.'; if (isBanned(t)) throw 'Invalid target.'; refresh(t); const now = Date.now(), tk = key(t.name);
    const revenge = (p.rev[tk] || 0) > now, cost = revenge ? REV_COST : PVP_COST;
    if (p.afk) throw 'You are busy with an AFK task.'; if (p.energy < cost) throw `Need ${cost} energy.`; if (p.hp < maxhp(p) * 0.3) throw 'HP too low (need 30%).';
    if (Math.abs(t.lv - p.lv) > 5) throw 'Target level is out of range (±5).'; if (p.gang && p.gang === t.gang) throw 'Cannot attack gang mate.';
    const tg = tierIdx(t.rep) - tierIdx(p.rep), mg = allowedGap(p);
    if (Math.abs(tg) > mg && !revenge) throw `Target tier is too far from yours (matchmaking: ±${mg} tier${mg > 1 ? 's' : ''}).`;
    if (t.shield > now) throw 'Target is under protection.'; if ((p.cd[tk] || 0) > now) throw 'You attacked this player recently (5 min cooldown).';
    t.hits = t.hits.filter(x => now - x < 3600e3); if (t.hits.length >= HITS_PER_HOUR) throw 'Target was attacked too often this hour.';
    const dk = dayKey(); if (p.day.d !== dk) p.day = { d: dk, n: 0, per: {} };
    if (p.day.n >= PVP_DAY_MAX) throw `Daily PvP limit reached (${PVP_DAY_MAX}).`; if ((p.day.per[tk] || 0) >= PVP_PER_TARGET_DAY) throw `Max ${PVP_PER_TARGET_DAY} attacks per target per day.`;
    p.energy -= cost; p.cd[tk] = now + 300000; p.day.n++; p.day.per[tk] = (p.day.per[tk] || 0) + 1;
    p.sf++; t.sf++; t.hits.push(now);
    if (revenge) delete p.rev[tk];
    const gap = t.lv - p.lv, gm = gap < -2 ? 0.25 : gap > 2 ? 1.25 : 1;
    const r = duel(p, t, Math.max(t.hp, Math.floor(maxhp(t) * 0.5))), L = r.log.slice(-8); p.hp = r.ahp;
    if (revenge) L.push('Revenge match! Lower energy cost.');
    if (r.win) {
      const cap = 30 + t.lv * 10, steal = Math.floor(Math.min(Math.floor(t.gold * 0.03), cap) * gm * (revenge ? 1.5 : 1)); t.gold -= steal; p.gold += steal;
      const rep = repGain(gap, tg); p.rep += rep; t.rep = Math.max(0, t.rep - 3); p.pw++; t.pl++; p.sw++; t.sl++; t.shield = now + SHIELD_MS; t.rev[key(p.name)] = now + 864e5;
      const xp = Math.round((15 + t.lv * 3) * gm); p.xp += xp; L.push(`VICTORY over ${t.name}! +${steal} gold, +${xp} XP, +${rep} rep.`); if (gm < 1) L.push('(Reduced rewards: target is much lower level.)');
      note(t, `${p.name} (Lv${p.lv}) defeated you and took ${steal} gold. You may take revenge for 24h at half energy.`);
      const pg = gangOf(p), tgg = gangOf(t); if (pg && tgg && pg !== tgg) pg.rep++;
      const w = warScore(p, t, gm); if (w > 0) L.push(`Gang war: +${w} points for ${pg.name}.`); else if (w < 0) L.push(`Gang war: you can score ${JOIN_H}h after joining your gang.`);
      levelUp(p, L);
    } else { const loss = repLoss(gap, tg); p.rep = Math.max(0, p.rep - loss); p.pl++; p.sl++; t.pw++; t.sw++; L.push(`DEFEAT. ${t.name} wins. -${loss} rep.`); note(t, `${p.name} (Lv${p.lv}) attacked you but lost.`); }
    return { log: L };
  },
  loadout_save(p, b) {
    const name = loadoutName(b);
    p.loadouts ||= {};
    p.loadouts[name] = { wep: p.wep || null, arm: p.arm || null };
    return { log: [`Saved ${LOADOUTS[name]} loadout.`] };
  },
  loadout_apply(p, b) {
    const name = loadoutName(b);
    const saved = p.loadouts?.[name];
    if (!saved) throw 'Save this loadout first.';
    for (const [slot, type] of [['wep', 'weapon'], ['arm', 'armor']]) {
      const item = saved[slot];
      if (item && (ITEMS[item]?.type !== type || (item !== p[slot] && !(p.inv[item] > 0)))) {
        throw `${ITEMS[item]?.n || type} is unavailable. Check your Bag or Market.`;
      }
    }
    for (const slot of ['wep', 'arm']) {
      const item = saved[slot] || null;
      if (p[slot] === item) continue;
      if (p[slot]) addItem(p, p[slot]);
      if (item) addItem(p, item, -1);
      p[slot] = item;
    }
    return { log: [`Equipped ${LOADOUTS[name]} loadout.`] };
  },
  raid_attack(p, b, ctxTx) {
    const g = gangOf(p);
    if (!g || !g.members.includes(p.name)) throw 'Join a gang to take part in the Raid.';
    const now = Date.now();
    const week = weekId(now);
    const day = dayKey(now);
    if (b?.gang !== p.gang || b.week !== week || b.day !== day) throw 'The raid has changed. Refresh before attacking.';
    if (p.lv < RAID_BOSS.level) throw `Need Lv${RAID_BOSS.level}.`;
    if (p.raidDay === day) throw 'You have already attacked a Gang Raid today.';
    const raid = raidState(g, week);
    if (!raid.hp) throw 'Your gang has already cleared this raid.';
    if (p.afk) throw 'You are busy with an AFK task.';
    if (p.energy < RAID_BOSS.energy) throw `Not enough energy (${RAID_BOSS.energy}).`;
    if (p.hp < maxhp(p) * 0.2) throw 'HP too low. Heal or rest.';

    p.energy -= RAID_BOSS.energy;
    p.raidDay = day;
    const { enemyHp, log } = fightHunt(p, RAID_BOSS, raid.hp, RAID_BOSS.rounds);
    const newHp = Math.max(0, enemyHp);
    const damage = raid.hp - newHp;
    raid.hp = newHp;
    let contribution = raid.contributors.find(row => row.name === p.name);
    if (!contribution) {
      contribution = { name: p.name, damage: 0 };
      raid.contributors.push(contribution);
    }
    contribution.damage += damage;
    g.raid = raid;

    log.push(`Raid contribution: ${damage} damage.`);
    if (p.hp === 0) { p.hp = 1; log.push('You were knocked out. Your damage still counts.'); }
    else recoverHuntHp(p, log);

    if (raid.hp === 0) {
      for (const { name } of raid.contributors) {
        reward(ctxTx, key(name), { kind: 'raid', label: `Gang Raid W${week} (${g.name})`, ...RAID_REWARD });
      }
      log.push('Siege Colossus defeated. Contributors can claim their rewards.');
    }
    return { log };
  },
  gang_create(p, b) {
    const n = String(b.name || '').trim(); if (p.gang) throw 'Already in a gang.'; if (!/^[A-Za-z0-9_ ]{3,16}$/.test(n)) throw 'Gang name: 3-16 letters/numbers.';
    if (G(n)) throw 'Gang name taken.'; if (p.gold < GANG_COST) throw `Need ${GANG_COST} gold.`; p.gold -= GANG_COST;
    const g = { name: n, leader: p.name, members: [p.name], bank: 0, level: 1, rep: 0, created: Date.now() }; UG.set(key(n), g); p.gang = key(n); p.gangSince = Date.now(); return { log: ['Gang "' + n + '" founded!'] };
  },
  gang_join(p, b) { if (p.gang) throw 'Already in a gang.'; const g = G(b.name); if (!g) throw 'Gang not found.'; if (g.members.length >= GANG_MAX) throw 'Gang is full.'; g.members.push(p.name); p.gang = key(g.name); p.gangSince = Date.now(); return { log: ['Joined ' + g.name] }; },
  gang_leave(p, b, ctxTx) {
    const g = gangOf(p); if (!g) throw 'No gang.';
    if (g.leader === p.name) { if (g.members.length > 1) throw 'Leader must kick everyone or transfer leadership first.'; delGang(p.gang, ctxTx); } else g.members = g.members.filter(m => m !== p.name);
    p.gang = null; return { log: ['You left the gang.'] };
  },
  gang_deposit(p, b) { const g = gangOf(p); if (!g) throw 'No gang.'; const a = Math.floor(b.amount); if (!(a > 0) || a > p.gold) throw 'Invalid amount.'; p.gold -= a; g.bank += a; return { log: ['Deposited ' + a + 'g to gang bank.'] }; },
  gang_withdraw(p, b) { const g = gangOf(p); if (!g || g.leader !== p.name) throw 'Leader only.'; const a = Math.floor(b.amount); if (!(a > 0) || a > g.bank) throw 'Invalid amount.'; g.bank -= a; p.gold += a; return { log: ['Withdrew ' + a + 'g.'] }; },
  gang_upgrade(p) { const g = gangOf(p); if (!g || g.leader !== p.name) throw 'Leader only.'; if (g.level >= 10) throw 'Max level.'; const c = 1000 * g.level; if (g.bank < c) throw `Gang bank needs ${c}g.`; g.bank -= c; g.level++; return { log: [`Gang upgraded to Lv${g.level}! All members: +${g.level * 2} ATK/DEF.`] }; },
  gang_kick(p, b) { const g = gangOf(p); if (!g || g.leader !== p.name) throw 'Leader only.'; const t = P(b.name); if (!t || t.gang !== p.gang || t === p) throw 'Invalid member.'; g.members = g.members.filter(m => m !== t.name); t.gang = null; note(t, 'You were kicked from ' + g.name); return { log: ['Kicked ' + t.name] }; },
  gang_transfer(p, b) { const g = gangOf(p); if (!g || g.leader !== p.name) throw 'Leader only.'; const t = P(b.name); if (!t || t.gang !== p.gang || t === p) throw 'Invalid member.'; g.leader = t.name; return { log: ['Leadership passed to ' + t.name] }; },
  async claim(p, b, ctxTx) {
    const k = key(p.name), R = await pending(ctxTx, k); if (!R.length) throw 'No rewards to claim.'; let g = 0, c = 0; R.forEach(r => { g += r.gold; c += r.core; });
    p.gold += g; addItem(p, 'core', c); qRun(ctxTx, 'DELETE FROM rewards WHERE pk=?', [k]); return { log: [`Rewards claimed (${R.length}): +${g} gold, +${c} Jade Core.`] };
  }
};
A.war_claim = A.claim;

// ---- account actions ----
const ACC = {
  change_password(p, b, ctx, ctxTx) {
    if (!verifyPw(p, b.old)) throw 'Current password is wrong.'; checkPw(b.new, p.name);
    p.salt = crypto.randomBytes(16).toString('hex'); p.hash = hashPw(b.new, p.salt);
    qRun(ctxTx, 'DELETE FROM sessions WHERE pk=? AND h!=?', [key(p.name), ctx.h]); audit(ctxTx, p.name, 'change_password', p.name, 'other sessions revoked');
    return { log: ['Password changed. Other devices were logged out.'] };
  },
  new_recovery(p, b, ctx, ctxTx) {
    if (!verifyPw(p, b.password)) throw 'Password is wrong.'; const code = setRecovery(p);
    audit(ctxTx, p.name, 'new_recovery', p.name); return { recovery: code };
  },
  logout_all(p, b, ctx, ctxTx) {
    qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [key(p.name)]); audit(ctxTx, p.name, 'logout_all', p.name); return { clear: true };
  }
};

// ---- admin actions ----
const dur = h => h > 0 ? Date.now() + h * 3600e3 : 0;
function adminHours(value, minimum) {
  if (!Number.isInteger(value) || value < minimum || value > 876000) throw 'Invalid number of hours.';
  return value;
}

const ADM = {
  async overview(p, b, ctxTx) {
    const day = Date.now() - 864e5, all = Array.from(UP.values());
    const [mktRes, sesRes, audRes] = await Promise.all([
      ctxTx.sql.execute('SELECT COUNT(*) c FROM market'),
      ctxTx.sql.execute({ sql: 'SELECT COUNT(*) c FROM sessions WHERE last>=?', args: [Date.now() - SESSION_DAYS * 864e5] }),
      ctxTx.sql.execute('SELECT ts,actor,action,target,detail FROM audit ORDER BY id DESC LIMIT 30')
    ]);
    const stats = {
      players: all.length,
      active24h: all.filter(x => (x.seen || 0) > day).length,
      gold: all.reduce((s, x) => s + (x.gold || 0), 0),
      gangs: UG.size,
      listings: Number(mktRes.rows[0].c),
      banned: all.filter(x => isBanned({ ...x })).length,
      sessions: Number(sesRes.rows[0].c),
      season: KV.season,
      week: KV.war && KV.war.week
    };
    return { stats, backupMode: LOCAL_DB ? 'local' : 'turso', backups: listBackups(), audit: audRes.rows, announce: KV.announce };
  },
  search(p, b) {
    const q = String(b.q || '').toLowerCase();
    return {
      players: Array.from(UP.values())
        .filter(x => x.name.toLowerCase().includes(q))
        .sort((a, b) => (b.seen || 0) - (a.seen || 0))
        .slice(0, 20)
        .map(x => ({ name: x.name, lv: x.lv, rep: x.rep, gold: x.gold, gang: x.gang, admin: !!x.admin, seen: x.seen || 0, banned: isBanned(x) ? (x.ban.until || 0) : null, reason: x.ban && x.ban.reason, muted: (x.mute || 0) > Date.now() }))
    };
  },
  ban(p, b, ctxTx) { const t = target(p, b.name); t.ban = { until: dur(adminHours(b.hours, 0)), reason: String(b.reason || '').slice(0, 100) }; qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [key(t.name)]); audit(ctxTx, p.name, 'ban', t.name, `${+b.hours || 0}h ${t.ban.reason}`); return { ok: `Banned ${t.name}` }; },
  unban(p, b, ctxTx) { const t = target(p, b.name); delete t.ban; audit(ctxTx, p.name, 'unban', t.name); return { ok: `Unbanned ${t.name}` }; },
  mute(p, b, ctxTx) { const t = target(p, b.name); t.mute = dur(adminHours(b.hours, 1)); audit(ctxTx, p.name, 'mute', t.name, `${+b.hours || 24}h`); return { ok: `Muted ${t.name}` }; },
  unmute(p, b, ctxTx) { const t = target(p, b.name); t.mute = 0; audit(ctxTx, p.name, 'unmute', t.name); return { ok: `Unmuted ${t.name}` }; },
  reset_pw(p, b, ctxTx) { const t = target(p, b.name); checkPw(b.password, t.name); t.salt = crypto.randomBytes(16).toString('hex'); t.hash = hashPw(b.password, t.salt); qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [key(t.name)]); audit(ctxTx, p.name, 'reset_pw', t.name); return { ok: `Password reset for ${t.name}; tell them to change it.` }; },
  revoke(p, b, ctxTx) { const t = target(p, b.name); qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [key(t.name)]); audit(ctxTx, p.name, 'revoke_sessions', t.name); return { ok: `Logged out ${t.name} everywhere` }; },
  grant_gold(p, b, ctxTx) { const t = target(p, b.name, true), a = Math.floor(+b.amount); if (!(Math.abs(a) > 0 && Math.abs(a) <= 1e6)) throw 'Amount must be between -1,000,000 and 1,000,000.'; t.gold = Math.max(0, t.gold + a); audit(ctxTx, p.name, 'grant_gold', t.name, `${a} ${String(b.reason || '').slice(0, 100)}`); return { ok: `${a > 0 ? '+' : ''}${a} gold for ${t.name}` }; },
  announce(p, b, ctxTx) { const t = String(b.text || '').trim().slice(0, 200); KV.announce = t ? { text: t, ts: Date.now(), by: p.name } : null; audit(ctxTx, p.name, 'announce', '', t); return { ok: t ? 'Announcement set' : 'Announcement cleared' }; }
};
function target(admin, name, allowAdmin) { const t = P(name); if (!t) throw 'Player not found.'; if (t.admin && !allowAdmin && t !== admin) throw 'Cannot do this to another admin.'; if (t === admin && !allowAdmin) throw 'Cannot do this to yourself.'; return t; }

function warView(p) {
  const w = KV.war, now = Date.now(), mine = p.gang && w.members[p.gang] ? w.members[p.gang][key(p.name)] || 0 : 0;
  return {
    week: w.week, endsIn: Math.max(0, weekEnd(w.week) - now), prizes: WAR_PRIZES, minMembers: WAR_MIN_MEMBERS, minPoints: WAR_MIN_POINTS, memberCap: WAR_MEMBER_CAP,
    standings: Object.entries(w.scores).filter(([k]) => G(k)).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, s]) => ({ name: G(k).name, points: s, members: G(k).members.length, ok: s >= WAR_MIN_POINTS && G(k).members.length >= WAR_MIN_MEMBERS })),
    mine, myGangPoints: p.gang ? w.scores[p.gang] || 0 : 0, last: KV.lastWar, joinWait: p.gang ? Math.max(0, JOIN_H * 3600e3 - (now - p.gangSince)) : 0
  };
}
async function seasonView(p, ctxTx, seasonRolled) {
  const result = seasonRolled ? { rows: [] } : await ctxTx.sql.execute({
    sql: `WITH ranked AS (
      SELECT k, name, lv, gang, rep, sw, sl,
        ROW_NUMBER() OVER (ORDER BY rep DESC, sw DESC, rowid) AS rank,
        COUNT(*) OVER () AS qualified
      FROM players WHERE sf>=?
    )
    SELECT * FROM ranked WHERE rank<=20 OR k=? ORDER BY rank`,
    args: [MIN_FIGHTS, key(p.name)]
  });
  const board = result.rows.filter(row => Number(row.rank) <= 20);
  const mine = result.rows.find(row => row.k === key(p.name));
  return {
    no: KV.season.no, endsIn: Math.max(0, seasonEnd(KV.season.id) - Date.now()), weeks: SEASON_WEEKS, minFights: MIN_FIGHTS, carry: CARRY, tiers: TIERS, rankPrizes: RANK_PRIZES, top10: TOP10_PRIZE,
    board: board.map(x => ({ rank: Number(x.rank), name: x.name, lv: x.lv, rep: x.rep, tier: tierOf(x.rep).n, w: x.sw, l: x.sl, gang: G(x.gang) ? G(x.gang).name : null })),
    myRank: mine ? Number(mine.rank) : null, qualified: Number(result.rows[0]?.qualified || 0), last: KV.lastSeason
  };
}
async function stateView(p, ctxTx, seasonRolled) {
  const mePlayer = { ...p };
  const huntWeek = weekId();
  refresh(mePlayer);
  const me = await view(mePlayer, ctxTx), mg = allowedGap(p), ti = tierIdx(p.rep), dk = dayKey();
  const arena = arenaRows(p, mg).map(x => {
    const opponent = { ...x };
    refresh(opponent);
    const k = key(x.name), tg = tierIdx(x.rep) - ti, gap = x.lv - p.lv;
    return { name: x.name, lv: x.lv, tier: tierOf(x.rep).n, tg, gang: G(x.gang) ? G(x.gang).name : null, odds: odds(mePlayer, opponent), win: repGain(gap, tg), lose: repLoss(gap, tg), protected: x.shield > Date.now(), busy: x.hits.filter(h => Date.now() - h < 3600e3).length >= HITS_PER_HOUR, cd: Math.max(0, (p.cd[k] || 0) - Date.now()), revenge: (p.rev[k] || 0) > Date.now(), left: PVP_PER_TARGET_DAY - (p.day.d === dk ? (p.day.per[k] || 0) : 0) };
  });
  const [mktRes, chatRes, gchatRes, pend, rank, season] = await Promise.all([
    ctxTx.sql.execute('SELECT id,seller,item AS key,qty,price FROM market ORDER BY id DESC LIMIT 100'),
    ctxTx.sql.execute('SELECT n,t FROM chat WHERE g IS NULL ORDER BY id DESC LIMIT 30'),
    p.gang ? ctxTx.sql.execute({ sql: 'SELECT n,t FROM chat WHERE g=? ORDER BY id DESC LIMIT 30', args: [p.gang] }) : Promise.resolve({ rows: [] }),
    pending(ctxTx, key(p.name)),
    ctxTx.sql.execute("SELECT name, lv, json_extract(data, '$.wins') AS wins FROM players ORDER BY lv DESC, xp DESC, rowid LIMIT 10"),
    seasonView(p, ctxTx, seasonRolled)
  ]);
  const gangs = Array.from(UG.values()).sort((a, b) => b.rep - a.rep).slice(0, 10).map(g => ({ name: g.name, level: g.level, rep: g.rep, leader: g.leader, n: g.members.length, max: GANG_MAX }));
  return {
    me, announce: KV.announce, market: mktRes.rows, shop: SHOP, mobs: MOBS.filter(mob => !mob.kind),
    specialHunts: MOBS.map((mob, index) => mob.kind ? specialHunt(mob, index) : null).filter(Boolean),
    weeklyHunt: { cleared: p.wardenWinWeek === huntWeek, resetsAt: weekEnd(huntWeek) },
    recipes: RECIPES, forgeCosts: FORGE_COSTS, gangRaid: gangRaidView(p), war: warView(p), season, pending: pend,
    chat: chatRes.rows.reverse(), gchat: gchatRes.rows.reverse(), rank: rank.rows, match: { gap: mg, min: MM_MIN_POOL }, arena, gangs, gangCost: GANG_COST
  };
}

// ================= CLI =================
async function runCli() {
  const [cmd, a, b] = process.argv.slice(2);
  const withP = (name, fn) => tx(ctxTx => { const p = P(name); if (!p) throw `Player "${name}" not found`; return fn(p, ctxTx); });
  try {
    if (cmd === 'admin' && ['grant', 'revoke'].includes(a)) {
      await withP(b, (p, ctxTx) => { p.admin = a === 'grant' ? true : undefined; if (a === 'revoke') delete p.admin; audit(ctxTx, 'cli', 'admin_' + a, p.name); });
      console.log(`Admin ${a}ed: ${b}`);
    } else if (cmd === 'reset-password') {
      await withP(a, (p, ctxTx) => { checkPw(b, p.name); p.salt = crypto.randomBytes(16).toString('hex'); p.hash = hashPw(b, p.salt); qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [key(p.name)]); audit(ctxTx, 'cli', 'reset_pw', p.name); });
      console.log('Password reset for', a);
    } else if (cmd === 'unban') {
      await withP(a, (p, ctxTx) => { delete p.ban; audit(ctxTx, 'cli', 'unban', p.name); });
      console.log('Unbanned', a);
    } else if (cmd === 'stats') {
      console.log(await tx(ctxTx => ADM.overview(null, {}, ctxTx)));
    } else if (cmd === 'backup') {
      console.log(await backupNow());
    } else {
      console.log('Commands: admin grant <name> | admin revoke <name> | reset-password <name> <newpass> | unban <name> | stats | backup');
      process.exit(1);
    }
  } catch (e) { console.error('Error:', e); process.exit(1); }
  process.exit(0);
}

// ================= HTTP =================
const cookieOf = req => { const m = (req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + COOKIE + '=([a-f0-9]+)')); return m && m[1]; };
const tokenOf = req => cookieOf(req) || (req.headers.authorization || '').replace('Bearer ', '');
const clientIp = req => { if (TRUST_PROXY) { const x = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean); if (x.length) return x[x.length - 1]; } return req.socket.remoteAddress; };
const isSecure = req => !!req.socket.encrypted || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
const secHeaders = req => {
  const h = {
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' https://trugate.net https://*.trugate.net; base-uri 'none'; form-action 'self'"
  };
  if (isSecure(req)) h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains'; return h;
};
const setCookie = (req, token, clear) => {
  const secure = isSecure(req) || Boolean(E.RENDER);
  const sameSite = secure ? 'SameSite=None; Secure' : 'SameSite=Lax';
  return `${COOKIE}=${clear ? '' : token}; Path=/; HttpOnly; ${sameSite}; Max-Age=${clear ? 0 : SESSION_DAYS * 86400}`;
};
const dummySalt = crypto.randomBytes(16).toString('hex');

function reply(req, res, c, o, extra = {}) { const h = { ...secHeaders(req), 'Content-Type': 'application/json' }; if (extra.cookie) h['Set-Cookie'] = extra.cookie; res.writeHead(c, h); res.end(JSON.stringify(o)); }

async function handle(req, url, b, ip, ctxTx) {
  const ex = {};
  if (url === '/api/register') {
    const n = String(b.name || '').trim(); if (!/^[A-Za-z0-9_]{3,16}$/.test(n)) throw 'Name: 3-16 letters/numbers.'; if (RESERVED.includes(key(n))) throw 'That name is reserved.';
    checkPw(b.password, n); const L = (regLog.get(ip) || []).filter(t => Date.now() - t < 3600e3); if (L.length >= REG_PER_HOUR) throw 'Too many registrations from this network. Try later.';
    if (P(n)) throw 'Name taken.'; const salt = crypto.randomBytes(16).toString('hex');
    const p = { name: n, salt, hash: hashPw(b.password, salt), lv: 1, xp: 0, hp: 115, gold: 50, energy: MAX_ENERGY, ts: Date.now(), wep: null, arm: null, inv: { tea: 2 }, afk: null, tutorial: { heal: false, afk: false }, wins: 0, created: Date.now(), seen: Date.now() }; ensure(p);
    const code = setRecovery(p); UP.set(key(n), p); L.push(Date.now()); regLog.set(ip, L); ex.cookie = setCookie(req, await newSession(ctxTx, key(n))); return [200, { recovery: code }, ex];
  }
  if (url === '/api/login') {
    const name = String(b.name || ''), k = key(name); throttle(k + '|' + ip); throttle('ip|' + ip);
    const p = P(name), ok = p ? verifyPw(p, b.password) : (checkHash(b.password || '', dummySalt, ''), false);
    if (!ok) { failed(k + '|' + ip, 5); failed('ip|' + ip, 20); throw 'Wrong name or password.'; }
    if (isBanned(p)) throw `Account banned${p.ban.reason ? ': ' + p.ban.reason : ''}${p.ban.until ? ' (until ' + new Date(p.ban.until).toISOString().slice(0, 16).replace('T', ' ') + ' UTC)' : ' (permanent)'}.`;
    fails.delete(k + '|' + ip); p.seen = Date.now(); ex.cookie = setCookie(req, await newSession(ctxTx, k)); return [200, { ok: true }, ex];
  }
  if (url === '/api/recover') {
    const name = String(b.name || ''), k = key(name); throttle('rec|' + k + '|' + ip); throttle('ip|' + ip);
    const p = P(name), ok = p && p.rec ? checkHash(normRec(b.code), p.rec.salt, p.rec.hash) : (checkHash('x', dummySalt, ''), false);
    if (!ok) { failed('rec|' + k + '|' + ip, 5); failed('ip|' + ip, 20); throw 'Name or recovery code is wrong.'; }
    if (isBanned(p)) throw 'Account banned.'; checkPw(b.password, p.name); p.salt = crypto.randomBytes(16).toString('hex'); p.hash = hashPw(b.password, p.salt);
    qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [k]); const code = setRecovery(p); audit(ctxTx, p.name, 'recover', '', ip); fails.delete('rec|' + k + '|' + ip);
    ex.cookie = setCookie(req, await newSession(ctxTx, k)); return [200, { recovery: code }, ex];
  }
  if (url === '/api/logout') { const t = cookieOf(req); if (t) qRun(ctxTx, 'DELETE FROM sessions WHERE h=?', [sha(t)]); ex.cookie = setCookie(req, '', true); return [200, { ok: true }, ex]; }

  const tok = tokenOf(req);
  const p = await sessionPlayer(ctxTx, tok); if (!p) return [401, { error: 'Please login.' }, { cookie: tok ? setCookie(req, '', true) : undefined }];
  if (isBanned(p)) { qRun(ctxTx, 'DELETE FROM sessions WHERE pk=?', [key(p.name)]); return [403, { error: 'Account banned.' }, { cookie: setCookie(req, '', true) }]; }
  if (Date.now() - (p.seen || 0) > 60000) p.seen = Date.now();
  const ctx = { h: sha(tok) };
  const seasonRolled = KV.season?.id !== seasonId();
  rollover(ctxTx);
  await flushSql(ctxTx);

  if (url === '/api/state') return [200, await stateView(p, ctxTx, seasonRolled), ex];
  if (url === '/api/admin/backup') return p.admin ? [200, {}, { backup: true }] : [403, { error: 'Forbidden' }, ex];
  let m = url.match(/^\/api\/do\/(\w+)$/);
  if (m && Object.hasOwn(A, m[1])) {
    refresh(p);
    if (p.energy >= MAX_ENERGY) p.ts = Date.now();
    const result = await A[m[1]](p, b, ctxTx);
    await flushSql(ctxTx);
    return [200, { ...result, me: await view(p, ctxTx) }, ex];
  }
  if ((m = url.match(/^\/api\/account\/(\w+)$/))) {
    if (!Object.hasOwn(ACC, m[1])) return [404, { error: 'Unknown' }, ex];
    const r = await ACC[m[1]](p, b, ctx, ctxTx); if (r.clear) ex.cookie = setCookie(req, '', true); await flushSql(ctxTx); const display = { ...p }; refresh(display); return [200, { ...r, me: await view(display, ctxTx) }, ex];
  }
  if ((m = url.match(/^\/api\/admin\/(\w+)$/))) {
    if (!p.admin) return [403, { error: 'Forbidden' }, ex];
    if (!Object.hasOwn(ADM, m[1])) return [404, { error: 'Unknown' }, ex];
    return [200, await ADM[m[1]](p, b, ctxTx), ex];
  }
  return [404, { error: 'Unknown' }, ex];
}

const rate = Object.create(null);
setInterval(() => {
  const cutoff = Date.now() - 1000;
  for (const ip in rate) if (rate[ip].at(-1) < cutoff) delete rate[ip];
}, 60000).unref();
function app(req, res) {
  const ip = clientIp(req), now = Date.now();
  if (FORCE_HTTPS && !isSecure(req)) { res.writeHead(301, { Location: 'https://' + (req.headers.host || '') + req.url }); return res.end(); }
  rate[ip] = (rate[ip] || []).filter(t => now - t < 1000); if (rate[ip].push(now) > 10) return reply(req, res, 429, { error: 'Slow down' });
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && !url.startsWith('/api')) {
    const f = url === '/' ? 'index.html' : url.slice(1).replace(/\.\./g, ''); const fp = path.join(__dirname, 'public', f);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) { res.writeHead(404, secHeaders(req)); return res.end(); }
    res.writeHead(200, { ...secHeaders(req), 'Content-Type': fp.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain' }); return res.end(fs.readFileSync(fp));
  }
  const download = req.method === 'GET' && url.match(/^\/api\/admin\/backup\/([^/]+)$/);
  if (download && req.headers['x-requested-with'] !== 'cd') return reply(req, res, 403, { error: 'Bad request' });
  if (req.method !== 'POST' && !(req.method === 'GET' && (url === '/api/state' || download))) return reply(req, res, 405, { error: 'Method not allowed' });
  if (req.method === 'POST' && req.headers['x-requested-with'] !== 'cd') return reply(req, res, 403, { error: 'Bad request' });
  let body = ''; req.on('data', d => { body += d; if (body.length > 1e4) req.destroy(); });
  req.on('end', async () => {
    try {
      const b = body ? JSON.parse(body) : {};
      const stateToken = url === '/api/state' ? tokenOf(req) : undefined;
      if (url === '/api/state' && !stateToken) return reply(req, res, 401, { error: 'Please login.' });
      const [c, o, ex] = await tx(ctxTx => handle(req, download ? '/api/admin/backup' : url, b, ip, ctxTx), stateToken);
      if (ex?.backup) {
        if (download) {
          const name = download[1];
          if (!LOCAL_DB || !backupName.test(name)) return reply(req, res, 404, { error: 'Backup not found.' });
          const stream = fs.createReadStream(path.join(BACKUP_DIR, name));
          stream.once('error', () => {
            if (res.headersSent) res.destroy();
            else reply(req, res, 404, { error: 'Backup not found.' });
          });
          res.once('close', () => stream.destroy());
          stream.once('open', () => {
            res.writeHead(200, { ...secHeaders(req), 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${name}"` });
            stream.pipe(res);
          });
          return;
        }
        return reply(req, res, 200, { ok: 'Created ' + await backupNow() });
      }
      reply(req, res, c, o, ex || {});
    } catch (e) {
      reply(req, res, typeof e === 'string' || e instanceof SyntaxError ? 400 : 503, { error: typeof e === 'string' ? e : e instanceof SyntaxError ? 'Invalid JSON' : 'Game service is temporarily unavailable.' });
      if (typeof e !== 'string') console.error(e);
    }
  });
}

(async () => {
  await initDb();
  if (process.argv[2]) return runCli();
  await tx(rollover);
  setInterval(() => tx(rollover).catch(console.error), 60000);
  if (LOCAL_DB && Number.isFinite(BACKUP_HOURS) && BACKUP_HOURS > 0) {
    setInterval(() => backupNow().catch(console.error), Math.max(1000, Math.min(2147483647, BACKUP_HOURS * 3600e3))).unref();
  }

  let server;
  if (TLS_CERT && TLS_KEY) {
    server = https.createServer({ cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) }, app);
    if (E.HTTP_REDIRECT_PORT) http.createServer((q, s) => { s.writeHead(301, { Location: 'https://' + String(q.headers.host || '').replace(/:\d+$/, '') + (PORT === 443 ? '' : ':' + PORT) + q.url }); s.end(); }).listen(+E.HTTP_REDIRECT_PORT);
  } else server = http.createServer(app);
  server.listen(PORT, () => console.log(`Cyber Dynasty PBBG on ${TLS_CERT ? 'https' : 'http'}://localhost:${PORT}` + (TRUST_PROXY ? ' (behind proxy)' : '')));
})();