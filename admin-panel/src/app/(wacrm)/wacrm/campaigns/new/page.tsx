'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { toast } from 'sonner';
import { Check, Copy, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { CampaignAudiencePreview, CampaignAudienceStore, MessageTemplate } from '@wacrm/types';
import { Step1ChooseTemplate } from '@wacrm/components/broadcasts/step1-choose-template';
import { Step3Personalize } from '@wacrm/components/broadcasts/step3-personalize';
import { StepContacts } from '@wacrm/components/campaigns/step-contacts';
import { StepBatches, parseBatchSize, type BatchSettings } from '@wacrm/components/campaigns/step-batches';
import { fetchAccountTemplates } from '@wacrm/lib/settings/account-catalog';
import { createCampaign, getDailyCap, getPrefill, type CampaignVariables } from '@wacrm/lib/campaigns';
import { splitBatches } from '@wacrm/lib/campaign-batches';
import { fitSchedule, scheduleValid, type ScheduleEntry } from '@wacrm/lib/campaign-schedule';

const steps = ['template', 'contacts', 'batches'] as const;

type Mapping = { type: 'static' | 'field'; value: string; fallback?: string };

/**
 * New campaign (docs/wacrm.md "Campaigns"): Template → Contacts → Batches. The Template step is
 * Broadcasts' own two screens (choose, then the values and header), unchanged; a campaign goes to
 * stores only, so there are no typed numbers and no fallbacks. `?from=<id>` is Duplicate: the
 * wizard opens with that campaign's settings and stores, judged again as they are now.
 *
 * `useSearchParams` needs a Suspense boundary for the production build (see settings/page.tsx).
 */
export default function NewCampaignPage() {
  return (
    <Suspense fallback={null}>
      <NewCampaignInner />
    </Suspense>
  );
}

function NewCampaignInner() {
  const router = useRouter();
  const from = useSearchParams().get('from');
  const t = useTranslations('Campaigns.new');

  const [step, setStep] = useState(0);
  // The Template step's two screens: Broadcasts' Choose, then its Personalize.
  const [templatePhase, setTemplatePhase] = useState<'choose' | 'personalize'>('choose');
  const [template, setTemplate] = useState<MessageTemplate | null>(null);
  const [variables, setVariables] = useState<Record<string, Mapping>>({});
  const [headerMediaUrl, setHeaderMediaUrl] = useState('');
  const [contactIds, setContactIds] = useState<string[] | undefined>(undefined);
  const [skipAlreadyReceived, setSkipAlreadyReceived] = useState(true);
  const [preview, setPreview] = useState<CampaignAudiencePreview | null>(null);
  const [stores, setStores] = useState<CampaignAudienceStore[] | null>(null);
  const [settings, setSettings] = useState<BatchSettings>({
    name: '',
    batchSize: '200',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata',
  });
  // The owner's edits to the batch times (empty = the defaults: 10:00, Batch 1 today or tomorrow,
  // a day apart), and the moment the defaults are made from: when the Batches step opens.
  const [schedule, setSchedule] = useState<ScheduleEntry[]>([]);
  const [defaultsAt, setDefaultsAt] = useState(() => new Date());
  const [creating, setCreating] = useState(false);
  // One id for this wizard: a double click returns the campaign the first request made.
  const [requestId] = useState(() => crypto.randomUUID());
  const [copyOf, setCopyOf] = useState<string | null>(null);
  const [loadingCopy, setLoadingCopy] = useState(!!from);

  // The batch size starts at the daily limit (WHATSAPP_DAILY_CAP), unless a copy says otherwise.
  useEffect(() => {
    if (from) return;
    let live = true;
    getDailyCap().then(({ data }) => {
      if (live && data) setSettings((s) => ({ ...s, batchSize: String(data.cap) }));
    });
    return () => {
      live = false;
    };
  }, [from]);

  // Duplicate: the copied campaign's settings and stores.
  useEffect(() => {
    if (!from) return;
    let live = true;
    (async () => {
      const { data, error } = await getPrefill(from);
      if (!live) return;
      if (error || !data) {
        toast.error(t('errorPrefill', { error: error?.message ?? '' }));
        setLoadingCopy(false);
        return;
      }
      const templates = await fetchAccountTemplates().catch(() => [] as MessageTemplate[]);
      if (!live) return;
      const tpl = templates.find((x) => x.id === data.template_id && x.status === 'APPROVED') ?? null;
      if (!tpl) toast.error(t('templateMissing'));
      setTemplate(tpl);
      setVariables(data.variables ?? {});
      setHeaderMediaUrl(data.header_media_url ?? '');
      setContactIds(data.contact_ids);
      setSkipAlreadyReceived(data.skip_already_received);
      // The copy's batch times have passed: the wizard makes fresh ones in its time zone.
      setSettings({
        name: data.name,
        batchSize: String(data.batch_size),
        timezone: data.timezone,
      });
      setCopyOf(data.name.replace(/ \(copy\)$/, ''));
      setLoadingCopy(false);
    })();
    return () => {
      live = false;
    };
  }, [from, t]);

  const onPreview = useCallback((p: CampaignAudiencePreview | null) => setPreview(p), []);
  const onStores = useCallback((s: CampaignAudienceStore[] | null) => setStores(s), []);

  // The first ticked store, in the list's order: the review's preview shows its details.
  const firstStoreId =
    (stores ?? []).find((s) => !s.exclusion && (contactIds === undefined || contactIds.includes(s.id)))?.id ?? null;

  async function handleCreate() {
    if (!template || creating) return;
    const batchSize = parseBatchSize(settings.batchSize);
    if (!batchSize) return;
    const times = fitSchedule(schedule, splitBatches(preview?.count ?? 0, batchSize).length, settings.timezone, defaultsAt);
    if (!scheduleValid(times)) return;
    setCreating(true);
    // A campaign goes to stores only: a fallback (for typed numbers) is never sent.
    const vars: CampaignVariables = Object.fromEntries(
      Object.entries(variables).map(([k, { type, value }]) => [k, { type, value }]),
    );
    const { data, error } = await createCampaign({
      name: settings.name.trim(),
      template_id: template.id,
      contactIds,
      variables: vars,
      headerMediaUrl: headerMediaUrl.trim() || null,
      skipAlreadyReceived,
      batchSize,
      timezone: settings.timezone,
      schedule: times,
      requestId,
    });
    if (error || !data) {
      toast.error(t('createFailed', { error: error?.message ?? '' }));
      setCreating(false);
      return;
    }
    toast.success(t('created'));
    router.push(`/wacrm/campaigns/${data.campaign.id}`);
  }

  if (loadingCopy) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-primary" />
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl space-y-8">
      <div>
        <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">{t('subtitle')}</p>
        {copyOf && (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Copy className="h-3.5 w-3.5" />
            {t('duplicateOf', { name: copyOf })}
          </p>
        )}
      </div>

      <div className="flex items-center justify-between">
        {steps.map((key, index) => {
          const isActive = index === step;
          const isDone = index < step;
          return (
            <div key={key} className="flex flex-1 items-center">
              <div className="flex items-center gap-2">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-all ${
                    isDone
                      ? 'bg-primary text-primary-foreground'
                      : isActive
                        ? 'border-2 border-primary bg-primary/10 text-primary'
                        : 'border border-border bg-muted text-muted-foreground'
                  }`}
                >
                  {isDone ? <Check className="h-4 w-4" /> : index + 1}
                </div>
                <span
                  className={`hidden text-sm font-medium sm:block ${
                    isActive ? 'text-foreground' : isDone ? 'text-primary' : 'text-muted-foreground'
                  }`}
                >
                  {t(`steps.${key}`)}
                </span>
              </div>
              {index < steps.length - 1 && <div className={`mx-3 h-px flex-1 ${index < step ? 'bg-primary' : 'bg-muted'}`} />}
            </div>
          );
        })}
      </div>

      <div className="relative min-h-[400px]">
        {step === 0 && templatePhase === 'choose' && (
          <Step1ChooseTemplate
            selectedTemplate={template}
            onSelect={(tpl) => {
              // Another template has other placeholders: its values start empty.
              if (tpl?.id !== template?.id) {
                setVariables({});
                setHeaderMediaUrl('');
              }
              setTemplate(tpl);
            }}
            onNext={() => setTemplatePhase('personalize')}
            onBack={() => router.push('/wacrm/campaigns')}
          />
        )}
        {step === 0 && templatePhase === 'personalize' && template && (
          <Step3Personalize
            template={template}
            hasTypedNumbers={false}
            variables={variables}
            onUpdate={setVariables}
            headerMediaUrl={headerMediaUrl}
            onHeaderMediaUrlChange={setHeaderMediaUrl}
            onNext={() => setStep(1)}
            onBack={() => setTemplatePhase('choose')}
          />
        )}
        {step === 1 && template && (
          <StepContacts
            templateId={template.id}
            contactIds={contactIds}
            onContactIdsChange={setContactIds}
            skipAlreadyReceived={skipAlreadyReceived}
            onSkipAlreadyReceivedChange={setSkipAlreadyReceived}
            onPreview={onPreview}
            onStores={onStores}
            onNext={() => {
              // Fresh defaults each time the step opens; edits made on it before are kept.
              setDefaultsAt(new Date());
              setStep(2);
            }}
            onBack={() => {
              setStep(0);
              setTemplatePhase('personalize');
            }}
          />
        )}
        {step === 2 && template && (
          <StepBatches
            template={template}
            variables={variables}
            preview={preview}
            firstStoreId={firstStoreId}
            audience={{ contactIds, templateId: template.id, skipAlreadyReceived }}
            stores={stores}
            settings={settings}
            onChange={setSettings}
            schedule={schedule}
            onScheduleChange={setSchedule}
            defaultsAt={defaultsAt}
            onCreate={handleCreate}
            onBack={() => setStep(1)}
            creating={creating}
          />
        )}
      </div>
    </div>
  );
}
