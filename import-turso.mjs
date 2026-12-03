import fs from 'node:fs';
import { createClient } from '@libsql/client';

const db = createClient({
  url: 'libsql://cdpbbg-trugate.aws-ap-southeast-1.turso.io',
  authToken: 'eyJhbGciOiJFZERTQSIsInR5cCI6IkpXVCJ9.eyJhIjoicnciLCJpYXQiOjE3OTYyODgzMTYsImlkIjoiMDFhMjNiMWMtNjMwMS03NzU0LWE0ZTEtMzJhMGEyN2Y1MjQ5Iiwia2lkIjoidWFQcktlWUVxQ0pLX3BWRVoxN1pQYS14XzZtVmdTNldJbkpoN2p4d05mYyIsInJpZCI6IjJkZjNhZTZkLTEwOTctNDlhYy1iYzdiLTY3MTI3ODRjMDk4MiJ9.2G7q5UqqR_dH0h7wwyLIO9p71PrRLh0otWxPTlPs1XfrzXEA8bIGQjoXltt7cVJIf_XYbKvxWPrM4tIT_BPXDQ',
});

const sql = fs.readFileSync('./dump.sql', 'utf8');
await db.executeMultiple(sql);
console.log('Import selesai!');