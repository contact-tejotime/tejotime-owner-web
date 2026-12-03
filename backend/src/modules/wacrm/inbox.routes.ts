import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { adminId, wacrmRouter } from './wacrm.routes';
import * as inbox from './inbox.service';

/** The inbox, sending and notifications (docs/wacrm.md). Bodies keep the CRM's field names. */

const idParam = z.object({ id: z.string().uuid() });

// ---- conversations ----

wacrmRouter.get(
  '/conversations',
  limiters.wacrmRead,
  validate({ query: z.object({ contactId: z.string().uuid().optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.listConversations(req.query.contactId as string | undefined));
  }),
);

wacrmRouter.post(
  '/conversations',
  limiters.wacrmWrite,
  validate({ body: z.object({ contact_id: z.string().uuid() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.openConversation(req.body.contact_id));
  }),
);

wacrmRouter.get(
  '/conversations/:id',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.getConversation(req.params.id));
  }),
);

wacrmRouter.patch(
  '/conversations/:id',
  limiters.wacrmWrite,
  validate({
    params: idParam,
    body: z
      .object({
        status: z.enum(['open', 'pending', 'closed']).optional(),
        assigned_agent_id: z.string().uuid().nullable().optional(),
      })
      .strict()
      .refine((b) => b.status !== undefined || b.assigned_agent_id !== undefined, 'Nothing to change'),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.updateConversation(req.params.id, req.body, adminId(req)));
  }),
);

wacrmRouter.post(
  '/conversations/:id/read',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.markConversationRead(req.params.id));
  }),
);

wacrmRouter.get(
  '/conversations/:id/messages',
  limiters.wacrmRead,
  validate({ params: idParam, query: z.object({ before: z.string().uuid().optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.listMessages(req.params.id, req.query.before as string | undefined));
  }),
);

wacrmRouter.get(
  '/conversations/:id/reactions',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.listReactions(req.params.id));
  }),
);

// ---- sending ----

const sendParams = z
  .object({
    body: z.array(z.string().max(1024)).max(50).optional(),
    headerText: z.string().max(60).optional(),
    headerMediaUrl: z.string().max(2000).optional(),
    headerMediaId: z.string().max(200).optional(),
    buttonParams: z.record(z.coerce.number().int().min(0).max(9), z.string().max(2000)).optional(),
  })
  .strict();

wacrmRouter.post(
  '/send',
  limiters.wacrmSend,
  validate({
    body: z
      .object({
        conversation_id: z.string().uuid().optional(),
        contact_id: z.string().uuid().optional(),
        message_type: z.enum(['text', 'template', 'interactive', 'image', 'video', 'document', 'audio']),
        content_text: z.string().max(4096).nullable().optional(),
        media_url: z.string().max(2000).nullable().optional(),
        media_type: z.string().max(200).nullable().optional(),
        filename: z.string().max(240).nullable().optional(),
        template_name: z.string().max(512).nullable().optional(),
        template_language: z.string().max(20).nullable().optional(),
        template_params: z.array(z.string().max(1024)).max(50).optional(),
        template_message_params: sendParams.optional(),
        // The CRM's rules for it (lib/wacrm-interactive.ts) run in the service, with its messages.
        interactive_payload: z.unknown().optional(),
        reply_to_message_id: z.string().uuid().nullable().optional(),
      })
      .strict()
      .refine((b) => b.conversation_id || b.contact_id, 'conversation_id or contact_id is required'),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.sendMessage(adminId(req), req.body));
  }),
);

wacrmRouter.post(
  '/react',
  limiters.wacrmSend,
  validate({ body: z.object({ message_id: z.string().uuid(), emoji: z.string().max(16) }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.react(adminId(req), req.body));
  }),
);

// ---- notifications ----

wacrmRouter.get(
  '/notifications',
  limiters.wacrmRead,
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.listNotifications(adminId(req)));
  }),
);

wacrmRouter.post(
  '/notifications/read',
  limiters.wacrmWrite,
  validate({ body: z.object({ ids: z.array(z.string().uuid()).max(500).optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await inbox.markNotificationsRead(adminId(req), req.body.ids));
  }),
);
