/**
 * Give WACRM templates with an image header their own image, so the broadcast and campaign wizards
 * send it without asking for an image URL (docs/wacrm.md §9, "A template's own header image").
 *
 * A template made in Meta's WhatsApp Manager and synced into WACRM has no file of its own: the sample
 * image Meta keeps for its review is not a link that can be sent with a message. This stores the file
 * in the private bucket under wacrm/template/… (where a template made in WACRM keeps its image) and
 * points the templates' header_media_key at it. From then on:
 *   - the wizards show the image instead of the URL box (still changeable per send);
 *   - a send with no URL of its own uses it (prepareHeader, broadcasts.service.ts);
 *   - a template sync keeps it (templates.service.ts, the upsert's header_media_key).
 * Nothing is sent to Meta, and no template is resubmitted for review.
 *
 *   cd backend
 *   npx tsx scripts/wacrm-template-image.ts tejotime_intro tejotime_intro_v2           # shows the plan
 *   npx tsx scripts/wacrm-template-image.ts tejotime_intro tejotime_intro_v2 --apply   # does it
 *
 *   --file <path>   JPEG or PNG, at most 5 MB (Meta's limit for an image header). Default:
 *                   scripts/assets/tejotime-intro-header.jpg, the "What is TejoTime?" poster (client,
 *                   2026-12-11), resized to 1080 × 1920: WhatsApp recompresses to ~1600 px anyway, and
 *                   the file is uploaded to Meta again for every send.
 *
 * It uses DATABASE_URL and S3_* from the environment (backend/.env), so it acts on ONE environment:
 * run it once for preprod and once for production. Running it again stores a new copy and repoints
 * the templates; the old copy stays in the bucket, unused.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { env } from '../src/config/env';
import { many, exec, pool } from '../src/db/pool';
import { putObject } from '../src/integrations/storage';
import { MEDIA_HEADER_SPECS } from '../src/lib/wacrm-templates';

const DEFAULT_FILE = resolve(__dirname, 'assets/tejotime-intro-header.jpg');

function args() {
  const argv = process.argv.slice(2);
  const names: string[] = [];
  let file = DEFAULT_FILE;
  let apply = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--file') file = resolve(argv[(i += 1)] ?? '');
    else if (a.startsWith('--')) throw new Error(`Unknown option ${a}`);
    else names.push(a);
  }
  if (names.length === 0) throw new Error('Name at least one template, e.g. tejotime_intro');
  return { names, file, apply };
}

/** The file's real type, from its first bytes: a renamed file must not reach Meta as an image. */
function imageType(bytes: Buffer): { mime: 'image/jpeg' | 'image/png'; ext: 'jpg' | 'png' } | null {
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mime: 'image/jpeg', ext: 'jpg' };
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  return null;
}

/** Where this run writes, without the password. */
function databaseLabel(): string {
  try {
    const u = new URL(env.DATABASE_URL);
    return `${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`;
  } catch {
    return '(unparsable DATABASE_URL)';
  }
}

async function main() {
  const { names, file, apply } = args();

  const bytes = readFileSync(file);
  const type = imageType(bytes);
  if (!type) throw new Error(`${file} is not a JPEG or PNG`);
  if (bytes.byteLength > MEDIA_HEADER_SPECS.image.maxBytes) {
    throw new Error(`${file} is ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB; Meta's limit for an image header is 5 MB`);
  }

  const rows = await many<{ id: string; name: string; language: string; header_type: string | null; header_media_key: string | null }>(
    `select id, name, language, header_type, header_media_key from wacrm_template where name = any($1::text[]) order by name, language`,
    [names],
  );
  const missing = names.filter((n) => !rows.some((r) => r.name === n));
  if (missing.length) throw new Error(`No WACRM template named ${missing.join(', ')} (sync templates first)`);
  const notImage = rows.filter((r) => r.header_type !== 'image');
  if (notImage.length) {
    throw new Error(`Not an image-header template: ${notImage.map((r) => `${r.name} (${r.language}, header ${r.header_type ?? 'none'})`).join(', ')}`);
  }

  console.log(`Database: ${databaseLabel()} · bucket: ${env.S3_BUCKET}`);
  console.log(`Image: ${file} (${type.mime}, ${Math.round(bytes.byteLength / 1024)} KB)`);
  for (const r of rows) console.log(`  ${r.name} (${r.language}): ${r.header_media_key ? `replaces ${r.header_media_key}` : 'no image yet'}`);

  if (!apply) {
    console.log('\nNothing changed. Add --apply to store the image and attach it to these templates.');
    return;
  }

  const now = new Date();
  const key = `wacrm/template/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomUUID()}.${type.ext}`;
  await putObject(key, type.mime, bytes);
  // updated_at: WACRM's live updates poll on it (docs/wacrm.md §3.2).
  const n = await exec(`update wacrm_template set header_media_key = $1, updated_at = now() where id = any($2::uuid[])`, [
    key,
    rows.map((r) => r.id),
  ]);
  console.log(`\nStored ${key} and attached it to ${n} template${n === 1 ? '' : 's'}.`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
