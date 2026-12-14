import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { AppError } from '../../domain/errors';
import { mailcrmRouter } from './mailcrm.routes';
import * as batches from './batches.service';
import * as campaigns from './campaigns.service';
import * as steps from './steps.service';
import * as leads from './campaign-leads.service';
import * as personalized from './personalized';
import * as preview from './preview.service';
import { CSV_TOO_LARGE, CsvImportError, IMPORT_MAX_BYTES, checkCsvHeader } from './csv';
import { rawBody } from './raw-body';
import { campaignVerificationRunning } from './verification';
import {
  batchParam,
  batchTimeSchema,
  campaignParam,
  createCampaignSchema,
  createStepSchema,
  createVariantSchema,
  customEmailParam,
  customEmailSchema,
  listCampaignsQuery,
  optionsQuery,
  previewSchema,
  reorderSchema,
  sendTestSchema,
  stepParam,
  updateCampaignSchema,
  updateStepSchema,
  updateVariantSchema,
  useFallbackSchema,
  variantParam,
} from './campaigns.schemas';
import {
  addLeadsBody,
  addLeadsQuery,
  filtersQuery,
  importJobParam,
  importQuery,
  leadParam,
  pageQuery,
  patchEnrollmentSchema,
  selectionSchema,
} from './campaign-leads.schemas';

/**
 * Campaigns, their steps and variants, and the leads in each (docs/mailcrm.md §Campaigns):
 * Quickly's /api/campaigns router under /admin/mailcrm. Static paths come before `/:id`.
 */

const q = (req: Request) => req.query as any;

// ---- Campaign list and CRUD ----

mailcrmRouter.get(
  '/campaigns',
  limiters.mailcrmRead,
  validate({ query: listCampaignsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.listCampaigns(q(req)));
  }),
);

mailcrmRouter.get(
  '/campaigns/options',
  limiters.mailcrmRead,
  validate({ query: optionsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.campaignOptions(q(req).search, q(req).limit));
  }),
);

mailcrmRouter.get(
  '/campaigns/has-leads',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await campaigns.hasLeads());
  }),
);

mailcrmRouter.post(
  '/campaigns',
  limiters.mailcrmWrite,
  validate({ body: createCampaignSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await campaigns.createCampaign(req.body));
  }),
);

mailcrmRouter.post(
  '/campaigns/reorder',
  limiters.mailcrmWrite,
  validate({ body: reorderSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.reorderCampaigns(req.body.campaignIds));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.getCampaign(req.params.id));
  }),
);

mailcrmRouter.patch(
  '/campaigns/:id',
  limiters.mailcrmWrite,
  validate({ params: campaignParam, body: updateCampaignSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.updateCampaign(req.params.id, req.body));
  }),
);

mailcrmRouter.delete(
  '/campaigns/:id',
  limiters.mailcrmWrite,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.deleteCampaign(req.params.id));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/duplicate',
  limiters.mailcrmWrite,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await campaigns.duplicateCampaign(req.params.id));
  }),
);

// ---- Steps and variants ----

mailcrmRouter.get(
  '/campaigns/:id/steps',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await steps.listSteps(req.params.id));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/steps',
  limiters.mailcrmWrite,
  validate({ params: campaignParam, body: createStepSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await steps.createStep(req.params.id, req.body));
  }),
);

mailcrmRouter.patch(
  '/campaigns/:id/steps/:stepId',
  limiters.mailcrmWrite,
  validate({ params: stepParam, body: updateStepSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await steps.updateStep(req.params.id, req.params.stepId, req.body));
  }),
);

mailcrmRouter.delete(
  '/campaigns/:id/steps/:stepId',
  limiters.mailcrmWrite,
  validate({ params: stepParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await steps.deleteStep(req.params.id, req.params.stepId));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/steps/:stepId/use-fallback',
  limiters.mailcrmWrite,
  validate({ params: stepParam, body: useFallbackSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await personalized.useFallbackForRemaining(req.params.id, req.params.stepId));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/steps/:stepId/variants',
  limiters.mailcrmRead,
  validate({ params: stepParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await steps.listVariants(req.params.id, req.params.stepId));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/steps/:stepId/variants',
  limiters.mailcrmWrite,
  validate({ params: stepParam, body: createVariantSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await steps.createVariant(req.params.id, req.params.stepId, req.body));
  }),
);

mailcrmRouter.patch(
  '/campaigns/:id/steps/:stepId/variants/:variantId',
  limiters.mailcrmWrite,
  validate({ params: variantParam, body: updateVariantSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await steps.updateVariant(req.params.id, req.params.stepId, req.params.variantId, req.body));
  }),
);

mailcrmRouter.delete(
  '/campaigns/:id/steps/:stepId/variants/:variantId',
  limiters.mailcrmWrite,
  validate({ params: variantParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await steps.deleteVariant(req.params.id, req.params.stepId, req.params.variantId));
  }),
);

// ---- Personalized copy, preview and test send ----

mailcrmRouter.post(
  '/campaigns/:id/reconcile-personalized',
  limiters.mailcrmWrite,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await personalized.reconcileCampaign(req.params.id));
  }),
);

mailcrmRouter.patch(
  '/campaigns/:id/leads/:leadId/custom-email/:stepId',
  limiters.mailcrmWrite,
  validate({ params: customEmailParam, body: customEmailSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await personalized.writeCustomEmail(req.params.id, req.params.leadId, req.params.stepId, req.body));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/preview',
  limiters.mailcrmRead,
  validate({ params: campaignParam, body: previewSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await preview.previewEmail(req.params.id, req.body));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/send-test',
  limiters.mailcrmSend,
  validate({ params: campaignParam, body: sendTestSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await preview.sendTestEmail(req.params.id, req.body));
  }),
);

// ---- Leads in a campaign ----

mailcrmRouter.get(
  '/campaigns/:id/leads',
  limiters.mailcrmRead,
  validate({ params: campaignParam, query: filtersQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.listCampaignLeads(req.params.id, q(req)));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/leads/page',
  limiters.mailcrmRead,
  validate({ params: campaignParam, query: pageQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.campaignLeadPage(req.params.id, q(req)));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/leads/counts',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.filterCounts(req.params.id));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/leads/verification-status',
  limiters.mailcrmPoll,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    const [summary, running] = await Promise.all([leads.verificationSummary(req.params.id), campaignVerificationRunning(req.params.id)]);
    res.json({ ...summary, running });
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/leads/export',
  limiters.mailcrmRead,
  validate({ params: campaignParam, query: filtersQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    await leads.exportCampaignLeads(req.params.id, q(req), res);
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/leads',
  limiters.mailcrmWrite,
  validate({ params: campaignParam, query: addLeadsQuery, body: addLeadsBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.addLeads(req.params.id, req.body, q(req)));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/leads/bulk-remove',
  limiters.mailcrmWrite,
  validate({ params: campaignParam, body: selectionSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.bulkRemove(req.params.id, req.body));
  }),
);

/**
 * The CSV is the raw request body (Content-Type text/csv), not multipart: the panel's proxy streams
 * it through as it is. 25 MB, Quickly's limit.
 */
const csvBody = rawBody(IMPORT_MAX_BYTES, CSV_TOO_LARGE);

const csvErrors = (err: unknown): never => {
  if (err instanceof CsvImportError) throw new AppError(400, 'VALIDATION_ERROR', err.message);
  throw err;
};

mailcrmRouter.post(
  '/campaigns/:id/leads/import',
  limiters.mailcrmUpload,
  validate({ params: campaignParam, query: importQuery }),
  csvBody,
  asyncHandler(async (req: Request, res: Response) => {
    const buf = leads.assertCsvSize(req.body);
    const { skipDuplicates, verifyEmails, confirmOnly } = q(req);
    try {
      if (confirmOnly) {
        res.json(await leads.previewCsvImport(buf));
        return;
      }
      const r = await leads.processCsvImport(req.params.id, buf, { skipDuplicates, verifyEmails });
      res.json({
        ok: true,
        added: r.added,
        alreadyEnrolled: r.alreadyEnrolled,
        duplicateLeads: r.duplicateLeads,
        duplicatesInBatch: r.duplicatesInBatch,
        errors: r.errors,
        totalRows: r.totalRows,
        verificationQueued: r.verificationQueued,
        queuedForScheduling: r.queuedForScheduling,
      });
    } catch (err) {
      csvErrors(err);
    }
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/leads/import/async',
  limiters.mailcrmUpload,
  validate({ params: campaignParam, query: importQuery }),
  csvBody,
  asyncHandler(async (req: Request, res: Response) => {
    const buf = leads.assertCsvSize(req.body);
    const { skipDuplicates, verifyEmails, filename } = q(req);
    try {
      await checkCsvHeader(buf);
    } catch (err) {
      csvErrors(err);
    }
    res.status(202).json(await leads.startAsyncImport(req.params.id, filename ?? '', buf, { skipDuplicates, verifyEmails }));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/leads/import/:jobId',
  limiters.mailcrmPoll,
  validate({ params: importJobParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.importStatus(req.params.id, req.params.jobId));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/leads/detect-providers',
  limiters.mailcrmWrite,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.detectCampaignProviders(req.params.id));
  }),
);

mailcrmRouter.patch(
  '/campaigns/:id/leads/:leadId',
  limiters.mailcrmWrite,
  validate({ params: leadParam, body: patchEnrollmentSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.patchEnrollment(req.params.id, req.params.leadId, req.body));
  }),
);

mailcrmRouter.delete(
  '/campaigns/:id/leads/:leadId',
  limiters.mailcrmWrite,
  validate({ params: leadParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.removeLead(req.params.id, req.params.leadId));
  }),
);

// ---- Batches (0060, owner 2026-12-14; docs/mailcrm.md §5A.7) ----

mailcrmRouter.get(
  '/campaigns/:id/batches',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await batches.listBatches(req.params.id));
  }),
);

mailcrmRouter.patch(
  '/campaigns/:id/batches/:batchId',
  limiters.mailcrmWrite,
  validate({ params: batchParam, body: batchTimeSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await batches.editBatchTime(req.params.id, req.params.batchId, req.body));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/batches/:batchId/send',
  limiters.mailcrmWrite,
  validate({ params: batchParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await batches.sendBatchNow(req.params.id, req.params.batchId));
  }),
);
