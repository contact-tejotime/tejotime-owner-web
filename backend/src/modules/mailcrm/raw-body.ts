import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { AppError, Errors } from '../../domain/errors';

/**
 * The request body as raw bytes, whatever its content type, up to `limit`. The body parser's own
 * errors are not AppErrors, so the app's error handler would answer a body over the limit with a
 * 500; here it is a 413 with `tooLarge` as the message, and a body that could not be read is a 400.
 */
export function rawBody(limit: number | string, tooLarge: string): RequestHandler {
  const parse = express.raw({ type: () => true, limit });
  return (req: Request, res: Response, next: NextFunction) => {
    parse(req, res, (err?: unknown) => {
      if (!err) return next();
      const e = err as { type?: unknown; status?: unknown };
      if (e.type === 'entity.too.large') return next(new AppError(413, 'PAYLOAD_TOO_LARGE', tooLarge));
      if (typeof e.status === 'number' && e.status >= 400 && e.status < 500) return next(Errors.validation('The upload could not be read'));
      next(err);
    });
  };
}
