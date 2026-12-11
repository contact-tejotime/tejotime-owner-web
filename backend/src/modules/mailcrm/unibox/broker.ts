import type { Request, Response } from 'express';

/**
 * Live Unibox updates (docs/mailcrm.md §Unibox), Quickly's UniboxEventBroker: the panel holds one
 * Server-Sent Events stream open (GET /unibox/events) and refreshes the list or the open thread when
 * an event names it. In memory, as Quickly's is: this API runs as one process.
 *
 * Events:
 *  - `unibox.thread.updated` {threadId, mailboxId}: a message was added (sync, a send, a reply).
 *  - `unibox.notification` {reason: 'lead_reply', threadId, leadId, leadEmail}: a lead replied.
 *  - `unibox.notification.count` {count}: the unread lead-reply count changed.
 *  - `unibox.sync` {mailboxId, state}: a mailbox sync started or finished.
 */

export interface UniboxEvent {
  type: 'unibox.thread.updated' | 'unibox.notification' | 'unibox.notification.count' | 'unibox.sync';
  [key: string]: unknown;
}

const clients = new Set<Response>();
const HEARTBEAT_MS = 25_000;
let heartbeat: NodeJS.Timeout | null = null;

export function publishUnibox(event: UniboxEvent): void {
  const line = `event: ${event.type}\ndata: ${JSON.stringify({ ...event, timestamp: new Date().toISOString() })}\n\n`;
  for (const res of clients) {
    try {
      res.write(line);
    } catch {
      clients.delete(res);
    }
  }
}

export function uniboxClientCount(): number {
  return clients.size;
}

/** Hold the request open as an event stream until the client goes away. */
export function streamUnibox(req: Request, res: Response): void {
  res.status(200);
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.setHeader('cache-control', 'no-store, no-transform');
  res.setHeader('connection', 'keep-alive');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders?.();
  res.write(`retry: 5000\n\nevent: ready\ndata: {}\n\n`);
  clients.add(res);
  if (!heartbeat) {
    heartbeat = setInterval(() => {
      for (const c of clients) {
        try {
          c.write(': keep-alive\n\n');
        } catch {
          clients.delete(c);
        }
      }
    }, HEARTBEAT_MS);
    heartbeat.unref?.();
  }
  req.on('close', () => {
    clients.delete(res);
    if (!clients.size && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  });
}
