import { Readable } from 'node:stream';
import { parse } from 'csv-parse';

/**
 * Reading and writing CSV for MailCRM's lead import and export (docs/mailcrm.md §Leads), with
 * Quickly's csv_import.py rules: the first row is the header and must have an `email` column,
 * values are trimmed, the email is lowercased, and every other column becomes a custom field under
 * its own header (case kept). The reserved columns (`status`, `interest`,
 * `email_verification_status`) set the enrollment instead.
 */

export const IMPORT_MAX_BYTES = 25 * 1024 * 1024;
export const CSV_TOO_LARGE = 'CSV is larger than 25 MB; split the file';
export const EMAIL_MAX_LEN = 255;
const NAME_MAX_LEN = 255;
const RESERVED = new Set(['email', 'name', 'status', 'interest', 'email_verification_status']);
const CANDIDATE_DELIMITERS = [',', ';', '\t', '|'];

export class CsvImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CsvImportError';
  }
}

/** Count `ch` in a line, outside double quotes. */
function countOutsideQuotes(line: string, ch: string): number {
  let n = 0;
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') quoted = !quoted;
    else if (c === ch && !quoted) n++;
  }
  return n;
}

/**
 * The delimiter, guessed from the first 4096 bytes as Quickly did: the candidate that appears most
 * in the header row (and as often in the next row, when there is one). A one-column file, or
 * nothing recognisable, is comma-separated.
 */
export function sniffDelimiter(sample: string): string {
  const lines = sample.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/).filter((l) => l.trim() !== '');
  const header = lines[0] ?? '';
  const second = lines[1];
  let best = ',';
  let bestCount = 0;
  for (const d of CANDIDATE_DELIMITERS) {
    const n = countOutsideQuotes(header, d);
    if (n === 0) continue;
    // A delimiter the next row does not share is more likely punctuation inside a value.
    const consistent = second === undefined || countOutsideQuotes(second, d) === n;
    const score = consistent ? n + 1000 : n;
    if (score > bestCount) {
      best = d;
      bestCount = score;
    }
  }
  return best;
}

export interface CsvLeadRow {
  /** The file's row number; the header is row 1. */
  rowNum: number;
  email: string;
  name: string;
  customData: Record<string, string>;
  /** Every cell by header, for the reserved columns. */
  cells: Record<string, string>;
}

function decode(buf: Buffer): string {
  return buf.toString('utf8');
}

/** The value of a column matched without regard to case; null when blank or missing. */
export function cell(cells: Record<string, string>, nameLower: string): string | null {
  for (const [h, v] of Object.entries(cells)) {
    if (h.toLowerCase() === nameLower) return v ? v : null;
  }
  return null;
}

/**
 * The file's data rows, one at a time. Throws CsvImportError for an empty file, a missing email
 * column, or a row the parser cannot read ("CSV could not be read at row N: …").
 */
export async function* readCsvLeads(buf: Buffer): AsyncGenerator<CsvLeadRow> {
  const text = decode(buf);
  const delimiter = sniffDelimiter(text.slice(0, 4096));
  const parser = Readable.from([text]).pipe(
    parse({
      bom: true,
      delimiter,
      relax_column_count: true,
      relax_quotes: true,
      skip_empty_lines: true,
      max_record_size: 1_000_000,
    }),
  );
  let headers: string[] | null = null;
  let rowNum = 1;
  try {
    for await (const record of parser as AsyncIterable<string[]>) {
      if (!headers) {
        headers = record.map((h) => (h ?? '').trim());
        if (!headers.some((h) => h)) throw new CsvImportError('CSV file appears to be empty or has no headers');
        if (!headers.some((h) => h.toLowerCase() === 'email')) throw new CsvImportError("CSV must have an 'email' column");
        continue;
      }
      rowNum += 1;
      const cells: Record<string, string> = {};
      headers.forEach((h, i) => {
        if (!h) return;
        // A later column with the same header wins, as with Python's DictReader.
        cells[h] = (record[i] ?? '').trim();
      });
      const email = (cell(cells, 'email') ?? '').trim().toLowerCase();
      const name = (cell(cells, 'name') ?? '').slice(0, NAME_MAX_LEN);
      const customData: Record<string, string> = {};
      for (const h of headers) {
        if (h && !RESERVED.has(h.toLowerCase()) && cells[h]) customData[h] = cells[h];
      }
      yield { rowNum, email, name, customData, cells };
    }
  } catch (err) {
    if (err instanceof CsvImportError) throw err;
    // The parser reads ahead of this loop (the whole file is one chunk), so the row it stopped at
    // comes from the parser: `records` is how many it had read, the header included.
    const read = (err as { records?: unknown }).records;
    const row = typeof read === 'number' ? read + 1 : rowNum + 1;
    throw new CsvImportError(`CSV could not be read at row ${row}: ${(err as Error).message}`);
  }
  if (!headers) throw new CsvImportError('CSV file appears to be empty or has no headers');
}

/** Only the header: refuses a file before it is queued for a background import. */
export async function checkCsvHeader(buf: Buffer): Promise<void> {
  const rows = readCsvLeads(buf);
  try {
    await rows.next();
  } finally {
    await rows.return(undefined);
  }
}

/** Why an address cannot be imported: blank, too long, a NUL byte (Postgres refuses it), or no @. */
export function emailProblem(email: string): 'empty' | 'invalid' | null {
  if (!email) return 'empty';
  if (email.length > EMAIL_MAX_LEN || email.includes('\u0000') || !email.includes('@')) return 'invalid';
  return null;
}

// ---- Writing ----

/** One CSV line (RFC 4180): quoted when it holds a comma, quote or line break. */
export function csvLine(values: unknown[]): string {
  return (
    values
      .map((v) => {
        const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
        return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      })
      .join(',') + '\r\n'
  );
}

/** A file name safe for Content-Disposition: Quickly's `leads_<name, 30 chars>.csv`. */
export function exportFileName(campaignName: string): string {
  const safe = campaignName.replace(/ /g, '_').replace(/\//g, '_').slice(0, 30).replace(/[^\w.-]/g, '_');
  return `leads_${safe || 'campaign'}.csv`;
}
