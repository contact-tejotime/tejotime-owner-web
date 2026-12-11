import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { validate } from '../../middleware/validate';
import { campaignParam } from './campaigns.schemas';
import { clearHealthCache } from './health.service';
import { mailcrmRouter } from './mailcrm.routes';
import { saveVerification, testVerification, verificationView, verifyCampaignLeads } from './verification';
import { saveVerificationBody, testVerificationBody, verifyLeadsQuery } from './verification.schemas';

/**
 * Settings → Email verification, and a campaign's "Verify all" (Quickly's verification routes). The
 * Mailtester key comes from the backend env (owner, 2026-12-11), so the settings are the on switch
 * and the test. Quickly's custom-API test (`/test-custom`) went with the custom provider.
 */

mailcrmRouter.get(
  '/settings/email-verification',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await verificationView());
  }),
);

/** `{ enabled }`. Switching on runs the connection test first unless the env's key already passed one. */
mailcrmRouter.post(
  '/settings/email-verification',
  limiters.mailcrmWrite,
  validate({ body: saveVerificationBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await saveVerification(req.body);
    clearHealthCache();
    res.json(out);
  }),
);

/** Checks one known address with the env's key (a real request, so a probe). */
mailcrmRouter.post(
  '/settings/email-verification/test',
  limiters.mailcrmProbe,
  validate({ body: testVerificationBody }),
  asyncHandler(async (_req: Request, res: Response) => {
    const out = await testVerification();
    clearHealthCache();
    res.json(out);
  }),
);

/** `?reverify=true` re-checks leads that already have a result. */
mailcrmRouter.post(
  '/campaigns/:id/leads/verify',
  limiters.mailcrmWrite,
  validate({ params: campaignParam, query: verifyLeadsQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await verifyCampaignLeads(String(req.params.id), (req.query as unknown as { reverify: boolean }).reverify));
  }),
);
