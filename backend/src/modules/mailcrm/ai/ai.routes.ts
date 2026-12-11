import { Request, Response } from 'express';
import { asyncHandler } from '../../../http/async-handler';
import { limiters } from '../../../middleware/rate-limit';
import { validate } from '../../../middleware/validate';
import { clearHealthCache } from '../health.service';
import { mailcrmRouter } from '../mailcrm.routes';
import { aiFeatureView, aiFeatureViews, aiProvidersView, providerModels, saveAiFeature, verifyAiFeature } from './classifier';
import { featureParam, modelsBody, providerParam, saveAiBody, verifyAiBody } from './ai.schemas';

/**
 * Settings → AI (Quickly's /api/settings/ai…). `providers` is registered before `/:featureId`,
 * which would otherwise take it for a feature.
 */

mailcrmRouter.get(
  '/settings/ai',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ features: await aiFeatureViews() });
  }),
);

mailcrmRouter.get(
  '/settings/ai/providers',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ providers: aiProvidersView() });
  }),
);

mailcrmRouter.post(
  '/settings/ai/providers/:provider/models',
  limiters.mailcrmWrite,
  validate({ params: providerParam, body: modelsBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await providerModels(String(req.params.provider), req.body));
  }),
);

mailcrmRouter.get(
  '/settings/ai/:featureId',
  limiters.mailcrmRead,
  validate({ params: featureParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await aiFeatureView(String(req.params.featureId)));
  }),
);

mailcrmRouter.post(
  '/settings/ai/:featureId',
  limiters.mailcrmWrite,
  validate({ params: featureParam, body: saveAiBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await saveAiFeature(String(req.params.featureId), req.body);
    clearHealthCache();
    res.json(out);
  }),
);

/** Sends one short prompt to the provider, so it counts as a probe. */
mailcrmRouter.post(
  '/settings/ai/:featureId/verify',
  limiters.mailcrmProbe,
  validate({ params: featureParam, body: verifyAiBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const out = await verifyAiFeature(String(req.params.featureId), req.body);
    clearHealthCache();
    res.json(out);
  }),
);
