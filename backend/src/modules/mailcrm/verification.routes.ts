import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { validate } from '../../middleware/validate';
import { campaignParam } from './campaigns.schemas';
import { clearHealthCache } from './health.service';
import { mailcrmRouter } from './mailcrm.routes';
import { saveVerification, testCustom, testMailtester, verificationView, verifyCampaignLeads } from './verification';
import { saveVerificationBody, testCustomBody, testMailtesterBody, verifyLeadsQuery } from './verification.schemas';

/** Settings → Email verification, and a campaign's "Verify all" (Quickly's verification routes). */

mailcrmRouter.get(
  '/settings/email-verification',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await verificationView());
  }),
);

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

/** Mailtester: checks one known address (a real request, so a probe). */
mailcrmRouter.post(
  '/settings/email-verification/test',
  limiters.mailcrmProbe,
  validate({ body: testMailtesterBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await testMailtester(req.body.apiKey);
    clearHealthCache();
    res.json(out);
  }),
);

/** The custom API wizard: the unsaved mapping against up to 20 addresses. */
mailcrmRouter.post(
  '/settings/email-verification/test-custom',
  limiters.mailcrmProbe,
  validate({ body: testCustomBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await testCustom(req.body);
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
