import net from 'node:net';
import { normalizeIp } from './outbound';

/**
 * Opens and clicks that no person made, which MailCRM does not record (owner, 2026-12-11;
 * docs/mailcrm.md §5A.3). Quickly counted every request. The owner's live test showed two mail
 * services that act on their own. Each request made an "Email opened" or "Link clicked" notification
 * that nobody caused:
 *
 *  - Google's delivery-time scanner loads the pixel of an email arriving in Gmail about 18 s after it
 *    is sent. Its user agent is made up: a 2015 Edge (EdgeHTML 12) followed by a second "Mozilla/5.0",
 *    which no browser writes. A person who opens the email in Gmail loads the pixel later through
 *    Google's image proxy ("… via ggpht.com GoogleImageProxy"), and that still counts.
 *  - Zoho, MailCRM's own mail provider, follows the links in every message that lands in the mailbox,
 *    about 20 s after it lands. A lead's reply quotes our email, tracked links included. So each reply
 *    made a click from Zoho's network (with a made-up Windows Chrome 121) that the lead never made.
 *
 * Only clicks are judged by network. A person clicks in their own browser, never from a mail
 * provider's servers. An open is different: Zoho Mail may load a reader's images through its own
 * servers, as Gmail does. So an open from Zoho's network still counts. No such open has been seen.
 *
 * Other companies' scanners are not recognised and can still be counted (Microsoft Safe Links,
 * Mimecast, Proofpoint …). So are the opens of Apple Mail Privacy Protection.
 */

export type MailScanner = 'google_scanner' | 'zoho_network';

/**
 * Google's scanner: EdgeHTML's token ("Edge/12.246"; Chromium Edge writes "Edg/") with a second
 * "Mozilla/5.0" at the very end. A real legacy Edge (still on some Windows LTSC machines) never ends
 * like that, so it is not caught.
 */
const GOOGLE_SCANNER_UA = /\sEdge\/\d+(?:\.\d+)*\s+Mozilla\/5\.0\s*$/;

/**
 * Every prefix Zoho's networks announced on 2026-12-11, merged. Source: RIPEstat announced-prefixes
 * for AS2639 (US), AS56201 (India), AS205111 (EU), AS214227 (UAE), AS397849 (its content network) and
 * AS401636 (Canada). AS400780 (Zoho Campaigns' mail) announced none.
 *
 * The whole networks are listed because the scanner seen, 103.89.75.x in AS56201's 103.89.74.0/23, is
 * outside the sending ranges that spf.zoho.in lists. A range Zoho adds later is counted until it is
 * added here.
 */
const ZOHO_NETWORKS = [
  '8.33.38.0/23', '8.39.54.0/23', '8.40.222.0/23', '8.47.10.0/23', '43.239.212.0/22',
  '65.154.166.0/24', '74.188.224.0/21', '91.103.152.0/22', '94.31.54.0/23', '103.84.216.0/22',
  '103.89.74.0/23', '103.103.196.0/22', '103.117.158.0/23', '135.84.80.0/22', '136.143.160.0/22',
  '136.143.168.0/22', '136.143.172.0/23', '136.143.174.0/24', '136.143.176.0/20',
  '144.89.64.0/21', '144.89.76.0/22', '155.103.236.0/22', '160.32.128.0/19', '160.32.160.0/20',
  '160.32.176.0/21', '160.32.184.0/22', '160.32.188.0/23', '165.173.128.0/23', '165.173.164.0/23',
  '165.173.174.0/23', '165.173.176.0/21', '165.173.186.0/23', '165.173.188.0/23',
  '169.148.128.0/20', '169.148.144.0/21', '169.148.152.0/22', '169.148.156.0/24',
  '169.148.158.0/24', '169.148.160.0/24', '169.148.162.0/23', '169.148.172.0/22',
  '169.148.176.0/22', '169.148.180.0/24', '169.148.188.0/23', '185.230.212.0/22',
  '199.67.64.0/23', '199.67.69.0/24', '199.67.72.0/21', '199.67.80.0/20', '204.141.32.0/23',
  '204.141.42.0/23', '204.141.160.0/24', '213.161.74.0/23', '2400:6d20:10::/47',
  '2400:6d20:fc00::/46', '2602:801:c000::/47', '2602:801:c004::/46', '2602:801:c008::/46',
  '2602:801:c00c::/47', '2602:801:c00e::/48', '2607:13c0:2::/47', '2607:13c0:4::/47',
];

const familyOf = (ip: string): 'ipv4' | 'ipv6' => (net.isIP(ip) === 4 ? 'ipv4' : 'ipv6');

const zoho = new net.BlockList();
for (const cidr of ZOHO_NETWORKS) {
  const [addr, bits] = cidr.split('/') as [string, string];
  zoho.addSubnet(addr, Number(bits), familyOf(addr));
}

function inZohoNetwork(ip: string | null): boolean {
  const addr = normalizeIp(ip);
  if (!addr) return false;
  try {
    return zoho.check(addr, familyOf(addr));
  } catch {
    // An address BlockList can't read (an IPv6 zone id, fe80::1%eth0) is no Zoho server.
    return false;
  }
}

/** The scanner that made this open or click, or null for anyone else: a person, as far as we can tell. */
export function mailScanner(kind: 'open' | 'click', ip: string | null, userAgent: string | null): MailScanner | null {
  if (userAgent && GOOGLE_SCANNER_UA.test(userAgent)) return 'google_scanner';
  if (kind === 'click' && inZohoNetwork(ip)) return 'zoho_network';
  return null;
}
