import { defineConfig } from 'vitest/config';

// Set here so dotenv can't fill it in from a developer's backend/.env: the unit tests pin customer
// names and phones as plain text, which is what a blank key gives (config/env.ts). A test about
// encryption sets a key of its own.
export default defineConfig({ test: { env: { ENCRYPTION_DATA_KEY: '' } } });
