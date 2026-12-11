import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { mailcrmRouter } from './mailcrm.routes';
import * as mailboxes from './mailboxes.service';
import * as smtp from './smtp.service';
import { deleteQuery, diagnoseSchema, idParam, pauseSchema, sendTestSchema, updateMailboxSchema } from './mailboxes.schemas';

/**
 * Mailboxes and their Zoho connection (docs/mailcrm.md §Mailboxes): Quickly's /api/inboxes and
 * /api/smtp routers, under /admin/mailcrm. There is no "add mailbox" and no credentials route:
 * every mailbox and its password come from MAILCRM_MAILBOXES.
 */

// ---- Mailboxes ----

mailcrmRouter.get(
  '/mailboxes',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await mailboxes.listMailboxes());
  }),
);

mailcrmRouter.get(
  '/mailboxes/:id',
  limiters.mailcrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await mailboxes.getMailbox(req.params.id));
  }),
);

mailcrmRouter.get(
  '/mailboxes/:id/usage',
  limiters.mailcrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await mailboxes.mailboxUsage(req.params.id));
  }),
);

mailcrmRouter.patch(
  '/mailboxes/:id',
  limiters.mailcrmWrite,
  validate({ params: idParam, body: updateMailboxSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await mailboxes.updateMailbox(req.params.id, req.body));
  }),
);

mailcrmRouter.delete(
  '/mailboxes/:id',
  limiters.mailcrmWrite,
  validate({ params: idParam, query: deleteQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await mailboxes.deleteMailbox(req.params.id, (req.query as { reassign?: boolean }).reassign === true));
  }),
);

mailcrmRouter.post(
  '/mailboxes/:id/pause',
  limiters.mailcrmWrite,
  validate({ params: idParam, body: pauseSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await mailboxes.pauseMailbox(req.params.id, req.body.action));
  }),
);

mailcrmRouter.post(
  '/mailboxes/:id/unpause',
  limiters.mailcrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await mailboxes.unpauseMailbox(req.params.id));
  }),
);

mailcrmRouter.post(
  '/mailboxes/:id/test',
  limiters.mailcrmProbe,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await smtp.testMailbox(req.params.id));
  }),
);

mailcrmRouter.post(
  '/mailboxes/:id/send-test',
  limiters.mailcrmProbe,
  validate({ params: idParam, body: sendTestSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await smtp.sendTestEmail(req.params.id, req.body.toEmail));
  }),
);

// ---- Connection settings (read-only) and Diagnose ----

mailcrmRouter.get(
  '/smtp/accounts',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await smtp.listSmtpAccounts());
  }),
);

mailcrmRouter.get(
  '/smtp/mailboxes/:id',
  limiters.mailcrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await smtp.getSmtpAccount(req.params.id));
  }),
);

mailcrmRouter.post(
  '/smtp/mailboxes/:id/diagnose',
  limiters.mailcrmProbe,
  validate({ params: idParam, body: diagnoseSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await smtp.diagnoseMailbox(req.params.id, req.body?.toEmail));
  }),
);
