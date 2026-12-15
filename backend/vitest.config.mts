import { defineConfig } from 'vitest/config';

// Set here so dotenv can't fill them in from a developer's backend/.env:
// - The variables config/env.ts requires (DATABASE_URL, S3_*, the four secrets), as stand-ins. CI has
//   no backend/.env, so a test file that imports a module reading config/env without stubbing these
//   itself exited on "Invalid environment configuration" there (ten MailCRM files on 2026-12-11) while
//   passing on any machine with a .env. They also keep a developer's real database, bucket and
//   secrets out of unit tests. A test that needs other values still sets its own over these.
// - ENCRYPTION_DATA_KEY: the unit tests pin customer names and phones as plain text, which is what a
//   blank key gives (config/env.ts). A test about encryption sets a key of its own.
// - MAILCRM_PANEL_URL: mailcrm-insight.test.ts checks the notification e-mail without panel links.
//   `emailBody(n, undefined)` falls back to the env default, so a local .env that sets the panel's
//   address (as .env.example suggests) failed that test.
// - MAILCRM_MAILTESTER_API_KEY / _URL: email verification's tests set a key of their own and stub the
//   network. A developer's real Mailtester key must never reach a test, and a stand-in URL left in
//   .env would change the address the tests expect.
// - AUTOFILL_API_KEY: WACRM's AI auto-reply is "configured" by that key alone, so
//   a developer's real Groq key would switch it on in the unit tests and send prompts to Groq. A test
//   about the AI sets a stand-in key of its own and stubs the provider.
// - GEMINI_API_KEY: the same for Google AI, the AI's fallback (2026-12-15): either key switches the
//   auto-reply on, and a real one in backend/.env would send test prompts to Google.
//
// setupFiles: tests/setup/loopback-servers.ts keeps every server a test starts on 127.0.0.1, where
// one can never share a port with another test file's 127.0.0.1 stand-in (the stray 404s of parallel
// runs; see that file).
export default defineConfig({
  test: {
    env: {
      DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
      S3_ENDPOINT: 'https://example.storageapi.dev',
      S3_ACCESS_KEY_ID: 'test-access-key-id',
      S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
      S3_BUCKET: 'test-bucket',
      JWT_ACCESS_SECRET: 'test-access-secret',
      JWT_REFRESH_SECRET: 'test-refresh-secret',
      CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
      TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
      ENCRYPTION_DATA_KEY: '',
      MAILCRM_PANEL_URL: '',
      MAILCRM_MAILTESTER_API_KEY: '',
      MAILCRM_MAILTESTER_URL: '',
      AUTOFILL_API_KEY: '',
      GEMINI_API_KEY: '',
    },
    setupFiles: ['tests/setup/loopback-servers.ts'],
  },
});
