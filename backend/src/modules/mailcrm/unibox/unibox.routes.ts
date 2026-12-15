import { Request, Response } from 'express';
import { asyncHandler } from '../../../http/async-handler';
import { validate } from '../../../middleware/validate';
import { limiters } from '../../../middleware/rate-limit';
import { Errors } from '../../../domain/errors';
import { one } from '../../../db/pool';
import { mailcrmRouter } from '../mailcrm.routes';
import { setSetting, SETTING } from '../settings.service';
import { streamUnibox } from './broker';
import { unreadLeadThreads } from './inbound';
import { kickSyncAll, syncAll, syncMailbox, uniboxSettings, uniboxSyncStatus } from './sync';
import { getThread, listConversations, markThreadRead, sendFromUnibox, setNeedsReply } from './unibox.service';
import { listQuery, loadMoreBody, needsReplyBody, sendBody, statusQuery, syncBody, threadParam, uniboxSettingsBody } from './unibox.schemas';

/** The Unibox (Quickly's /api/unibox) under /admin/mailcrm/unibox. */

const q = (req: Request) => req.query as any;

mailcrmRouter.get(
  '/unibox',
  limiters.mailcrmPoll,
  validate({ query: listQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await listConversations(q(req)));
  }),
);

mailcrmRouter.get(
  '/unibox/status',
  limiters.mailcrmPoll,
  validate({ query: statusQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await uniboxSyncStatus(q(req).mailboxId));
  }),
);

/** Threads with an unread lead reply (the sidebar badge). */
mailcrmRouter.get(
  '/unibox/notifications',
  limiters.mailcrmPoll,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ count: await unreadLeadThreads() });
  }),
);

/** Live updates as Server-Sent Events, held open until the panel goes away. */
mailcrmRouter.get('/unibox/events', limiters.mailcrmRead, (req: Request, res: Response) => {
  streamUnibox(req, res);
});

mailcrmRouter.get(
  '/unibox/threads/:id',
  limiters.mailcrmRead,
  validate({ params: threadParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await getThread(String(req.params.id)));
  }),
);

mailcrmRouter.post(
  '/unibox/threads/:id/mark-read',
  limiters.mailcrmWrite,
  validate({ params: threadParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await markThreadRead(String(req.params.id)));
  }),
);

/** "No reply needed" ({ needsReply: false }) and its Undo ({ needsReply: true }); lead threads only (0063). */
mailcrmRouter.post(
  '/unibox/threads/:id/needs-reply',
  limiters.mailcrmWrite,
  validate({ params: threadParam, body: needsReplyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await setNeedsReply(String(req.params.id), req.body.needsReply));
  }),
);

/** "Sync now": one mailbox, or every mailbox. Runs in the background; watch /unibox/status. */
mailcrmRouter.post(
  '/unibox/sync',
  limiters.mailcrmWrite,
  validate({ body: syncBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const mailboxId: string | null | undefined = req.body.mailboxId;
    if (mailboxId) {
      const m = await one('select id from mailcrm_mailbox where id = $1', [mailboxId]);
      if (!m) throw Errors.notFound('Mailbox not found');
      void syncMailbox(mailboxId, { reason: 'manual' });
      res.status(202).json({ ok: true, queued: 1, mailboxIds: [mailboxId] });
      return;
    }
    const status = await uniboxSyncStatus();
    const started = kickSyncAll('manual');
    res.status(202).json({ ok: true, queued: started ? status.mailboxes.length : 0, mailboxIds: status.mailboxes.map((m) => m.mailboxId) });
  }),
);

/** "Show older": the days before the oldest synced message. */
mailcrmRouter.post(
  '/unibox/load-more',
  limiters.mailcrmWrite,
  validate({ body: loadMoreBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const { mailboxId, windowDays } = req.body as { mailboxId?: string | null; windowDays: number };
    if (mailboxId) {
      const m = await one('select id from mailcrm_mailbox where id = $1', [mailboxId]);
      if (!m) throw Errors.notFound('Mailbox not found');
      void syncMailbox(mailboxId, { reason: 'backfill', backfillDays: windowDays });
      res.status(202).json({ ok: true, queued: 1, mailboxIds: [mailboxId], windowDays });
      return;
    }
    const status = await uniboxSyncStatus();
    void syncAll({ reason: 'backfill', backfillDays: windowDays });
    res.status(202).json({ ok: true, queued: status.mailboxes.length, mailboxIds: status.mailboxes.map((m) => m.mailboxId), windowDays });
  }),
);

mailcrmRouter.post(
  '/unibox/send',
  limiters.mailcrmWrite,
  validate({ body: sendBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await sendFromUnibox(req.body));
  }),
);

// ---- Settings → Unibox (Quickly's gmail-sync settings, for IMAP: the polling interval) ----

mailcrmRouter.get(
  '/settings/unibox',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await uniboxSettings());
  }),
);

mailcrmRouter.put(
  '/settings/unibox',
  limiters.mailcrmWrite,
  validate({ body: uniboxSettingsBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await setSetting(SETTING.unibox, { syncIntervalMinutes: req.body.syncIntervalMinutes });
    res.json({ ok: true, ...(await uniboxSettings()) });
  }),
);
