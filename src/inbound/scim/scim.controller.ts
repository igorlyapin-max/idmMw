import {
  All,
  Controller,
  type INestApplication,
  Logger,
  Param,
  Req,
  Res,
} from '@nestjs/common';
import { json, type Request, type Response, type NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { DiagnosticLoggerService } from '../../diagnostics/diagnostic-logger.service';
import { ScimAccessService, type ScimContext } from './scim-access';
import { ScimDirectory } from './scim-directory';
import { discovery, mediaType, ScimError } from './scim-protocol';

export function configureScimBody(app: INestApplication) {
  const parse = json({ type: [mediaType, 'application/json'], limit: '100kb' });
  // Nest skips its global JSON parser if it finds a named jsonParser in the stack.
  app.use(
    '/scim',
    (req: Request, res: Response, next: NextFunction) => parse(req, res, next),
    (
      error: { status?: number },
      _req: Request,
      res: Response,
      next: NextFunction,
    ) => {
      if (res.headersSent) return next(error);
      const status = error.status === 413 ? 413 : 400;
      res
        .status(status)
        .type(mediaType)
        .json(
          new ScimError(status, 'Invalid SCIM body', 'invalidSyntax').body(),
        );
    },
  );
}

@Controller('scim/v2/:targetId')
export class ScimController {
  private readonly logger = new Logger(ScimController.name);
  constructor(
    private readonly access: ScimAccessService,
    private readonly directory: ScimDirectory,
    private readonly diagnostics: DiagnosticLoggerService,
  ) {}

  @All(['', '*parts'])
  async request(
    @Param('targetId') id: string,
    @Param('parts') parts: string[] | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const started = Date.now();
    const eventId = randomUUID();
    res
      .set('X-Request-Id', eventId)
      .set('Cache-Control', 'no-store')
      .type(mediaType);
    const [path = '', resourceId, ...extra] = parts ?? [];
    const operation = [
      'Users',
      'Groups',
      'ServiceProviderConfig',
      'Schemas',
      'ResourceTypes',
    ].includes(path)
      ? path
      : 'unknown';
    let ctx: ScimContext | undefined;
    try {
      ctx = await this.access.authenticate(id, req, eventId);
      if (extra.length && !(extra.length === 1 && extra[0] === ''))
        throw new ScimError(404, 'Unknown endpoint');
      this.diagnostics.verbose('scim.request', {
        targetSystem: ctx.target.name,
        eventId,
        operation,
        method: req.method,
        requestSummary: {
          filtered: req.query.filter !== undefined,
          hasId: !!resourceId,
        },
      });
      const result = await this.dispatch(
        ctx,
        req,
        path,
        resourceId || undefined,
      );
      if (result === null) {
        res.status(204).end();
        return;
      }
      if (req.method === 'POST' && 'meta' in result) {
        const meta = result.meta as { location: string };
        res.status(201).set('Location', meta.location);
      }
      res.json(result);
    } catch (error) {
      const failure =
        error instanceof ScimError
          ? error
          : new ScimError(
              502,
              'Directory request failed; reconcile before retry',
            );
      const diagnostic =
        failure.diagnostic ??
        (failure.status === 400 ? 'scim.validation.failed' : undefined);
      if (ctx && diagnostic)
        this.diagnostics.basic(diagnostic, {
          eventId,
          targetSystem: ctx.target.name,
          operation: ctx.operation || operation,
          status: failure.status,
        });
      if (ctx?.confirming)
        this.diagnostics.basic('scim.reconciliation.required', {
          eventId,
          targetSystem: ctx.target.name,
          operation: ctx.operation,
          status: failure.status,
        });
      if (failure.status === 401)
        res.set('WWW-Authenticate', 'Basic realm="SCIM", charset="UTF-8"');
      res.status(failure.status).json(failure.body());
    } finally {
      const fields = {
        eventId,
        operation: ctx?.operation || operation,
        scope: ctx?.scope || undefined,
        targetSystem: ctx?.target.name,
        method: req.method,
        durationMs: Date.now() - started,
        status: res.statusCode,
      };
      if (ctx?.confirming && ctx.target.type === 'consultant-plus') {
        this.diagnostics.basic(
          res.statusCode < 300
            ? 'consultant.user.verification'
            : 'consultant.user.verification.failure',
          {
            ...fields,
            mode:
              ctx.operation === 'user.resetPassword'
                ? 'reset-request'
                : 'read-back',
          },
        );
      }
      this.logger.log({ event: 'scim.completed', ...fields });
      this.diagnostics.basic('scim.response', fields);
    }
  }

  private async dispatch(
    ctx: ScimContext,
    req: Request,
    path: string,
    id?: string,
  ) {
    if (path !== 'Users' && path !== 'Groups') {
      if (req.method !== 'GET')
        throw new ScimError(405, 'Method not supported');
      return discovery(path, id, ctx.baseUrl, ctx.profile, ctx.allowed);
    }
    if (!ctx.profile.groups && path === 'Groups')
      throw new ScimError(404, 'Unknown endpoint');
    if (req.method === 'GET')
      return this.directory.read(ctx, path, id, req.query);
    if (req.method === 'DELETE' && id)
      return this.access.write(ctx, () => this.directory.remove(ctx, path, id));
    if (
      req.method === 'POST' ||
      req.method === 'PATCH' ||
      req.method === 'PUT'
    ) {
      if (!req.is([mediaType, 'application/json']))
        throw new ScimError(415, 'Expected SCIM JSON');
      if (req.method === 'POST' && !id)
        return this.access.write(ctx, () =>
          this.directory.create(ctx, path, req.body),
        );
      if ((req.method === 'PATCH' || req.method === 'PUT') && id)
        return this.access.write(ctx, () =>
          this.directory.patch(ctx, path, id, req.body, req.method === 'PUT'),
        );
    }
    throw new ScimError(405, 'Method not supported');
  }
}
