import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { AppError } from '../../domain/errors';
import { mailcrmRouter } from './mailcrm.routes';
import { assertCsvSize } from './campaign-leads.service';
import { CSV_TOO_LARGE, IMPORT_MAX_BYTES } from './csv';
import { rawBody } from './raw-body';
import * as leads from './leads.service';
import {
  bulkDeleteBody,
  bulkRecoverBody,
  bulkStatusBody,
  exportQuery,
  leadIdParam,
  listQuery,
  markRepliedBody,
  pageQuery,
  patchLeadSchema,
  recoverBody,
  recoverImportQuery,
  selectionBody,
} from './leads.schemas';

/**
 * Leads across campaigns (Quickly's /api/leads; docs/mailcrm.md §API). The fixed paths are
 * registered before `/leads/:id`, which only takes a UUID.
 */

const q = (req: Request) => req.query as any;

mailcrmRouter.get(
  '/leads',
  limiters.mailcrmRead,
  validate({ query: listQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.listLeads(q(req)));
  }),
);

mailcrmRouter.get(
  '/leads/page',
  limiters.mailcrmRead,
  validate({ query: pageQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.leadPage(q(req)));
  }),
);

mailcrmRouter.get(
  '/leads/counts',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await leads.leadCounts());
  }),
);

mailcrmRouter.get(
  '/leads/export',
  limiters.mailcrmRead,
  validate({ query: exportQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    await leads.exportLeads(q(req), res);
  }),
);

/** Leads are always added to a campaign (Quickly answers 405 here too). */
mailcrmRouter.post('/leads', limiters.mailcrmWrite, (_req: Request, _res: Response) => {
  throw new AppError(405, 'METHOD_NOT_ALLOWED', 'Creating leads without a campaign is not allowed; use POST /campaigns/{id}/leads');
});

mailcrmRouter.post(
  '/leads/bulk-delete',
  limiters.mailcrmWrite,
  validate({ body: bulkDeleteBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.bulkDelete({ allSelected: false, leadIds: req.body.leadIds, excludedIds: [], filters: {} }));
  }),
);

mailcrmRouter.post(
  '/leads/bulk-delete-selection',
  limiters.mailcrmWrite,
  validate({ body: selectionBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.bulkDelete(req.body));
  }),
);

mailcrmRouter.post(
  '/leads/bulk-status',
  limiters.mailcrmWrite,
  validate({ body: bulkStatusBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const { enrollmentStatus, ...sel } = req.body;
    res.json(await leads.bulkStatus(sel, enrollmentStatus));
  }),
);

mailcrmRouter.post(
  '/leads/bulk-recover',
  limiters.mailcrmWrite,
  validate({ body: bulkRecoverBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.bulkRecover(req.body.items, req.body.verifyEmail));
  }),
);

/** A CSV of `id,email` rows (the export's columns work as is), sent as the request body. */
mailcrmRouter.post(
  '/leads/recover-import',
  limiters.mailcrmUpload,
  validate({ query: recoverImportQuery }),
  rawBody(IMPORT_MAX_BYTES, CSV_TOO_LARGE),
  asyncHandler(async (req: Request, res: Response) => {
    const buf = assertCsvSize(req.body);
    const items = leads.parseRecoveryCsv(buf.toString('utf8'));
    res.json(await leads.bulkRecover(items, q(req).verifyEmails));
  }),
);

mailcrmRouter.post(
  '/leads/mark-replied',
  limiters.mailcrmWrite,
  validate({ body: markRepliedBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.markReplied(req.body.leadId, req.body.campaignId));
  }),
);

mailcrmRouter.get(
  '/leads/:id',
  limiters.mailcrmRead,
  validate({ params: leadIdParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.getLead(String(req.params.id)));
  }),
);

mailcrmRouter.patch(
  '/leads/:id',
  limiters.mailcrmWrite,
  validate({ params: leadIdParam, body: patchLeadSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.patchLead(String(req.params.id), req.body));
  }),
);

mailcrmRouter.delete(
  '/leads/:id',
  limiters.mailcrmWrite,
  validate({ params: leadIdParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.deleteLead(String(req.params.id)));
  }),
);

mailcrmRouter.post(
  '/leads/:id/recover',
  limiters.mailcrmWrite,
  validate({ params: leadIdParam, body: recoverBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.recoverLead(String(req.params.id), req.body.email, req.body.verifyEmail));
  }),
);

mailcrmRouter.get(
  '/leads/:id/history',
  limiters.mailcrmRead,
  validate({ params: leadIdParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.leadHistory(String(req.params.id)));
  }),
);

mailcrmRouter.get(
  '/leads/:id/replies',
  limiters.mailcrmRead,
  validate({ params: leadIdParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await leads.leadReplies(String(req.params.id)));
  }),
);
