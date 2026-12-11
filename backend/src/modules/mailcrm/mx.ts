import { Resolver } from 'node:dns/promises';

/**
 * Who hosts a lead's mailbox, from the domain's MX records (docs/mailcrm.md §Leads) — Quickly's
 * email_provider.py. Shown as the provider pill on a lead and counted in the import review. With
 * Zoho as the only sender there is no provider-matched sending, so this is information only.
 */

/** Substrings of an MX hostname, matched case-insensitively, first provider wins. */
export const PROVIDER_PATTERNS: ReadonlyArray<[string, string[]]> = [
  ['Google Workspace', ['google.com', 'googlemail.com']],
  ['Office 365', ['mail.protection.outlook.com', 'outlook.com']],
  ['ProtonMail', ['protonmail.ch', 'proton.me']],
  ['Zoho Mail', ['zoho.com', 'zohomail.com']],
  ['Yahoo Mail', ['yahoo.com', 'yahoodns.net']],
  ['Mimecast', ['mimecast.com']],
  ['Proofpoint', ['pphosted.com', 'proofpoint.com']],
  ['Barracuda', ['barracudanetworks.com']],
  ['Fastmail', ['fastmail.com', 'fastmailbox.net']],
  ['Mandrill', ['mandrill.com']],
  ['SendGrid', ['sendgrid.net']],
  ['Amazon SES', ['amazonses.com']],
  ['iCloud', ['icloud.com', 'apple.com']],
  ['Rackspace', ['emailsrvr.com']],
  ['GoDaddy', ['secureserver.net']],
  ['OVH', ['ovh.net', 'ovhcloud.com']],
  ['Namecheap', ['privateemail.com']],
];

export const UNKNOWN_PROVIDER = 'Unknown';

/** Provider for MX hostnames in preference order; "Unknown" when none matches. */
export function providerFromMx(hostnames: string[]): string {
  for (const host of hostnames) {
    const h = host.replace(/\.+$/, '').toLowerCase();
    for (const [provider, patterns] of PROVIDER_PATTERNS) {
      if (patterns.some((p) => h.includes(p))) return provider;
    }
  }
  return UNKNOWN_PROVIDER;
}

const MAX_DOMAIN_CACHE = 4096;
const cache = new Map<string, string>();

export function clearProviderCache(): void {
  cache.clear();
}

type MxLookup = (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;

// A short timeout: an import of thousands of leads waits on these, and a slow DNS answer is
// treated like a failed one.
const resolver = new Resolver({ timeout: 4000, tries: 2 });
let lookup: MxLookup = (domain) => resolver.resolveMx(domain);

/** Tests swap the DNS lookup. */
export function setMxLookupForTests(fn: MxLookup | null): void {
  lookup = fn ?? ((domain) => resolver.resolveMx(domain));
  cache.clear();
}

export const emailDomain = (email: string): string => (email ?? '').split('@').pop()!.trim().toLowerCase();

/**
 * The provider for an address, cached per domain. null when the lookup fails; that is not cached,
 * so a DNS hiccup does not pin a domain to "Unknown" for the life of the process.
 */
export async function detectProvider(email: string): Promise<string | null> {
  if (!email || !email.includes('@')) return null;
  const domain = emailDomain(email);
  if (!domain) return null;
  const hit = cache.get(domain);
  if (hit) return hit;
  let provider: string;
  try {
    const records = await lookup(domain);
    provider = providerFromMx([...records].sort((a, b) => a.priority - b.priority).map((r) => r.exchange));
  } catch {
    return null;
  }
  if (cache.size >= MAX_DOMAIN_CACHE) cache.clear();
  cache.set(domain, provider);
  return provider;
}

/** Run detectProvider over many addresses, at most `concurrency` lookups at a time. */
export async function detectProviders(emails: string[], concurrency = 10): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  let next = 0;
  const worker = async () => {
    while (next < emails.length) {
      const email = emails[next++];
      out.set(email, await detectProvider(email));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, emails.length) }, worker));
  return out;
}
