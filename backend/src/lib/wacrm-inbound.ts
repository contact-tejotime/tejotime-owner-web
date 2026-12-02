/**
 * Turns one inbound WhatsApp message (a webhook `messages[]` item) into what WACRM stores
 * (docs/wacrm.md). The CRM's parseMessageContent, minus its network calls: here media is only
 * NOTED (Meta's id, type and filename) and copied to S3 after the webhook has committed. Pure: no
 * imports, so the rules can be checked in isolation.
 */

export type WacrmContentType = 'text' | 'image' | 'document' | 'audio' | 'video' | 'location' | 'template' | 'interactive';

interface MetaMedia {
  id?: string;
  mime_type?: string;
  caption?: string;
  filename?: string;
}

export interface InboundMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: MetaMedia;
  video?: MetaMedia;
  audio?: MetaMedia & { voice?: boolean };
  document?: MetaMedia;
  sticker?: MetaMedia;
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
  reaction?: { message_id?: string; emoji?: string };
  button?: { text?: string; payload?: string };
  interactive?: {
    type?: string;
    button_reply?: { id?: string; title?: string };
    list_reply?: { id?: string; title?: string; description?: string };
  };
  context?: { id?: string; from?: string };
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
}

export interface ParsedInbound {
  contentType: WacrmContentType;
  contentText: string | null;
  media: { id: string; mimeType: string | null; filename: string | null } | null;
  /** The tapped button / list row id (or a template quick reply's payload). */
  interactiveReplyId: string | null;
  errorCode: number | null;
  errorTitle: string | null;
  errorDetails: string | null;
}

const EMPTY: ParsedInbound = {
  contentType: 'text',
  contentText: null,
  media: null,
  interactiveReplyId: null,
  errorCode: null,
  errorTitle: null,
  errorDetails: null,
};

function media(m: MetaMedia | undefined, filename?: string | null): ParsedInbound['media'] {
  if (!m?.id) return null;
  return { id: m.id, mimeType: m.mime_type ?? null, filename: filename ?? null };
}

/**
 * A sticker is shown as an image and a template quick-reply tap as an interactive reply, as the
 * CRM did. A type WACRM cannot show keeps Meta's reason (an `unsupported` delivery carries one).
 */
export function parseInbound(m: InboundMessage): ParsedInbound {
  switch (m.type) {
    case 'text':
      return { ...EMPTY, contentText: m.text?.body || null };
    case 'image':
      return { ...EMPTY, contentType: 'image', contentText: m.image?.caption || null, media: media(m.image) };
    case 'video':
      return { ...EMPTY, contentType: 'video', contentText: m.video?.caption || null, media: media(m.video) };
    case 'document':
      return {
        ...EMPTY,
        contentType: 'document',
        contentText: m.document?.caption || m.document?.filename || null,
        media: media(m.document, m.document?.filename),
      };
    case 'audio':
      return { ...EMPTY, contentType: 'audio', media: media(m.audio) };
    case 'sticker':
      return { ...EMPTY, contentType: 'image', media: media(m.sticker) };
    case 'location': {
      const loc = m.location;
      if (!loc) return EMPTY;
      const text = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`].filter(Boolean).join(' - ');
      return { ...EMPTY, contentType: 'location', contentText: text };
    }
    case 'interactive': {
      const reply = m.interactive?.button_reply ?? m.interactive?.list_reply;
      if (reply?.id) {
        return { ...EMPTY, contentType: 'interactive', contentText: reply.title || reply.id, interactiveReplyId: reply.id };
      }
      return { ...EMPTY, contentType: 'interactive', contentText: '[Interactive reply]' };
    }
    case 'button': {
      const payload = m.button?.payload || null;
      const label = m.button?.text || null;
      return { ...EMPTY, contentType: 'interactive', contentText: label || payload, interactiveReplyId: payload || label };
    }
    default: {
      const reason = m.errors?.[0];
      const detail = reason?.error_data?.details || reason?.message || reason?.title;
      return {
        ...EMPTY,
        contentText: detail ? `[Unsupported message type: ${m.type} — ${detail}]` : `[Unsupported message type: ${m.type}]`,
        errorCode: reason?.code ?? null,
        errorTitle: reason?.title ?? null,
        errorDetails: reason?.error_data?.details ?? reason?.message ?? null,
      };
    }
  }
}

/** The conversation list's one-line preview for a message. */
export function inboundPreview(parsed: ParsedInbound, rawType: string | undefined): string {
  return (parsed.contentText || `[${rawType ?? 'message'}]`).slice(0, 500);
}

/** A file extension for a stored copy, from its MIME type. */
export function extensionForMime(mime: string | null | undefined): string {
  const m = (mime ?? '').split(';')[0].trim().toLowerCase();
  const known: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'video/3gpp': '3gp',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'audio/amr': 'amr',
    'application/pdf': 'pdf',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/plain': 'txt',
    'text/csv': 'csv',
  };
  return known[m] ?? 'bin';
}
