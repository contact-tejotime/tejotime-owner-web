import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { transaction } from '../../db/pool';
import { mailcrmRouter, requireDevMode } from './mailcrm.routes';
import { hookSettingsView, saveHookSettings } from './pre-send-hook';
import { schedulingStrategy } from './queue/planner';
import { requestGlobalRecalc } from './queue/requests';
import { getSetting, setSetting, SETTING } from './settings.service';
import { auditModeBody, preSendHookBody, queueModeBody, schedulingStrategyBody, testModeBody, timeOffsetBody } from './settings.schemas';
import { handleAuditJob, listIncidents, queueHealth, setQueueMode } from './queue/audit';
import { timeOffsetDays } from './time';
import { appVersion, clearHealthCache } from './health.service';
import { env } from '../../config/env';
import { publicBaseUrl, trackingBase } from './config';

/**
 * Settings that drive sending (Quickly's /api/settings: test-mode, time-offset, scheduling-strategy,
 * pre-send-hook, add-opens) under /admin/mailcrm/settings. The other Settings sections arrive with
 * their phases (docs/mailcrm.md §Phases).
 */

/** Test mode: every send is simulated (recorded, never delivered), with simulated opens, clicks and replies. */
mailcrmRouter.get(
  '/settings/test-mode',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ testMode: (await getSetting<boolean>(SETTING.testMode, false)) === true });
  }),
);

mailcrmRouter.post(
  '/settings/test-mode',
  limiters.mailcrmWrite,
  validate({ body: testModeBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await setSetting(SETTING.testMode, req.body.testMode);
    clearHealthCache();
    res.json({ ok: true, testMode: req.body.testMode });
  }),
);

mailcrmRouter.get(
  '/settings/time-offset',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ timeOffsetDays: await timeOffsetDays() });
  }),
);

/**
 * Moves MailCRM's clock by whole days, so a sequence can be walked through without waiting. It
 * moves real sends too, so only in development mode (Quickly left it open).
 */
mailcrmRouter.post(
  '/settings/time-offset',
  requireDevMode,
  limiters.mailcrmWrite,
  validate({ body: timeOffsetBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await setSetting(SETTING.timeOffsetDays, req.body.timeOffsetDays);
    res.json({ ok: true, timeOffsetDays: req.body.timeOffsetDays });
  }),
);

mailcrmRouter.get(
  '/settings/scheduling-strategy',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ schedulingStrategy: await schedulingStrategy() });
  }),
);

/**
 * `priority` fills campaigns in their priority order (POST /campaigns/reorder); `round_robin`
 * shares the mailboxes' capacity evenly. The queue is rebuilt in the background, as in Quickly;
 * the panel warns first when campaigns already have leads (GET /campaigns/has-leads).
 */
mailcrmRouter.post(
  '/settings/scheduling-strategy',
  limiters.mailcrmWrite,
  validate({ body: schedulingStrategyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await setSetting(SETTING.schedulingStrategy, req.body.schedulingStrategy);
    await requestGlobalRecalc('scheduling_strategy');
    res.json({ ok: true, schedulingStrategy: req.body.schedulingStrategy });
  }),
);

mailcrmRouter.get(
  '/settings/pre-send-hook',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await hookSettingsView());
  }),
);

mailcrmRouter.post(
  '/settings/pre-send-hook',
  limiters.mailcrmWrite,
  validate({ body: preSendHookBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await saveHookSettings(req.body));
  }),
);

/** Development: one open on every sent email (Quickly's add-opens). */
mailcrmRouter.post(
  '/settings/add-opens',
  requireDevMode,
  limiters.mailcrmWrite,
  asyncHandler(async (_req: Request, res: Response) => {
    const out = await transaction(async (db) => {
      const added = await db.query(
        `insert into mailcrm_email_open (email_log_id, ip_address)
         select id, '127.0.0.1' from mailcrm_email_log where message_id <> ''`,
      );
      await db.query(`update mailcrm_email_log set opened = true where message_id <> '' and not opened`);
      return { added: added.rowCount ?? 0, total: added.rowCount ?? 0 };
    });
    res.json(out);
  }),
);

// ---- Queue engine (Quickly's queue audit, docs/mailcrm.md §Queue audit) ----

/** The engine, the audit's state and its latest incidents. */
mailcrmRouter.get(
  '/settings/queue-engine',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ ...(await queueHealth()), incidents: await listIncidents(20) });
  }),
);

mailcrmRouter.put(
  '/settings/queue-engine',
  limiters.mailcrmWrite,
  validate({ body: auditModeBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await setSetting(SETTING.queueAuditMode, req.body.auditMode);
    res.json({ ok: true, auditMode: req.body.auditMode });
  }),
);

/** Run the audit now (what the 12-hourly job does) and return its report. */
mailcrmRouter.post(
  '/settings/queue-engine/audit',
  limiters.mailcrmWrite,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await handleAuditJob());
  }),
);

/** Quickly's POST /api/health/queue-mode: switch between v2 and legacy; v2 clears the latch. */
mailcrmRouter.post(
  '/health/queue-mode',
  limiters.mailcrmWrite,
  validate({ body: queueModeBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const r = await setQueueMode(req.body.mode);
    clearHealthCache();
    res.json({ ok: true, mode: r.mode, legacyAvailable: true });
  }),
);

/**
 * Settings → General → About, and Help → About (Quickly's About card): the version and the mode.
 * Quickly's update check and release notices came from its author's server and are left out.
 */
mailcrmRouter.get('/settings/about', limiters.mailcrmRead, (_req: Request, res: Response) => {
  res.json({ version: appVersion(), mode: env.MAILCRM_MODE });
});

/**
 * The address every tracking link uses (MAILCRM_PUBLIC_BASE_URL, else APP_BASE_URL), for the
 * mailbox form's Tracking line and the n8n node. Quickly's also carried the CNAME target and the
 * tls-ask address for its DNS setup, which the owner removed with the Beacon relay on 2026-12-11.
 */
mailcrmRouter.get('/settings/server-info', limiters.mailcrmRead, (_req: Request, res: Response) => {
  res.json({ version: appVersion(), mode: env.MAILCRM_MODE, baseUrl: publicBaseUrl(), trackingBaseUrl: trackingBase() });
});
