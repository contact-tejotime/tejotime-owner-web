// Test-only preload for scripts/smoke-wacrm.mjs. NEVER load it on a real server.
//
// The AI auto-reply calls Groq at a fixed address, with no env setting (integrations/wacrm-ai.ts,
// client 2026-12-15). So that the smoke run sends no prompt to Groq, the API under test is started
// with this file preloaded:
//
//   NODE_OPTIONS="--import ./scripts/smoke-groq-standin.mjs" … npm run dev
//
// It wraps this process's fetch so that every call to Groq's address goes to the smoke script's
// stand-in model on this machine (SMOKE_AI_STUB_PORT, 8791) instead. Every other address is untouched.
// It lives here, and not in src/, so the app itself has no way to point Groq calls anywhere else.

const GROQ_BASE = 'https://api.groq.com/openai/v1';
const STANDIN = `http://localhost:${Number(process.env.SMOKE_AI_STUB_PORT ?? 8791)}`;
const realFetch = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith(GROQ_BASE)) return realFetch(input, init);
  const target = STANDIN + url.slice(GROQ_BASE.length);
  return typeof input === 'string' || input instanceof URL ? realFetch(target, init) : realFetch(new Request(target, input), init);
};

console.log(`[smoke] Groq calls in this process go to the stand-in at ${STANDIN}`);
