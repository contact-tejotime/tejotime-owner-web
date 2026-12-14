import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WACRM's half of the one WhatsApp client (integrations/whatsapp.ts, docs/wacrm.md): inbox
 * messages, read receipts, media, the sender's health and the template manager. Every call goes to
 * WHATSAPP_API_BASE_URL from the marketing sender, under the same credentials, WHATSAPP_TEST_TO and
 * country guards as WhatsApp Messaging, and never throws. `fetch` is stubbed; no network.
 */
const originalEnv = { ...process.env };

function baseEnv(overrides: Record<string, string> = {}) {
  return {
    ...originalEnv,
    NODE_ENV: 'test',
    LOG_LEVEL: 'error',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
    S3_ENDPOINT: 'https://example.storageapi.dev',
    S3_ACCESS_KEY_ID: 'test-access-key-id',
    S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
    S3_BUCKET: 'test-bucket',
    JWT_ACCESS_SECRET: 'test-access-secret',
    JWT_REFRESH_SECRET: 'test-refresh-secret',
    CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
    TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
    // WACRM does not depend on the customer switch; off here to prove it.
    WHATSAPP_ENABLED: 'false',
    WHATSAPP_ACCESS_TOKEN: 'EAAG-test-token',
    WHATSAPP_PHONE_NUMBER_ID: '106540352242922',
    WHATSAPP_MARKETING_PHONE_NUMBER_ID: '999000111',
    WHATSAPP_API_BASE_URL: 'https://graph.facebook.com',
    WHATSAPP_API_VERSION: 'v23.0',
    WHATSAPP_COUNTRY_CODES: '91',
    WHATSAPP_TEST_TO: '',
    WHATSAPP_WABA_ID: '555000777',
    WHATSAPP_APP_ID: '424242',
    ...overrides,
  };
}

const okJson = (body: unknown, status = 200) =>
  vi.fn().mockResolvedValue({ ok: status < 400, status, json: async () => body });

const sentBody = (fetchMock: ReturnType<typeof vi.fn>, call = 0) => JSON.parse(String(fetchMock.mock.calls[call][1]?.body));

beforeEach(() => {
  vi.resetModules();
  vi.restoreAllMocks();
  process.env = baseEnv();
});

afterEach(() => {
  process.env = { ...originalEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('buildMessageBody (the CRM meta-api.ts bodies)', () => {
  it('text, with the quoted message as context', async () => {
    const { buildMessageBody } = await import('../../src/integrations/whatsapp');
    expect(buildMessageBody({ type: 'text', text: 'Hello' }, 'wamid.Q')).toEqual({
      type: 'text',
      text: { body: 'Hello' },
      context: { message_id: 'wamid.Q' },
    });
  });

  it('media: a link or a Meta id; audio drops the caption, only a document keeps a filename', async () => {
    const { buildMessageBody } = await import('../../src/integrations/whatsapp');
    expect(buildMessageBody({ type: 'image', link: 'https://s3/x.jpg', caption: 'Menu', filename: 'x.jpg' })).toEqual({
      type: 'image',
      image: { link: 'https://s3/x.jpg', caption: 'Menu' },
    });
    expect(buildMessageBody({ type: 'audio', link: 'https://s3/v.ogg', caption: 'ignored' })).toEqual({
      type: 'audio',
      audio: { link: 'https://s3/v.ogg' },
    });
    expect(buildMessageBody({ type: 'document', mediaId: 'MEDIA1', caption: 'Rates', filename: 'rates.pdf' })).toEqual({
      type: 'document',
      document: { id: 'MEDIA1', caption: 'Rates', filename: 'rates.pdf' },
    });
  });

  it('a reaction never quotes; template and interactive pass through', async () => {
    const { buildMessageBody } = await import('../../src/integrations/whatsapp');
    expect(buildMessageBody({ type: 'reaction', messageId: 'wamid.A', emoji: '👍' }, 'wamid.Q')).toEqual({
      type: 'reaction',
      reaction: { message_id: 'wamid.A', emoji: '👍' },
    });
    expect(buildMessageBody({ type: 'template', name: 'intro', language: 'gu', components: [] })).toEqual({
      type: 'template',
      template: { name: 'intro', language: { code: 'gu' }, components: [] },
    });
    const interactive = { type: 'button', body: { text: 'Pick' }, action: { buttons: [] } };
    expect(buildMessageBody({ type: 'interactive', interactive })).toEqual({ type: 'interactive', interactive });
  });
});

describe('sendWhatsAppMessage', () => {
  it('posts from the marketing number to the digits, with WHATSAPP_ENABLED off', async () => {
    const fetchMock = okJson({ messages: [{ id: 'wamid.OUT' }] });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { sendWhatsAppMessage } = await import('../../src/integrations/whatsapp');

    expect(await sendWhatsAppMessage('+91 98765 43210', { type: 'text', text: 'Hi' }, { contextMessageId: 'wamid.IN' })).toEqual({
      id: 'wamid.OUT',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v23.0/999000111/messages');
    expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer EAAG-test-token');
    expect(sentBody(fetchMock)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919876543210',
      type: 'text',
      text: { body: 'Hi' },
      context: { message_id: 'wamid.IN' },
    });
  });

  it('is diverted to WHATSAPP_TEST_TO, refuses other countries and sends nothing without credentials', async () => {
    process.env = baseEnv({ WHATSAPP_TEST_TO: '+911111111111' });
    const fetchMock = okJson({ messages: [{ id: 'wamid.OUT' }] });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    let mod = await import('../../src/integrations/whatsapp');
    await mod.sendWhatsAppMessage('919876543210', { type: 'text', text: 'Hi' });
    expect(sentBody(fetchMock).to).toBe('911111111111');

    vi.resetModules();
    process.env = baseEnv();
    mod = await import('../../src/integrations/whatsapp');
    expect(await mod.sendWhatsAppMessage('15125550101', { type: 'text', text: 'Hi' })).toEqual({
      id: null,
      errorCode: 'country_not_allowed',
    });

    vi.resetModules();
    process.env = baseEnv({ WHATSAPP_ACCESS_TOKEN: '' });
    const never = vi.fn();
    vi.stubGlobal('fetch', never as typeof fetch);
    mod = await import('../../src/integrations/whatsapp');
    expect(await mod.sendWhatsAppMessage('919876543210', { type: 'text', text: 'Hi' })).toEqual({ id: null, errorCode: 'disabled' });
    expect(never).not.toHaveBeenCalled();
  });

  it("returns Meta's code, details and title on a refusal, and 'network' when the request throws", async () => {
    vi.stubGlobal(
      'fetch',
      okJson(
        {
          error: {
            code: 131047,
            message: 'Re-engagement message',
            error_user_title: 'Message failed to send because more than 24 hours have passed',
            error_data: { details: 'Message failed to send because more than 24 hours have passed since the customer last replied' },
          },
        },
        400,
      ) as typeof fetch,
    );
    const { sendWhatsAppMessage } = await import('../../src/integrations/whatsapp');
    expect(await sendWhatsAppMessage('919876543210', { type: 'text', text: 'Hi' })).toEqual({
      id: null,
      errorCode: '131047',
      errorMessage: 'Message failed to send because more than 24 hours have passed since the customer last replied',
      errorTitle: 'Message failed to send because more than 24 hours have passed',
    });

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ECONNRESET')) as typeof fetch);
    expect(await sendWhatsAppMessage('919876543210', { type: 'text', text: 'Hi' })).toEqual({ id: null, errorCode: 'network' });
  });
});

describe('markWhatsAppRead', () => {
  it('posts the read receipt, with the typing indicator when asked', async () => {
    const fetchMock = okJson({ success: true });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { markWhatsAppRead } = await import('../../src/integrations/whatsapp');
    expect(await markWhatsAppRead('wamid.IN', { typing: true })).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe('https://graph.facebook.com/v23.0/999000111/messages');
    expect(sentBody(fetchMock)).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.IN',
      typing_indicator: { type: 'text' },
    });
  });
});

describe('media', () => {
  it('resolves a media id, accepting a numeric-string file size', async () => {
    vi.stubGlobal(
      'fetch',
      okJson({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', mime_type: 'image/jpeg', file_size: '2048' }) as typeof fetch,
    );
    const { getWhatsAppMediaInfo } = await import('../../src/integrations/whatsapp');
    expect(await getWhatsAppMediaInfo('MEDIA1')).toEqual({
      ok: true,
      url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1',
      mimeType: 'image/jpeg',
      fileSize: 2048,
    });
  });

  it('never sends the token to a host that is not Meta', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { downloadWhatsAppMedia } = await import('../../src/integrations/whatsapp');
    expect(await downloadWhatsAppMedia('https://evil.example.com/x', 1_000)).toEqual({ ok: false, reason: 'refused' });
    expect(await downloadWhatsAppMedia('http://lookaside.fbsbx.com/x', 1_000)).toEqual({ ok: false, reason: 'refused' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('downloads within the cap and refuses anything larger', async () => {
    const bytes = new Uint8Array(10).fill(7);
    const response = (declared?: string) => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png', ...(declared ? { 'content-length': declared } : {}) }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
    });
    const fetchMock = vi.fn().mockImplementation(async () => response());
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { downloadWhatsAppMedia } = await import('../../src/integrations/whatsapp');

    const got = await downloadWhatsAppMedia('https://lookaside.fbsbx.com/x', 100);
    expect(got.ok && got.bytes.length).toBe(10);
    expect(got.ok && got.contentType).toBe('image/png');
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Authorization).toBe('Bearer EAAG-test-token');

    // An undeclared length is still counted as it streams.
    expect(await downloadWhatsAppMedia('https://lookaside.fbsbx.com/x', 5)).toEqual({ ok: false, reason: 'too_large' });
    fetchMock.mockImplementationOnce(async () => response('5000000'));
    expect(await downloadWhatsAppMedia('https://lookaside.fbsbx.com/x', 100)).toEqual({ ok: false, reason: 'too_large' });
  });

  it('uploads bytes as multipart to the marketing number and returns the media id', async () => {
    const fetchMock = okJson({ id: 'MEDIA9' });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { uploadWhatsAppMedia } = await import('../../src/integrations/whatsapp');
    expect(await uploadWhatsAppMedia({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png', filename: 'h.png' })).toEqual({
      ok: true,
      id: 'MEDIA9',
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://graph.facebook.com/v23.0/999000111/media');
    const form = init?.body as FormData;
    expect(form.get('messaging_product')).toBe('whatsapp');
    expect(form.get('type')).toBe('image/png');
    expect((form.get('file') as File).size).toBe(3);
  });

  it("keeps Meta's status, code and trace id when it refuses an upload (2026-12-14: 500 #131000)", async () => {
    const fetchMock = okJson(
      {
        error: {
          message: '(#131000) Something went wrong',
          code: 131000,
          type: 'OAuthException',
          error_data: { messaging_product: 'whatsapp', details: 'Something went wrong' },
          fbtrace_id: 'A9LWdReJ9VKFQnQcTK9fBh7',
        },
      },
      500,
    );
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { logger } = await import('../../src/config/logger');
    const logged = vi.spyOn(logger, 'error');
    const { uploadWhatsAppMedia } = await import('../../src/integrations/whatsapp');
    expect(await uploadWhatsAppMedia({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png', filename: 'h.png' })).toEqual({
      ok: false,
      reason: 'refused',
      message: 'Something went wrong',
      status: 500,
      metaCode: 131000,
      trace: 'A9LWdReJ9VKFQnQcTK9fBh7',
    });
    // Logged, with the code under a name the logger does not redact.
    expect(logged).toHaveBeenCalledWith(
      expect.objectContaining({ status: 500, metaCode: 131000, fbtraceId: 'A9LWdReJ9VKFQnQcTK9fBh7', what: 'media_upload', bytes: 3 }),
      'WhatsApp media upload failed',
    );
  });
});

describe('whatsappPhoneHealth', () => {
  it("reads the marketing number's quality and adds the messaging limit when Meta gives it", async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.includes('messaging_limit')
          ? { whatsapp_business_manager_messaging_limit: 'TIER_1K', id: '999000111' }
          : { id: '999000111', display_phone_number: '+91 99999 00000', quality_rating: 'GREEN' },
    }));
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { whatsappPhoneHealth } = await import('../../src/integrations/whatsapp');
    expect(await whatsappPhoneHealth()).toEqual({
      ok: true,
      health: {
        id: '999000111',
        display_phone_number: '+91 99999 00000',
        quality_rating: 'GREEN',
        whatsapp_business_manager_messaging_limit: 'TIER_1K',
      },
    });
    expect(fetchMock.mock.calls.every(([u]) => String(u).startsWith('https://graph.facebook.com/v23.0/999000111?'))).toBe(true);
  });
});

describe('template manager', () => {
  it('lists every page by following the cursor on the configured base URL', async () => {
    process.env = baseEnv({ WHATSAPP_API_BASE_URL: 'http://127.0.0.1:9999' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: '1', name: 'a', language: 'en', status: 'APPROVED' }],
          paging: { cursors: { after: 'CUR1' }, next: 'https://graph.facebook.com/next-page' },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: '2', name: 'b', language: 'gu', status: 'PENDING' }], paging: { cursors: { after: 'CUR2' } } }),
      });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { listWhatsAppTemplates } = await import('../../src/integrations/whatsapp');

    const result = await listWhatsAppTemplates();
    expect(result.ok && result.templates.map((t) => t.name)).toEqual(['a', 'b']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = new URL(String(fetchMock.mock.calls[1][0]));
    expect(second.origin + second.pathname).toBe('http://127.0.0.1:9999/v23.0/555000777/message_templates');
    expect(second.searchParams.get('after')).toBe('CUR1');
  });

  it('needs WHATSAPP_WABA_ID, and an app id only for header samples', async () => {
    process.env = baseEnv({ WHATSAPP_WABA_ID: '', WHATSAPP_APP_ID: '' });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const mod = await import('../../src/integrations/whatsapp');
    expect(mod.whatsappTemplatesReady()).toBe(false);
    expect(await mod.listWhatsAppTemplates()).toEqual({ ok: false, reason: 'no_waba' });
    expect(await mod.createWhatsAppTemplate({ name: 'x', language: 'en', category: 'MARKETING', components: [] })).toEqual({
      ok: false,
      reason: 'no_waba',
    });
    expect(await mod.uploadWhatsAppTemplateSample({ bytes: new Uint8Array([1]), mimeType: 'image/png', fileName: 'a.png' })).toEqual({
      ok: false,
      reason: 'no_app_id',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates on the account, and a delete of something already gone counts as done', async () => {
    const fetchMock = okJson({ id: 'T1', status: 'PENDING', category: 'MARKETING' });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const mod = await import('../../src/integrations/whatsapp');
    const payload = { name: 'offer', language: 'en', category: 'MARKETING', components: [{ type: 'BODY', text: 'Hi' }] };
    expect(await mod.createWhatsAppTemplate(payload)).toEqual({ ok: true, id: 'T1', status: 'PENDING', category: 'MARKETING' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://graph.facebook.com/v23.0/555000777/message_templates');
    expect(sentBody(fetchMock)).toEqual(payload);

    vi.stubGlobal('fetch', okJson({ error: { code: 100, message: 'Template does not exist' } }, 404) as typeof fetch);
    expect(await mod.deleteWhatsAppTemplate({ name: 'offer', metaTemplateId: 'T1' })).toEqual({ ok: true });

    const refused = okJson({ error: { code: 200, message: 'Permissions error' } }, 403);
    vi.stubGlobal('fetch', refused as typeof fetch);
    expect(await mod.deleteWhatsAppTemplate({ name: 'offer', metaTemplateId: 'T1' })).toEqual({
      ok: false,
      reason: 'refused',
      metaCode: 200,
      message: 'Permissions error',
    });
    const url = new URL(String(refused.mock.calls[0][0]));
    expect(refused.mock.calls[0][1]?.method).toBe('DELETE');
    expect(url.searchParams.get('name')).toBe('offer');
    expect(url.searchParams.get('hsm_id')).toBe('T1');
  });

  it('uploads a header sample in two steps, the second with OAuth and offset 0', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ id: 'upload:MTph?sig=ARZ' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ h: '4::aW1hZ2U=' }) });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const { uploadWhatsAppTemplateSample } = await import('../../src/integrations/whatsapp');
    expect(await uploadWhatsAppTemplateSample({ bytes: new Uint8Array([1, 2]), mimeType: 'image/png', fileName: 'a.png' })).toEqual({
      ok: true,
      handle: '4::aW1hZ2U=',
    });
    const start = new URL(String(fetchMock.mock.calls[0][0]));
    expect(start.pathname).toBe('/v23.0/424242/uploads');
    expect(start.searchParams.get('file_length')).toBe('2');
    expect(start.searchParams.has('access_token')).toBe(false);
    expect(fetchMock.mock.calls[1][0]).toBe('https://graph.facebook.com/v23.0/upload:MTph?sig=ARZ');
    const headers = fetchMock.mock.calls[1][1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('OAuth EAAG-test-token');
    expect(headers.file_offset).toBe('0');
  });
});
