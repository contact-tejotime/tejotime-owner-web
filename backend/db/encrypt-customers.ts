/**
 * Converts existing customer names and phone numbers to and from their encrypted form
 * (docs/customer-data-encryption.md). The API encrypts what it saves; this is for the rows that were
 * there before.
 *
 *   npm run encrypt:customers                 only counts, changes nothing
 *   npm run encrypt:customers -- --apply      encrypts what is still plain
 *   npm run encrypt:customers -- --decrypt    back to plain, for going back to an older version
 *
 * Needs DATABASE_URL and ENCRYPTION_DATA_KEY, the API's own. Safe to run again, and while the API runs:
 * a row is changed only if it still holds what was read, so nothing saved meanwhile is lost.
 * Prints counts and row ids, never a name or a number.
 */
import 'dotenv/config';
import { Client } from 'pg';
import { pgSsl } from '../src/db/ssl';
import { createCustomerCrypto, isSealed, parseCustomerDataKey, type CustomerCrypto } from '../src/lib/customer-crypto';

const BATCH = 500;

/** A phone's encrypted form is always the same, everything else's never is (see customer-crypto.ts). */
type Kind = 'text' | 'phone';

const TABLES: { table: string; columns: Record<string, Kind> }[] = [
  { table: 'customer', columns: { name: 'text', phone: 'phone' } },
  { table: 'appointment', columns: { customer_name: 'text', customer_phone: 'phone' } },
  { table: 'queue_entry', columns: { customer_name: 'text', customer_phone: 'phone' } },
  { table: 'appointment_series', columns: { customer_name: 'text', customer_phone: 'phone' } },
  { table: 'notification', columns: { body: 'text', to_address: 'phone' } },
];

type Mode = 'count' | 'apply' | 'decrypt';

interface Result {
  rows: number;
  plain: number;
  sealed: number;
  /** Encrypted values this key can't open. */
  unreadable: number;
  changed: number;
  /** Ids left alone because another row already holds that phone number. */
  clashes: string[];
}

/** `unreadable`: encrypted with another key, or damaged. */
function stateOf(crypto: CustomerCrypto, value: string): 'plain' | 'sealed' | 'unreadable' {
  if (!isSealed(value)) return 'plain';
  try {
    crypto.unseal(value);
    return 'sealed';
  } catch {
    return 'unreadable';
  }
}

/** What `value` should become, or the value itself when there is nothing to do. */
function convert(crypto: CustomerCrypto, mode: Mode, kind: Kind, value: string | null): string | null {
  if (!value || mode === 'count') return value;
  const state = stateOf(crypto, value);
  if (mode === 'apply' && state === 'plain') return kind === 'phone' ? crypto.sealPhone(value) : crypto.seal(value);
  if (mode === 'decrypt' && state === 'sealed') return crypto.unseal(value);
  return value;
}

async function processTable(
  client: Client,
  crypto: CustomerCrypto,
  mode: Mode,
  { table, columns }: (typeof TABLES)[number],
): Promise<Result> {
  const names = Object.keys(columns);
  const result: Result = { rows: 0, plain: 0, sealed: 0, unreadable: 0, changed: 0, clashes: [] };
  // Never bumps updated_at: nothing about the customer changed.
  const update =
    `update ${table} set ${names.map((c, i) => `${c} = $${i + 2}`).join(', ')}` +
    ` where id = $1 and ${names.map((c, i) => `${c} is not distinct from $${i + 2 + names.length}`).join(' and ')}`;

  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const { rows } = await client.query(
      `select id, ${names.join(', ')} from ${table} where id > $1 order by id limit ${BATCH}`,
      [after],
    );
    if (rows.length === 0) return result;
    after = rows[rows.length - 1].id;

    for (const row of rows) {
      result.rows += 1;
      const before: (string | null)[] = names.map((c) => row[c]);
      for (const value of before) if (value) result[stateOf(crypto, value)] += 1;

      const next = names.map((c) => convert(crypto, mode, columns[c], row[c]));
      if (next.every((value, i) => value === before[i])) continue;

      // One row per transaction: holding several could deadlock with a checkout on the running API.
      try {
        const { rowCount } = await client.query(update, [row.id, ...next, ...before]);
        result.changed += rowCount ?? 0;
      } catch (err) {
        // The same customer twice, once plain and once encrypted. Which one to keep is a person's call.
        if ((err as { code?: string }).code !== '23505') throw err;
        result.clashes.push(row.id);
      }
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some((a) => a !== '--apply' && a !== '--decrypt')) {
    throw new Error('Usage: npm run encrypt:customers [-- --apply | -- --decrypt]');
  }
  const mode: Mode = args[0] === '--apply' ? 'apply' : args[0] === '--decrypt' ? 'decrypt' : 'count';

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  const key = parseCustomerDataKey(process.env.ENCRYPTION_DATA_KEY ?? '');
  if (!key) throw new Error('ENCRYPTION_DATA_KEY is required: 32 random bytes in base64, the same one the API uses');
  const crypto = createCustomerCrypto(key);

  const client = new Client({ connectionString: url, ssl: pgSsl(url) });
  await client.connect();
  try {
    // Which database this is about to change, so a wrong DATABASE_URL is seen straight away.
    const { hostname, pathname } = new URL(url);
    console.log(`Database ${hostname}${pathname}: ${mode === 'count' ? 'counting only, nothing is changed' : mode}`);

    // Always counted first. A wrong key must not be found out halfway: it would leave customers
    // encrypted with two different keys.
    let unreadable = 0;
    for (const t of TABLES) {
      const r = await processTable(client, crypto, 'count', t);
      unreadable += r.unreadable;
      console.log(
        `  ${t.table}: ${r.rows} rows, ${r.plain} plain values, ${r.sealed} encrypted` +
          (r.unreadable ? `, ${r.unreadable} NOT READABLE WITH THIS KEY` : ''),
      );
    }
    if (unreadable > 0) {
      throw new Error(`${unreadable} encrypted values can't be opened with this ENCRYPTION_DATA_KEY. Nothing was changed.`);
    }
    if (mode === 'count') return;

    console.log(mode === 'apply' ? 'Encrypting:' : 'Decrypting:');
    let clashes = 0;
    for (const t of TABLES) {
      const r = await processTable(client, crypto, mode, t);
      clashes += r.clashes.length;
      console.log(`  ${t.table}: ${r.changed} rows changed`);
      for (const id of r.clashes) console.log(`    left alone, another row has this phone number: ${t.table} ${id}`);
    }
    if (clashes > 0) process.exitCode = 1;
    console.log('Done. Run it again without a flag to check what is left.');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
