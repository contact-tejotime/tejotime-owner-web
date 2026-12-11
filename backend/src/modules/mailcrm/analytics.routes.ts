import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { mailcrmRouter } from './mailcrm.routes';
import { campaignParam, dailyQuery, leaderboardQuery, sentPageQuery, summaryQuery } from './analytics.schemas';
import { campaignLeaderboard, campaignSent, dailyRows, dailySummary, distinctLeads, stepAnalytics } from './analytics.service';

/** Analytics (Quickly's /api/analytics) and a campaign's step analytics and sent emails. */

const q = (req: Request) => req.query as any;

mailcrmRouter.get(
  '/analytics/daily',
  limiters.mailcrmRead,
  validate({ query: dailyQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await dailyRows(q(req)));
  }),
);

mailcrmRouter.get(
  '/analytics/summary',
  limiters.mailcrmRead,
  validate({ query: summaryQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await dailySummary(q(req)));
  }),
);

mailcrmRouter.get(
  '/analytics/campaigns',
  limiters.mailcrmRead,
  validate({ query: leaderboardQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaignLeaderboard(q(req)));
  }),
);

mailcrmRouter.get(
  '/analytics/leads',
  limiters.mailcrmRead,
  validate({ query: summaryQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await distinctLeads(q(req)));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/analytics/steps',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await stepAnalytics(String(req.params.id)));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/sent/page',
  limiters.mailcrmRead,
  validate({ params: campaignParam, query: sentPageQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    const { page, pageSize, leadEmail, filter } = q(req);
    const r = await campaignSent(String(req.params.id), { page, pageSize, leadEmail, filter });
    res.json({ items: r.items, total: r.total, page, pageSize, hasMore: page * pageSize < r.total });
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/sent',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json((await campaignSent(String(req.params.id))).items);
  }),
);
