// tsc compiles the TypeScript only; n8n also loads each node's and credential's icon from beside
// its compiled file, so the SVGs are copied into dist after the build.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
for (const dir of ['credentials', 'nodes/MailCrm']) {
  const from = path.join(root, dir);
  const to = path.join(root, 'dist', dir);
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(from)) if (f.endsWith('.svg')) copyFileSync(path.join(from, f), path.join(to, f));
}
