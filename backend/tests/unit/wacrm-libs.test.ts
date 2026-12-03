import { describe, expect, it } from 'vitest';
import { extensionForMime, inboundPreview, parseInbound } from '../../src/lib/wacrm-inbound';
import {
  canAdvanceMessageStatus,
  furthestReachableStatus,
  statusesAdvanceableTo,
} from '../../src/lib/wacrm-message-status';
import { parseMessagingLimit, parseQualityRating } from '../../src/lib/wacrm-phone-health';
import {
  clearsRejectionReason,
  normalizeQualityScore,
  normalizeTemplateStatus,
  templateStatusFromWebhookEvent,
} from '../../src/lib/wacrm-template-status';

/** WACRM's pure helpers (docs/wacrm.md), ported from the CRM with their upstream cases. */

describe('parseInbound', () => {
  it('text, captions and filenames', () => {
    expect(parseInbound({ type: 'text', text: { body: 'Hi' } })).toMatchObject({ contentType: 'text', contentText: 'Hi', media: null });
    expect(parseInbound({ type: 'image', image: { id: 'M1', mime_type: 'image/jpeg', caption: 'Menu' } })).toMatchObject({
      contentType: 'image',
      contentText: 'Menu',
      media: { id: 'M1', mimeType: 'image/jpeg', filename: null },
    });
    expect(parseInbound({ type: 'document', document: { id: 'D1', mime_type: 'application/pdf', filename: 'a.pdf' } })).toMatchObject({
      contentType: 'document',
      contentText: 'a.pdf',
      media: { id: 'D1', filename: 'a.pdf' },
    });
    expect(parseInbound({ type: 'audio', audio: { id: 'V1', mime_type: 'audio/ogg; codecs=opus', voice: true } })).toMatchObject({
      contentType: 'audio',
      contentText: null,
      media: { id: 'V1' },
    });
  });

  it('a sticker is an image; a button tap and an interactive reply carry their id', () => {
    expect(parseInbound({ type: 'sticker', sticker: { id: 'S1', mime_type: 'image/webp' } }).contentType).toBe('image');
    expect(parseInbound({ type: 'button', button: { text: 'Interested', payload: 'WA_INTERESTED' } })).toMatchObject({
      contentType: 'interactive',
      contentText: 'Interested',
      interactiveReplyId: 'WA_INTERESTED',
    });
    expect(parseInbound({ type: 'interactive', interactive: { list_reply: { id: 'row_2', title: 'Tuesday' } } })).toMatchObject({
      contentType: 'interactive',
      contentText: 'Tuesday',
      interactiveReplyId: 'row_2',
    });
  });

  it('location as one line; an unsupported type keeps Meta’s reason', () => {
    expect(parseInbound({ type: 'location', location: { latitude: 23.03, longitude: 72.58, name: 'Shop' } }).contentText).toBe('Shop - 23.03,72.58');
    const u = parseInbound({ type: 'unsupported', errors: [{ code: 131051, title: 'Unsupported', error_data: { details: 'Polls are not supported' } }] });
    expect(u).toMatchObject({ contentType: 'text', errorCode: 131051, errorTitle: 'Unsupported', errorDetails: 'Polls are not supported' });
    expect(u.contentText).toBe('[Unsupported message type: unsupported — Polls are not supported]');
  });

  it('preview falls back to the type; extensions from MIME', () => {
    expect(inboundPreview(parseInbound({ type: 'audio', audio: { id: 'x' } }), 'audio')).toBe('[audio]');
    expect(extensionForMime('audio/ogg; codecs=opus')).toBe('ogg');
    expect(extensionForMime('application/vnd.openxmlformats-officedocument.wordprocessingml.document')).toBe('docx');
    expect(extensionForMime('application/x-unknown')).toBe('bin');
  });
});

describe('message status ladder', () => {
  it('only forward; failed only from sending/sent', () => {
    expect(canAdvanceMessageStatus('sent', 'delivered')).toBe(true);
    expect(canAdvanceMessageStatus('delivered', 'sent')).toBe(false);
    expect(canAdvanceMessageStatus('read', 'failed')).toBe(false);
    expect(canAdvanceMessageStatus('sent', 'failed')).toBe(true);
    expect(canAdvanceMessageStatus('failed', 'read')).toBe(false);
    expect(canAdvanceMessageStatus('sent', 'replied')).toBe(false);
    expect(statusesAdvanceableTo('read')).toEqual(['sending', 'sent', 'delivered']);
    expect(statusesAdvanceableTo('failed')).toEqual(['sending', 'sent']);
  });

  it('buffered statuses: the furthest reachable, in ladder order', () => {
    expect(furthestReachableStatus('sending', ['read', 'sent', 'delivered'])).toBe('read');
    expect(furthestReachableStatus('read', ['sent'])).toBeNull();
    expect(furthestReachableStatus('sending', ['failed'])).toBe('failed');
  });
});

describe('template status', () => {
  it('normalises list statuses and webhook events', () => {
    expect(normalizeTemplateStatus('PENDING_REVIEW')).toBe('PENDING');
    expect(normalizeTemplateStatus('approved')).toBe('APPROVED');
    expect(normalizeTemplateStatus('LIMIT_EXCEEDED')).toBe('PENDING');
    expect(templateStatusFromWebhookEvent('REINSTATED')).toBe('APPROVED');
    expect(templateStatusFromWebhookEvent('DELETED')).toBe('PENDING_DELETION');
    expect(templateStatusFromWebhookEvent('FLAGGED')).toBeNull();
    expect(clearsRejectionReason('APPROVED')).toBe(true);
    expect(clearsRejectionReason('PAUSED')).toBe(false);
    expect(normalizeQualityScore('unknown')).toBeNull();
  });
});

describe('phone health', () => {
  it('quality and messaging limit', () => {
    expect(parseQualityRating('green')).toBe('GREEN');
    expect(parseQualityRating(undefined)).toBe('UNKNOWN');
    expect(parseMessagingLimit('TIER_1K')).toEqual({ kind: 'tier', perDay: 1000 });
    expect(parseMessagingLimit('TIER_250')).toEqual({ kind: 'tier', perDay: 250 });
    expect(parseMessagingLimit('TIER_UNLIMITED')).toEqual({ kind: 'unlimited' });
    expect(parseMessagingLimit('weird')).toBeNull();
  });
});
