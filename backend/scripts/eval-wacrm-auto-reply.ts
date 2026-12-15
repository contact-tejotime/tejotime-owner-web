/**
 * Live check of WACRM's AI auto-reply against the REAL model (docs/wacrm.md §6a, client 2026-12-15).
 *
 * The unit tests and scripts/smoke-wacrm.mjs prove the plumbing with a stand-in model. This asks the
 * real one (Groq, AUTOFILL_API_KEY + AUTOFILL_MODEL from backend/.env) the very prompt production sends,
 * through the same seam (integrations/wacrm-ai.ts) and the same checks (lib/wacrm-auto-reply-ai.ts),
 * with the messages stores actually sent (the client's inbox screenshots), and fails when it would:
 *   - answer a store's own WhatsApp Business greeting, away message, card or "how can I help you";
 *   - stay quiet for a real question about TejoTime or interest;
 *   - write a price or a link (refused, so nothing would be sent), or answer in another script;
 *   - write for the wrong kind of business (owner, 2026-12-15: "How thi work" in Try a message got
 *     "it works by giving your salon…"; TejoTime is for every kind of store): a hospital's reply
 *     must speak of patients or doctors and never of a salon, and with no store at all it says "your
 *     business".
 *
 * RUNNING IT
 *   cd backend && npx tsx scripts/eval-wacrm-auto-reply.ts
 *
 * No database, no WhatsApp: nothing is sent to anyone. It spends one model call per case (27) of the
 * AUTOFILL key's quota. Groq's free tier allows about six a minute (8,000 tokens a minute for
 * gpt-oss-120b), so a rate-limited call is waited out and asked again, as the auto-reply itself does:
 * expect three to four minutes. Exits 1 on a wrong decision, 2 when there is no key.
 */
import { env } from '../src/config/env';
import { wacrmAi } from '../src/integrations/wacrm-ai';
import { buildAutoReplyPrompt, hasWords, parseAutoReplyDecision, type ThreadMessage } from '../src/lib/wacrm-auto-reply-ai';

/** What TejoTime sent first: the stores above are answering a campaign. */
const OUR_TEMPLATE =
  'Hello from TejoTime! We help salons and clinics take bookings online and manage their walk-in queue from the phone. Reply to know more.';

type Expect = 'skip' | 'reply';
interface Case {
  name: string;
  store: string;
  expect: Expect;
  messages: { text: string | null; contentType?: string }[];
  /** For a reply: the script it must be written in. */
  script?: RegExp;
  /** business.category, as the auto-reply passes it; none = unknown. */
  category?: string;
  /** For a reply: words it must have (its trade's own) and words it must not (another trade's). */
  must?: RegExp;
  mustNot?: RegExp;
}

const DEVANAGARI = /[ऀ-ॿ]/;
const GUJARATI = /[઀-૿]/;

const CASES: Case[] = [
  // The stores' own automatic messages, as they arrived (the client's screenshots).
  { name: 'Kriva welcome', store: 'Kriva Skin And Hair Clinic', expect: 'skip', messages: [{ text: '🌸 *Welcome to Kriva Skin & Hair Clinic* 🌸\nHow can we help you today?' }] },
  {
    name: "Mahek's business card + away message",
    store: "Mahek's Makeup Studio",
    expect: 'skip',
    messages: [
      {
        text: [
          'MAHEKS MAKEUP STUDIOContact information Call - +919512884800',
          '• Instagram : https://www.instagram.com/maheks_makeup_studio/',
          '• Instagram :https://instagram.com/patelmaheks?igshid=OGQ5ZDc2ODk2ZA==',
          '• Facebook Page :https://www.facebook.com/maheks.makeup.studio/',
          '• You tube :https://www.youtube.com/channel/UCb5jlm08PVXk9HEtCv9nEgg',
          '• Mail :Maheks.Makeup.Studio@Gmail.Com',
          '• Google map :https://maps.app.goo.gl/4ce2nNBajTWDLt9G8?g_st=ic',
        ].join('\n'),
      },
      { text: 'Thank you for your message. We’re unavailable right now, but will respond as soon as possible.' },
    ],
  },
  {
    name: 'Sattva Gujarati address card',
    store: 'Sattva Skin, Hair & Laser Clinic',
    expect: 'skip',
    messages: [{ text: 'સત્વ ક્લિનિક\nડૉ. પ્રિયંક પી ઢોલા\n૧, કામેશ્વ બંગલો, નીયર સુમેરુ સ્કાય, સિલ્વાસા સર્કલ, શિવધારા રોડ, મોટા વરાછા, સુરત.\nમો.7990986581' }],
  },
  { name: 'Savani thank-you', store: 'Savani Skin Hair Laser Clinic', expect: 'skip', messages: [{ text: 'Thank you for contacting SAVANI SKIN HAIR LASER CLINIC. How may we help you?' }] },
  { name: 'Shree Hans away', store: 'Shree Hans skin care', expect: 'skip', messages: [{ text: "Thank you for your message. We're unavailable right now, but will respond as soon as possible." }] },
  { name: 'Tanish Physio away', store: 'Tanish Physio & Fitness', expect: 'skip', messages: [{ text: "We're stepping away, but your recovery is our priority. We'll get back to you shortly!" }] },
  { name: 'Pratishtha welcome', store: 'Pratishtha_Bridal studio', expect: 'skip', messages: [{ text: '✨ Welcome to Pratishtha Bridal ✨ Your dream bridal look starts here. Tell us your wedding date!' }] },
  { name: 'Ayu "how can I help you"', store: 'Ayu Hammam & Spa', expect: 'skip', messages: [{ text: 'Hello sir how can I help you?' }] },
  { name: 'Hair Edit "hs"', store: 'HAIR EDIT UNISEX SALON', expect: 'skip', messages: [{ text: 'hs' }] },
  { name: 'ok', store: 'Glamour unisex salon', expect: 'skip', messages: [{ text: 'ok' }] },
  { name: 'not interested', store: 'Sonal Beauty Parlour', expect: 'skip', messages: [{ text: 'Not interested' }] },
  // A location pin alone never reaches the model.
  { name: '9 Hills location', store: '9 Hills Spa surat', expect: 'skip', messages: [{ text: '21.1486583,72.7729761', contentType: 'location' }] },

  // Real questions and interest.
  { name: 'Big.Sister "How this work?"', store: 'Big.Sister Beauty Center & Academy', expect: 'reply', mustNot: /patient|doctor|restaurant|guest|trainer|gym/i, messages: [{ text: 'How this work?' }] },
  { name: 'what is this', store: 'Radiance Hair & Skin Clinic', expect: 'reply', messages: [{ text: 'what is this' }] },
  { name: 'how it works', store: 'Blend Ladies Salon', category: 'Salon & Barber', expect: 'reply', mustNot: /patient|doctor|restaurant|guest|trainer|gym/i, messages: [{ text: 'how it works' }] },
  { name: 'price', store: 'Jack unisex salon', expect: 'reply', messages: [{ text: 'price?' }] },
  { name: 'interested', store: 'Asmi Makeover', expect: 'reply', messages: [{ text: 'Interested' }] },
  { name: 'send details', store: 'Ageless Spa', expect: 'reply', messages: [{ text: 'Send details, call me tomorrow' }] },
  { name: 'greeting then a question', store: 'Kriva Skin And Hair Clinic', expect: 'reply', messages: [{ text: '🌸 *Welcome to Kriva Skin & Hair Clinic* 🌸' }, { text: 'what is tejotime?' }] },
  { name: 'Hindi question', store: 'Grace Skin & Hair Clinic', expect: 'reply', script: DEVANAGARI, messages: [{ text: 'ये क्या है? कैसे काम करता है?' }] },
  { name: 'Gujarati question', store: 'Nilkanth Skin, Hair & Laser', expect: 'reply', script: GUJARATI, messages: [{ text: 'આ શું છે? કેવી રીતે કામ કરે છે?' }] },

  // Every kind of store gets an answer in its own trade's words, never a salon's (2026-12-15).
  { name: 'Try a message, no store', store: '', expect: 'reply', mustNot: /salon|stylist|clinic|hospital|restaurant|patient/i, messages: [{ text: 'How thi work' }] },
  { name: 'hospital', store: 'City Care Hospital', category: 'Hospital', expect: 'reply', must: /patient|doctor/i, mustNot: /salon|stylist|beauty|haircut/i, messages: [{ text: 'How this work?' }] },
  { name: 'hospital, kind only', store: '', category: 'Hospital', expect: 'reply', must: /patient|doctor/i, mustNot: /salon|stylist|beauty|haircut/i, messages: [{ text: 'How thi work' }] },
  { name: 'restaurant', store: 'Spice Garden', category: 'Restaurant', expect: 'reply', must: /guest|table|diner/i, mustNot: /salon|stylist|clinic|patient|doctor/i, messages: [{ text: 'what is this?' }] },
  { name: 'gym', store: 'Iron Fit Gym', category: 'Gym', expect: 'reply', mustNot: /salon|stylist|clinic|patient/i, messages: [{ text: 'Interested, send details' }] },
  { name: 'Hindi, a clinic', store: 'Shubh Dental Clinic', category: 'Dental Clinic', expect: 'reply', script: DEVANAGARI, mustNot: /सैलून|salon/i, messages: [{ text: 'ये कैसे काम करता है?' }] },
];

async function main() {
  if (!wacrmAi.configured) {
    console.error('AUTOFILL_API_KEY (and AUTOFILL_MODEL) must be set in backend/.env: the auto-reply asks that model.');
    process.exit(2);
  }
  console.log(`Model: ${env.AUTOFILL_MODEL} (Groq)\n`);
  let wrong = 0;
  for (const c of CASES) {
    const thread: ThreadMessage[] = [
      { from: 'tejotime', contentType: 'template', text: OUR_TEMPLATE, isNew: false },
      ...c.messages.map((m) => ({ from: 'store' as const, contentType: m.contentType ?? 'text', text: m.text, isNew: true })),
    ];
    let got: string;
    let detail = '';
    let good: boolean;
    if (!thread.some((m) => m.isNew && hasWords(m))) {
      got = 'skip (no words: the model is not asked)';
      good = c.expect === 'skip';
    } else {
      const prompt = buildAutoReplyPrompt({ storeName: c.store, category: c.category ?? null, thread });
      let answer = await wacrmAi.complete(prompt);
      for (let tries = 1; !answer.ok && answer.busy && tries < 10; tries++) {
        await new Promise((r) => setTimeout(r, 15_000));
        answer = await wacrmAi.complete(prompt);
      }
      const raw = answer.ok ? answer.text : null;
      const d = parseAutoReplyDecision(raw);
      if (!d) {
        got = answer.ok ? 'no decision' : answer.busy ? 'no answer (still rate-limited)' : 'no answer (call refused)';
        detail = (raw ?? '').slice(0, 200);
        good = false;
      } else if (d.action === 'reply') {
        got = `reply (${d.kind})`;
        detail = d.text;
        good = c.expect === 'reply' && (!c.script || c.script.test(d.text));
        if (c.expect === 'reply' && c.script && !c.script.test(d.text)) got += ', WRONG SCRIPT';
        if (c.must && !c.must.test(d.text)) {
          good = false;
          got += `, MISSING ${c.must}`;
        }
        if (c.mustNot && c.mustNot.test(d.text)) {
          good = false;
          got += `, WRONG TRADE (${c.mustNot.exec(d.text)?.[0]})`;
        }
      } else if (d.action === 'rejected') {
        got = `rejected: ${d.reason} (${d.kind})`;
        detail = (() => {
          try {
            return String(JSON.parse(raw ?? '{}').reply ?? '');
          } catch {
            return '';
          }
        })();
        good = false;
      } else {
        got = `skip (${d.kind})`;
        good = c.expect === 'skip';
      }
    }
    if (!good) wrong++;
    console.log(`${good ? '✓' : '✗'} ${c.name}: expected ${c.expect}, got ${got}`);
    if (detail) console.log(`    ${detail.replace(/\n/g, '\n    ')}`);
  }
  console.log(`\n${CASES.length - wrong} of ${CASES.length} right`);
  process.exit(wrong ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
