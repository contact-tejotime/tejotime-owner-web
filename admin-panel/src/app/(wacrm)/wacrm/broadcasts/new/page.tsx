'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { wacrmFetch } from '@wacrm/data/client';
import { toast } from 'sonner';
import { Broadcast, MessageTemplate } from '@wacrm/types';
import type { AudienceConfig } from '@wacrm/lib/broadcast-audience';
import { Step1ChooseTemplate } from '@wacrm/components/broadcasts/step1-choose-template';
import { Step2SelectAudience } from '@wacrm/components/broadcasts/step2-select-audience';
import { Step3Personalize } from '@wacrm/components/broadcasts/step3-personalize';
import { Step4ScheduleSend } from '@wacrm/components/broadcasts/step4-schedule-send';
import { Check } from 'lucide-react';
import { useTranslations } from 'next-intl';

const steps = [
  { label: 'template', key: 'template' },
  { label: 'audience', key: 'audience' },
  { label: 'personalize', key: 'personalize' },
  { label: 'send', key: 'send' },
] as const;

export default function NewBroadcastPage() {
  const router = useRouter();
  const t = useTranslations('Broadcasts.new');
  // WACRM: the server builds the recipient list and the TejoTime background sender delivers it
  // (docs/wacrm.md "Broadcasts"), so Send is one request: no in-browser loop, no progress to follow
  // here. The broadcast's page shows the funnel filling in.
  const [isProcessing, setIsProcessing] = useState(false);
  // One id for this wizard: a double click, or a retry after a dropped response, returns the
  // broadcast the first request made instead of sending it twice.
  const [requestId] = useState(() => crypto.randomUUID());

  const [currentStep, setCurrentStep] = useState(0);
  const [template, setTemplate] = useState<MessageTemplate | null>(null);
  // Contacts are stores, so there is no CSV audience; numbers that are not stores are typed in.
  const [audience, setAudience] = useState<AudienceConfig>({ type: 'all' });
  const [variables, setVariables] = useState<
    Record<string, { type: 'static' | 'field'; value: string; fallback?: string }>
  >({});
  const hasTypedNumbers = (audience.typedNumbers?.length ?? 0) > 0;
  const [headerMediaUrl, setHeaderMediaUrl] = useState('');
  const [name, setName] = useState('');

  /** The broadcast as the wizard has it; `mode` says whether to queue it now or keep it as a draft. */
  function saveBroadcast(mode: 'send' | 'draft') {
    return wacrmFetch<{ broadcast: Broadcast }>('/broadcasts', {
      method: 'POST',
      body: {
        mode,
        name: name.trim(),
        template_id: template!.id,
        audience,
        // A fallback only matters to typed numbers: without them it is not sent at all.
        variables: hasTypedNumbers
          ? variables
          : Object.fromEntries(Object.entries(variables).map(([k, { type, value }]) => [k, { type, value }])),
        headerMediaUrl: headerMediaUrl.trim() || null,
        requestId,
      },
    });
  }

  async function handleSend() {
    if (!template || isProcessing) return;

    setIsProcessing(true);
    const { data, error } = await saveBroadcast('send');
    if (error || !data) {
      // The server says why in plain words (nobody in the audience can be messaged, sending is
      // off, the template is not approved, ...).
      console.error('Broadcast failed:', error);
      toast.error(error?.message ?? t('broadcastFailed'));
      setIsProcessing(false);
      return;
    }
    router.push(`/wacrm/broadcasts/${data.broadcast.id}`);
  }

  /**
   * Saves the broadcast as a draft — no recipients, nothing queued. WACRM
   * keeps everything the wizard set (template, audience, variables, header),
   * so the draft's page can send it later, to the audience as it is then.
   */
  async function handleSaveDraft() {
    if (!template || !name.trim()) {
      toast.error(t('toastGiveName'));
      return;
    }
    if (isProcessing) return;

    setIsProcessing(true);
    const { error } = await saveBroadcast('draft');
    if (error) {
      toast.error(t('toastFailedDraft', { error: error.message }));
      setIsProcessing(false);
      return;
    }
    toast.success(t('toastDraftSaved'));
    router.push('/wacrm/broadcasts');
  }

  return (
    <div className="mx-auto max-w-3xl space-y-8">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('subtitle')}
        </p>
      </div>

      {/* Step Indicator */}
      <div className="flex items-center justify-between">
        {steps.map((step, index) => {
          const isActive = index === currentStep;
          const isCompleted = index < currentStep;

          return (
            <div key={step.key} className="flex flex-1 items-center">
              <div className="flex items-center gap-2">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-medium transition-all ${
                    isCompleted
                      ? 'bg-primary text-primary-foreground'
                      : isActive
                        ? 'border-2 border-primary bg-primary/10 text-primary'
                        : 'border border-border bg-muted text-muted-foreground'
                  }`}
                >
                  {isCompleted ? <Check className="h-4 w-4" /> : index + 1}
                </div>
                <span
                  className={`hidden text-sm font-medium sm:block ${
                    isActive ? 'text-foreground' : isCompleted ? 'text-primary' : 'text-muted-foreground'
                  }`}
                >
                  {t(`steps.${step.label}`)}
                </span>
              </div>
              {index < steps.length - 1 && (
                <div
                  className={`mx-3 h-px flex-1 ${
                    index < currentStep ? 'bg-primary' : 'bg-muted'
                  }`}
                />
              )}
            </div>
          );
        })}
      </div>

      {/* Step Content */}
      <div className="relative min-h-[400px]">
        <div
          className="transition-all duration-300 ease-in-out"
          style={{
            opacity: isProcessing ? 0.6 : 1,
            pointerEvents: isProcessing ? 'none' : 'auto',
          }}
        >
          {currentStep === 0 && (
            <Step1ChooseTemplate
              selectedTemplate={template}
              onSelect={setTemplate}
              onNext={() => setCurrentStep(1)}
              onBack={() => router.push('/wacrm/broadcasts')}
            />
          )}
          {currentStep === 1 && (
            <Step2SelectAudience
              audience={audience}
              onUpdate={setAudience}
              onNext={() => setCurrentStep(2)}
              onBack={() => setCurrentStep(0)}
            />
          )}
          {currentStep === 2 && template && (
            <Step3Personalize
              template={template}
              hasTypedNumbers={hasTypedNumbers}
              variables={variables}
              onUpdate={setVariables}
              headerMediaUrl={headerMediaUrl}
              onHeaderMediaUrlChange={setHeaderMediaUrl}
              onNext={() => setCurrentStep(3)}
              onBack={() => setCurrentStep(1)}
            />
          )}
          {currentStep === 3 && template && (
            <Step4ScheduleSend
              name={name}
              onNameChange={setName}
              template={template}
              audience={audience}
              onSend={handleSend}
              onSaveDraft={handleSaveDraft}
              onBack={() => setCurrentStep(2)}
              isProcessing={isProcessing}
            />
          )}
        </div>
      </div>
    </div>
  );
}
