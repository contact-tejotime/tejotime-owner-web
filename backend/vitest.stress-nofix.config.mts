// TEMPORARY (stress check of 2026-12-11, deleted after the run): vitest.config.mts without the
// loopback setup file, to show the stray answers it prevents.
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { env: { ENCRYPTION_DATA_KEY: '', MAILCRM_PANEL_URL: '', MAILCRM_MAILTESTER_API_KEY: '', MAILCRM_MAILTESTER_URL: '' } },
});
