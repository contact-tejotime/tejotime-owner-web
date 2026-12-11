'use client';

import { useEffect, useMemo, useState } from 'react';
import { wacrmFetch } from '@wacrm/data/client';
import { Contact, MessageTemplate } from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import { Input } from '@wacrm/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@wacrm/components/ui/select';
import { ArrowLeft, ArrowRight, Eye, ImageIcon, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { extractTemplateVariables } from '@wacrm/lib/whatsapp/template-validators';
import { frontendUrl } from '@/lib/frontend-url';

// WACRM: a value is typed in, or read from the store. The CRM's "Custom Field" source is gone
// (client, 2026-12-03: no custom fields); the server still sends an old draft that used one.
type VariableType = 'static' | 'field';

interface VariableMapping {
  type: VariableType;
  value: string;
  /** What a typed number gets instead of a store detail it has none of (2026-12-10). */
  fallback?: string;
}

/**
 * The store details a typed number fills without a fallback: its own number, and the details the
 * server already has stand-ins for. Mirrors backend lib/wacrm-broadcast.ts needsTypedFallback.
 */
const TYPED_SAFE_FIELDS: ReadonlySet<string> = new Set(['phone', 'city', 'area', 'category']);
const TYPED_STAND_INS: Record<string, string> = { city: 'your city', area: 'your area', category: 'business' };
/** The number the typed-number preview shows. */
const SAMPLE_TYPED_PHONE = '+919876543210';

function needsTypedFallback(m: VariableMapping): boolean {
  if (m.type === 'static') return false;
  return !TYPED_SAFE_FIELDS.has(m.value);
}

interface Step3Props {
  template: MessageTemplate;
  /** The audience has typed numbers: store details they lack need a value of their own. */
  hasTypedNumbers?: boolean;
  variables: Record<string, VariableMapping>;
  onUpdate: (variables: Record<string, VariableMapping>) => void;
  /** Media URL for an IMAGE/VIDEO/DOCUMENT header, when the template has one. */
  headerMediaUrl: string;
  onHeaderMediaUrlChange: (url: string) => void;
  onNext: () => void;
  onBack: () => void;
}

const MEDIA_HEADER_TYPES = ['image', 'video', 'document'] as const;
type MediaHeaderType = (typeof MEDIA_HEADER_TYPES)[number];

function isMediaHeaderType(value: unknown): value is MediaHeaderType {
  return MEDIA_HEADER_TYPES.includes(value as MediaHeaderType);
}

// WACRM: a file uploaded to the template (Settings → Templates) is served from our own media route,
// a same-origin path rather than a full URL; the server reads it from the bucket when sending.
const OWN_MEDIA_PREFIX = '/api/wacrm/media/';

function isValidHttpUrl(value: string): boolean {
  if (value.startsWith(OWN_MEDIA_PREFIX)) return true;
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * WACRM: "Store Details", the store's own data, read from the store when the broadcast is sent
 * (backend lib/wacrm-broadcast.ts STORE_DETAIL_FIELDS: keep the two lists the same). company = the
 * store's name, phone = its WhatsApp number.
 */
const storeDetailFields = [
  { value: 'company', labelKey: 'company' },
  { value: 'phone', labelKey: 'phone' },
  { value: 'city', labelKey: 'city' },
  { value: 'area', labelKey: 'area' },
  { value: 'page_url', labelKey: 'page_url' },
  { value: 'review_url', labelKey: 'review_url' },
] as const;

/**
 * No longer offered (client, 2026-12-03), but a draft saved with one still sends (backend
 * LEGACY_DETAIL_FIELDS), so the trigger still needs its label. Owner name and email were dropped
 * because Create store saves the owner as "<store> Owner" with no email.
 */
const legacyDetailFields = [
  { value: 'name', labelKey: 'name' },
  { value: 'email', labelKey: 'email' },
  { value: 'category', labelKey: 'category' },
] as const;

const SAMPLE_CONTACT: Contact = {
  id: 'sample',
  user_id: '',
  account_id: '',
  name: 'John Doe',
  phone: '+1234567890',
  email: 'john@example.com',
  company: 'Acme Corp',
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

export function Step3Personalize({
  template,
  hasTypedNumbers = false,
  variables,
  onUpdate,
  headerMediaUrl,
  onHeaderMediaUrlChange,
  onNext,
  onBack,
}: Step3Props) {
  const t = useTranslations('Broadcasts.wizard');
  const [firstContact, setFirstContact] = useState<Contact | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(true);

  // A representative contact for the live preview. Fall back to sample
  // data if no contacts exist yet.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      // The newest store stands in for every recipient in the preview.
      const contactRes = await wacrmFetch<{ contacts: Contact[] }>('/contacts', { query: { pageSize: 1 } });
      if (cancelled) return;
      setFirstContact(contactRes.data?.contacts[0] ?? null);
      setLoadingPreview(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Each dropdown's value → label, for the trigger.
  const typeLabels = useMemo(
    () => ({
      static: t('personalize.typeStatic'),
      field: t('personalize.typeContact'),
    }),
    [t],
  );
  const storeDetailLabels = useMemo(
    () =>
      Object.fromEntries(
        [...storeDetailFields, ...legacyDetailFields].map((f) => [f.value, t(`personalize.fieldMap.${f.labelKey}`)]),
      ),
    [t],
  );
  // Positional {{1}} or named {{customer_name}} placeholders.
  const placeholders = useMemo(
    () => extractTemplateVariables(template.body_text).map((k) => `{{${k}}}`),
    [template.body_text],
  );

  // Templates with an IMAGE/VIDEO/DOCUMENT header need a media URL at
  // send time — Meta requires the media component on every delivery and
  // rejects the broadcast without it. The field is hidden for text-only
  // headers.
  const mediaHeaderType = isMediaHeaderType(template.header_type)
    ? template.header_type
    : null;

  // Seed the field with the template's stored sample URL the first time
  // we land on a media-header template, so the common "reuse the
  // approved media" case needs no typing. Only seeds when empty to avoid
  // clobbering a URL the user already edited.
  useEffect(() => {
    if (mediaHeaderType && !headerMediaUrl && template.header_media_url) {
      onHeaderMediaUrlChange(template.header_media_url);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaHeaderType, template.header_media_url]);

  // WACRM (client, 2026-12-11): a template with its own image (made in WACRM, or given one with
  // backend/scripts/wacrm-template-image.ts) shows that image instead of asking for a URL. "Use a
  // different image" opens the box for this send only; the template keeps its image.
  const ownImage = mediaHeaderType ? (template.header_media_url ?? null) : null;
  const usingOwnImage = Boolean(ownImage) && headerMediaUrl.trim() === ownImage;

  const headerMediaError = useMemo<'missing' | 'invalid' | null>(() => {
    if (!mediaHeaderType) return null;
    const value = headerMediaUrl.trim();
    if (!value) return 'missing';
    if (!isValidHttpUrl(value)) return 'invalid';
    return null;
  }, [mediaHeaderType, headerMediaUrl]);

  /**
   * A placeholder is "unmapped" if the user hasn't picked either a
   * static value or a store detail. Blocks Next until
   * every placeholder has something — otherwise the broadcast would
   * ship with empty strings and confuse recipients.
   */
  const unmappedKeys = useMemo(() => {
    const missing: string[] = [];
    for (const placeholder of placeholders) {
      const key = placeholder.replace(/^\{\{|\}\}$/g, '');
      const mapping = variables[key];
      if (!mapping || !mapping.value?.trim()) {
        missing.push(placeholder);
      }
    }
    return missing;
  }, [placeholders, variables]);

  /** Mapped placeholders still without a value for typed numbers (the server refuses the send). */
  const fallbackMissingKeys = useMemo(() => {
    if (!hasTypedNumbers) return [];
    return placeholders.filter((placeholder) => {
      const mapping = variables[placeholder.replace(/^\{\{|\}\}$/g, '')];
      return mapping?.value?.trim() && needsTypedFallback(mapping) && !mapping.fallback?.trim();
    });
  }, [hasTypedNumbers, placeholders, variables]);

  /** What a typed number gets: the same rules as the server's resolveVariables for `typed`. */
  const typedPreviewText = useMemo(() => {
    if (!hasTypedNumbers) return null;
    let text = template.body_text;
    for (const placeholder of placeholders) {
      const mapping = variables[placeholder.replace(/^\{\{|\}\}$/g, '')];
      if (!mapping?.value) continue;
      const fallback = mapping.fallback?.trim() ?? '';
      const replacement =
        mapping.type === 'static'
          ? mapping.value
          : mapping.value === 'phone'
            ? SAMPLE_TYPED_PHONE
            : fallback || TYPED_STAND_INS[mapping.value] || placeholder;
      text = text.replaceAll(placeholder, replacement);
    }
    return text;
  }, [hasTypedNumbers, template.body_text, placeholders, variables]);

  function updateVariable(key: string, patch: Partial<VariableMapping>) {
    const current = variables[key] ?? { type: 'static' as VariableType, value: '' };
    onUpdate({
      ...variables,
      [key]: { ...current, ...patch },
    });
  }

  /**
   * Substitute placeholders using the first real contact where
   * possible. Placeholders keyed by "{{N}}" or "{{name}}" map to
   * variable key "N" / "name".
   */
  const previewText = useMemo(() => {
    const contact = firstContact ?? {
      ...SAMPLE_CONTACT,
      name: t('personalize.sampleName'),
      company: t('personalize.sampleCompany'),
    };

    let text = template.body_text;
    for (const placeholder of placeholders) {
      const key = placeholder.replace(/^\{\{|\}\}$/g, '');
      const mapping = variables[key];
      let replacement = placeholder;

      if (mapping) {
        if (mapping.type === 'static' && mapping.value) {
          replacement = mapping.value;
        } else if (mapping.type === 'field' && mapping.value) {
          const store = contact.store;
          // The same stand-ins the server sends (lib/wacrm-broadcast.ts resolveVariables). The page
          // link is previewed on this panel's NEXT_PUBLIC_FRONTEND_URL; the server uses its own
          // PUBLIC_WEB_URL, normally the same site.
          const fieldMap: Record<string, string | undefined> = {
            name: contact.name,
            phone: contact.phone,
            email: contact.email?.trim() || contact.company,
            company: contact.company,
            city: store?.city?.trim() || 'your city',
            area: store?.area?.trim() || store?.city?.trim() || 'your area',
            category: store?.category?.trim() || 'business',
            page_url: `${frontendUrl()}/${store?.phone ?? ''}?src=${encodeURIComponent(`wa_${template.name}`)}`,
            // The store's own Google link, else the review short link that opens its page until
            // one is set (the server's rule, broadcasts.service.ts).
            review_url: store?.google_review_url?.trim() || `${frontendUrl()}/${store?.phone ?? ''}/r`,
          };
          replacement = fieldMap[mapping.value] || placeholder;
        }
      }
      text = text.replaceAll(placeholder, replacement);
    }
    return text;
  }, [
    template.body_text,
    template.name,
    variables,
    placeholders,
    firstContact,
    t,
  ]);

  const previewLabel = firstContact
    ? firstContact.name || firstContact.phone
    : t('personalize.previewSample');

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('personalize.title')}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('personalize.subtitle')}
        </p>
      </div>

      {mediaHeaderType && (
        <div className="rounded-xl border border-border bg-card/50 p-4">
          <div className="mb-3 flex items-center gap-2">
            <ImageIcon className="h-4 w-4 text-primary" />
            <p className="text-sm font-medium text-foreground">{t('personalize.headerImage')}</p>
            <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-medium uppercase text-primary">
              {mediaHeaderType}
            </span>
          </div>
          {usingOwnImage && ownImage ? (
            <>
              <p className="text-xs text-muted-foreground">
                {t(mediaHeaderType === 'image' ? 'personalize.ownImageDesc' : 'personalize.ownMediaDesc')}
              </p>
              {mediaHeaderType === 'image' && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={ownImage}
                  alt={t('personalize.headerPreviewAlt')}
                  className="mt-3 max-h-40 rounded-lg border border-border object-contain"
                />
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-3"
                onClick={() => onHeaderMediaUrlChange('')}
              >
                {t('personalize.useOtherImage')}
              </Button>
            </>
          ) : (
            <>
              <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                {t('personalize.imageUrl')}
              </label>
              <Input
                type="url"
                value={headerMediaUrl}
                onChange={(e) => onHeaderMediaUrlChange(e.target.value)}
                placeholder={t('personalize.imageUrlPlaceholder')}
                className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
              />
              <p className="mt-1.5 text-xs text-muted-foreground">
                {t('personalize.headerImageDesc')}
              </p>
              {mediaHeaderType === 'image' &&
                headerMediaError === null &&
                headerMediaUrl.trim() && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={headerMediaUrl.trim()}
                    alt={t('personalize.headerPreviewAlt')}
                    className="mt-3 max-h-40 rounded-lg border border-border object-contain"
                  />
                )}
              {headerMediaError && (
                <p className="mt-1.5 text-xs text-amber-600">
                  {headerMediaError === 'missing'
                    ? t('personalize.mediaUrlRequired')
                    : t('personalize.mediaUrlInvalid')}
                </p>
              )}
              {ownImage && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3"
                  onClick={() => onHeaderMediaUrlChange(ownImage)}
                >
                  {t('personalize.useOwnImage')}
                </Button>
              )}
            </>
          )}
        </div>
      )}

      {placeholders.length === 0 && !mediaHeaderType ? (
        <div className="rounded-xl border border-border bg-card/50 p-6 text-center">
          <p className="text-sm text-muted-foreground">
            {t('personalize.noPreview')}
          </p>
        </div>
      ) : placeholders.length === 0 ? null : (
        <div className="space-y-4">
          {placeholders.map((placeholder) => {
            const key = placeholder.replace(/^\{\{|\}\}$/g, '');
            const mapping = variables[key] ?? { type: 'static', value: '' };

            return (
              <div
                key={placeholder}
                className="rounded-xl border border-border bg-card/50 p-4"
              >
                <div className="mb-3 flex items-center gap-2">
                  <span className="inline-flex items-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-mono font-medium text-primary">
                    {placeholder}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {t('personalize.type')}
                    </label>
                    {/* `items` gives the trigger each value's label: without it Base UI shows the
                        raw value ("field"). */}
                    <Select
                      value={mapping.type}
                      items={typeLabels}
                      onValueChange={(val) => {
                        if (val) updateVariable(key, { type: val as VariableType, value: '' });
                      }}
                    >
                      <SelectTrigger className="w-full border-border bg-muted text-foreground">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="border-border bg-popover">
                        <SelectItem value="static">{t('personalize.typeStatic')}</SelectItem>
                        <SelectItem value="field">{t('personalize.typeContact')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div>
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {mapping.type === 'static'
                        ? t('personalize.staticValue')
                        : t('personalize.contactField')}
                    </label>
                    {mapping.type === 'static' ? (
                      <Input
                        value={mapping.value}
                        onChange={(e) =>
                          updateVariable(key, { value: e.target.value })
                        }
                        placeholder={t('personalize.enterValue')}
                        className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                      />
                    ) : (
                      // null, not undefined, while nothing is chosen: a Select that starts at
                      // undefined is uncontrolled, and turning controlled on the first pick made
                      // Base UI log an error (the dev overlay's "1 Issue" on choosing "phone").
                      <Select
                        value={mapping.value || null}
                        items={storeDetailLabels}
                        onValueChange={(val) =>
                          updateVariable(key, { value: val || '' })
                        }
                      >
                        <SelectTrigger className="w-full border-border bg-muted text-foreground">
                          <SelectValue placeholder={t('personalize.selectContactField')} />
                        </SelectTrigger>
                        <SelectContent className="border-border bg-popover">
                          {storeDetailFields.map((field) => (
                            <SelectItem key={field.value} value={field.value}>
                              {t(`personalize.fieldMap.${field.labelKey}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                </div>

                {hasTypedNumbers && mapping.value && needsTypedFallback(mapping) && (
                  <div className="mt-3">
                    <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
                      {t('personalize.fallbackLabel')}
                    </label>
                    <Input
                      value={mapping.fallback ?? ''}
                      maxLength={60}
                      onChange={(e) => updateVariable(key, { fallback: e.target.value })}
                      placeholder={t('personalize.fallbackPlaceholder')}
                      className="border-border bg-muted text-foreground placeholder:text-muted-foreground"
                    />
                    <p className="mt-1.5 text-xs text-muted-foreground">{t('personalize.fallbackHint')}</p>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Live Preview: the same bubble as a sent message in the Inbox (message-bubble.tsx). Theme
          colours only, so it follows the light/dark switch (client, 2026-12-08: it was always dark). */}
      <div className="rounded-xl border border-border bg-card/50 p-4">
        <div className="mb-3 flex items-center gap-2">
          <Eye className="h-4 w-4 text-primary" />
          <p className="text-sm font-medium text-foreground">{t('personalize.preview')}</p>
          <span className="text-xs text-muted-foreground">({previewLabel})</span>
          {loadingPreview && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
          )}
        </div>
        <div className="rounded-lg bg-muted p-3">
          <div className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-primary px-3 py-2 text-primary-foreground">
            <p className="whitespace-pre-wrap break-words text-sm">
              {previewText}
            </p>
          </div>
        </div>
        {typedPreviewText !== null && (
          <div className="mt-3 rounded-lg bg-muted p-3">
            <p className="mb-2 text-xs text-muted-foreground">
              {t('personalize.previewTyped')}
            </p>
            <div className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-primary px-3 py-2 text-primary-foreground">
              <p className="whitespace-pre-wrap break-words text-sm">{typedPreviewText}</p>
            </div>
          </div>
        )}
      </div>

      {fallbackMissingKeys.length > 0 && unmappedKeys.length === 0 && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600">
          {t.rich('personalize.fallbackMissing', {
            keys: fallbackMissingKeys.join(', '),
            mono: (chunks) => <span className="font-mono font-semibold">{chunks}</span>,
          })}
        </div>
      )}

      {unmappedKeys.length > 0 && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-600">
          {t.rich('personalize.unmappedWarning', {
            keys: unmappedKeys.join(', '),
            mono: (chunks) => <span className="font-mono font-semibold">{chunks}</span>,
          })}
        </div>
      )}

      <div className="flex items-center justify-between border-t border-border pt-4">
        <Button
          variant="outline"
          onClick={onBack}
          className="border-border text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4" />
          {t('back')}
        </Button>
        <Button
          onClick={onNext}
          disabled={unmappedKeys.length > 0 || fallbackMissingKeys.length > 0 || headerMediaError !== null}
          className="bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
        >
          {t('next')}
          <ArrowRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
