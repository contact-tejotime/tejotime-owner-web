import { defineConfig } from 'vitest/config';

// Set here so dotenv can't fill them in from a developer's backend/.env:
// - ENCRYPTION_DATA_KEY: the unit tests pin customer names and phones as plain text, which is what a
//   blank key gives (config/env.ts). A test about encryption sets a key of its own.
// - MAILCRM_PANEL_URL: mailcrm-insight.test.ts checks the notification e-mail without panel links.
//   `emailBody(n, undefined)` falls back to the env default, so a local .env that sets the panel's
//   address (as .env.example suggests) failed that test.
// - MAILCRM_MAILTESTER_API_KEY / _URL: email verification's tests set a key of their own and stub the
//   network. A developer's real Mailtester key must never reach a test, and a stand-in URL left in
//   .env would change the address the tests expect.
//
// setupFiles: tests/setup/loopback-servers.ts keeps every server a test starts on 127.0.0.1, where
// one can never share a port with another test file's 127.0.0.1 stand-in (the stray 404s of parallel
// runs; see that file).
export default defineConfig({
  test: {
    env: { ENCRYPTION_DATA_KEY: '', MAILCRM_PANEL_URL: '', MAILCRM_MAILTESTER_API_KEY: '', MAILCRM_MAILTESTER_URL: '' },
    setupFiles: ['tests/setup/loopback-servers.ts'],
  },
});
