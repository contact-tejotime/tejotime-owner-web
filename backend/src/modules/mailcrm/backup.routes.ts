import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { AppError } from '../../domain/errors';
import { logger } from '../../config/logger';
import { adminId, mailcrmRouter } from './mailcrm.routes';
import { refuseApiKeyWith } from './api-keys';
import {
  MAX_BACKUP_BYTES,
  backupConfigDto,
  buildDownload,
  checkRestore,
  deleteCopy,
  executeRestore,
  listCopies,
  openCopy,
  runBackup,
  saveBackupConfig,
  saveBackupEncryption,
  stageBackup,
  stageCopy,
} from './backup';
import {
  backupConfigBody,
  backupCopyParam,
  backupDownloadBody,
  backupEncryptionBody,
  restoreCheckBody,
  restoreExecuteBody,
} from './backup.schemas';

/**
 * Backups (Quickly's Settings → Backup & restore, /api/settings/backup; docs/mailcrm.md §Backups), with
 * no screen since 2026-12-11 (owner). Settings, runs, downloads and copies work with an API key's
 * `backup` scope; the three restore steps, and staging a copy for them, only with the owner's own
 * sign-in.
 */

/**
 * Restoring replaces every MailCRM table, so a key may never do it. The answer said "done from the
 * panel" until the panel lost its restore screen (2026-12-11); it now says who can.
 */
const ownerSignInOnly = refuseApiKeyWith('Only the owner, signed in, can restore a backup; an API key cannot do it');

const attachment = (res: Response, name: string, size: number | null) => {
  res.status(200);
  res.setHeader('content-type', 'application/octet-stream');
  if (size !== null) res.setHeader('content-length', String(size));
  res.setHeader('content-disposition', `attachment; filename="${name}"`);
  res.setHeader('cache-control', 'no-store');
};

mailcrmRouter.get(
  '/settings/backup/config',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await backupConfigDto());
  }),
);

mailcrmRouter.put(
  '/settings/backup/config',
  limiters.mailcrmWrite,
  validate({ body: backupConfigBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await saveBackupConfig(req.body));
  }),
);

mailcrmRouter.put(
  '/settings/backup/encryption',
  limiters.mailcrmWrite,
  validate({ body: backupEncryptionBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await saveBackupEncryption(req.body));
  }),
);

/** "Run backup now": made and sent to the copies and/or the webhook, as the settings say. */
mailcrmRouter.post(
  '/settings/backup/run',
  limiters.mailcrmBackup,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await runBackup('manual'));
  }),
);

/** A backup straight to the browser, encrypted with a one-off password, the saved one, or not at all. */
mailcrmRouter.post(
  '/settings/backup/download',
  limiters.mailcrmBackup,
  validate({ body: backupDownloadBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const file = await buildDownload(req.body);
    attachment(res, file.name, file.size);
    pipeline(createReadStream(file.path), res)
      .catch((err) => {
        logger.warn({ err }, 'MailCRM backup download did not finish');
        res.destroy();
      })
      .finally(() => void file.cleanup());
  }),
);

mailcrmRouter.get(
  '/settings/backup/copies',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await listCopies());
  }),
);

mailcrmRouter.get(
  '/settings/backup/copies/:name',
  limiters.mailcrmBackup,
  validate({ params: backupCopyParam }),
  asyncHandler(async (req: Request, res: Response) => {
    const obj = await openCopy(req.params.name);
    attachment(res, req.params.name, obj.size);
    pipeline(obj.stream, res).catch((err) => {
      logger.warn({ err }, 'MailCRM backup copy download did not finish');
      res.destroy();
    });
  }),
);

mailcrmRouter.delete(
  '/settings/backup/copies/:name',
  limiters.mailcrmWrite,
  validate({ params: backupCopyParam }),
  asyncHandler(async (req: Request, res: Response) => {
    await deleteCopy(req.params.name);
    res.status(204).end();
  }),
);

/** Restore from a stored copy: step 1, as for an upload. */
mailcrmRouter.post(
  '/settings/backup/copies/:name/stage',
  ownerSignInOnly,
  limiters.mailcrmBackup,
  validate({ params: backupCopyParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await stageCopy(adminId(req), req.params.name));
  }),
);

/**
 * Restore step 1: the file is the raw request body (application/octet-stream; the panel's proxy
 * streams it through), written to disk as it arrives. Answers with its summary, which needs no
 * password, and the data MailCRM holds now.
 */
mailcrmRouter.post(
  '/settings/backup/restore/metadata',
  ownerSignInOnly,
  limiters.mailcrmBackup,
  asyncHandler(async (req: Request, res: Response) => {
    if (Number(req.headers['content-length'] ?? 0) > MAX_BACKUP_BYTES) {
      throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'That file is larger than 1 GB');
    }
    res.json(await stageBackup(adminId(req), req));
  }),
);

/** Step 2: the password (when encrypted) and a full read of the file. Answers with the confirmation token. */
mailcrmRouter.post(
  '/settings/backup/restore/preview',
  ownerSignInOnly,
  limiters.mailcrmRestorePreview,
  validate({ body: restoreCheckBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await checkRestore(adminId(req), req.body.uploadToken, req.body.password));
  }),
);

/** Step 3: replaces MailCRM's data. The panel reloads afterwards (Quickly's X-Quickly-Reload). */
mailcrmRouter.post(
  '/settings/backup/restore/execute',
  ownerSignInOnly,
  limiters.mailcrmBackup,
  validate({ body: restoreExecuteBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const result = await executeRestore(adminId(req), req.body.restoreToken);
    res.setHeader('x-mailcrm-reload', '1');
    res.json(result);
  }),
);
