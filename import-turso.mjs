import 'dotenv/config';
import fs from 'node:fs/promises';
import { createClient } from '@libsql/client';

const { TURSO_DATABASE_URL, TURSO_AUTH_TOKEN } = process.env;
const file = process.argv[2];
if (!TURSO_DATABASE_URL || !TURSO_AUTH_TOKEN || !file) {
  console.error('Set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN, then run: node import-turso.mjs /path/to/private-dump.sql');
  process.exitCode = 1;
} else {
  const sql = await fs.readFile(file, 'utf8');
  const db = createClient({ url: TURSO_DATABASE_URL, authToken: TURSO_AUTH_TOKEN });
  try {
    await db.executeMultiple(sql);
    console.log('Import selesai.');
  } finally {
    db.close();
  }
}
