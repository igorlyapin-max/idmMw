import type { Prisma, TargetSystem } from '@prisma/client';
import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  Injectable,
  Logger,
  Param,
  Patch,
  Post,
  Req,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { AdminRbacService } from '../../admin/admin-rbac.service';
import type { AdminRequest } from '../../auth/admin-request';
import { PrismaService } from '../../database/prisma.service';
import { JsonHelper } from '../../database/json.helper';
import { safeEqualFixedLength } from '../../security/constant-time';
import { isIpAllowed } from '../../security/ip-utils';
import { ScimError } from './scim-protocol';

import { granted, operations, profileFor, type Config } from './scim-profile';

const scopeKey = (targetSystemId: string, scope: string) => ({
  targetSystemId_scope: { targetSystemId, scope },
});
const versions = z
  .object({
    revision: z.number().int().nonnegative(),
    directoryRevision: z.number().int().nonnegative(),
  })
  .strict();
const settings = z
  .object({
    ...versions.shape,
    enabled: z.boolean(),
    readOnly: z.boolean(),
    allowed: z.array(z.enum(operations)).max(operations.length).default([]),
  })
  .strict();
const login = (id: string) => 'scim_' + id;
// Only server-generated 256-bit keys are accepted, never human passwords.
const digest = (key: string) => createHash('sha256').update(key).digest('hex');

// Serialize the short local mutation with a rebind. Never hold the lock during network I/O.
export async function lockDirectory(
  tx: Prisma.TransactionClient,
  target: TargetSystem,
) {
  const { id, type, directoryRevision, updatedAt } = target;
  const result = await tx.targetSystem.updateMany({
    where: { id, type, directoryRevision, updatedAt },
    data: { updatedAt },
  });
  return result.count === 1;
}

const uidLinks = (target: TargetSystem) => ({
  targetSystemId: target.id,
  directoryRevision: target.directoryRevision,
  kind: 'Users',
  NOT: { nativeId: { contains: ':' } },
});
async function requiresUidReview(
  prisma: PrismaService,
  target: TargetSystem,
  scope: string,
) {
  return (
    target.type === 'linux' &&
    !scope &&
    !!(await prisma.scimResource.findFirst({
      where: uidLinks(target),
      select: { id: true },
    }))
  );
}
const uidReview = (target: TargetSystem) =>
  'linux:uid-review:' + target.directoryRevision;

@Injectable()
export class ScimAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly json: JsonHelper,
  ) {}

  baseUrl(id: string) {
    const value = this.config.get<string>('SCIM_PUBLIC_ORIGIN');
    if (
      !value ||
      !URL.canParse(value) ||
      !this.config.get<boolean>('ADMIN_AUTH_ENABLED')
    )
      return null;
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      url.username ||
      url.password
    )
      return null;
    return url.origin + '/scim/v2/' + id + '/';
  }

  secure(req: Request) {
    const proxies =
      this.config.get<string>('SCIM_TRUSTED_PROXY_CIDRS')?.split(',') ?? [];
    return (
      req.secure ||
      (req.headers['x-forwarded-proto'] === 'https' &&
        isIpAllowed(req.socket.remoteAddress, proxies))
    );
  }

  describe(target: { type: string; config: unknown }, scope: string) {
    const config = this.json.fromJson<Config>(target.config) ?? {};
    const profile = profileFor(
      target.type,
      config,
      this.config.get('NODE_ENV') === 'production',
      scope,
    );
    return { config, profile };
  }

  async authenticate(id: string, req: Request, eventId: string) {
    const [targetSystemId, scope = '', ...extra] = id.split('~');
    const baseUrl = this.baseUrl(id);
    if (
      !baseUrl ||
      extra.length ||
      !z.uuid().safeParse(targetSystemId).success ||
      (id.includes('~') && !z.uuid().safeParse(scope).success)
    )
      throw new ScimError(404, 'SCIM not available');
    if (!this.secure(req)) throw new ScimError(403, 'HTTPS required');
    const basic = /^Basic ([A-Za-z0-9+/]{1,256}={0,2})$/i.exec(
      req.headers.authorization ?? '',
    );
    const credentials =
      basic && Buffer.from(basic[1], 'base64').toString('utf8');
    const prefix = login(id) + ':';
    if (!credentials?.startsWith(prefix))
      throw new ScimError(401, 'Invalid credentials');
    const entry = await this.prisma.scimAccess.findUnique({
      where: scopeKey(targetSystemId, scope),
      include: { targetSystem: true },
    });
    const keyHash = digest(credentials.slice(prefix.length));
    if (
      !entry?.enabled ||
      !entry.targetSystem.enabled ||
      !entry.keyHash ||
      !safeEqualFixedLength(keyHash, entry.keyHash, 'scim-access')
    ) {
      throw new ScimError(401, 'Invalid credentials');
    }
    const { config, profile } = this.describe(entry.targetSystem, scope);
    if (profile.blocked || profile.fleet !== !!scope)
      throw new ScimError(403, 'Directory not available');
    if (await requiresUidReview(this.prisma, entry.targetSystem, scope))
      throw new ScimError(
        409,
        'Review previous Linux UID bindings before provisioning',
      );
    const group = scope
      ? await this.prisma.linuxServerGroup.findFirst({
          where: { id: scope, targetSystemId, enabled: true },
          select: { code: true },
        })
      : null;
    if (scope && !group) throw new ScimError(403, 'Server group unavailable');
    const allowed = granted(
      profile,
      z.array(z.string()).parse(JSON.parse(entry.allowed)),
      entry.readOnly,
    );
    return {
      eventId,
      scope,
      operation: '',
      confirming: false,
      config,
      profile,
      allowed,
      revision: entry.revision,
      leaseId: '',
      target: entry.targetSystem,
      baseUrl,
      readOnly: !allowed.length,
      keyHash,
    };
  }

  // Serialize read-modify-write operations across replicas of this target only.
  async write<T>(ctx: ScimContext, run: () => Promise<T>) {
    if (ctx.readOnly) throw new ScimError(403, 'Read-only directory');
    const leaseId = randomUUID();
    const targetSystemId = ctx.target.id;
    const acquired = await this.prisma.scimAccess.updateMany({
      where: {
        targetSystemId,
        scope: ctx.scope,
        revision: ctx.revision,
        enabled: true,
        readOnly: false,
        keyHash: ctx.keyHash,
        targetSystem: {
          enabled: true,
          directoryRevision: ctx.target.directoryRevision,
          updatedAt: ctx.target.updatedAt,
        },
        OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
      },
      data: { leaseId, leaseUntil: new Date(Date.now() + 300000) },
    });
    if (!acquired.count)
      throw new ScimError(
        503,
        'Directory busy or changed; retry after reconciliation',
      );
    ctx.leaseId = leaseId;
    try {
      const result = await run();
      await this.prisma.scimAccess.updateMany({
        where: {
          targetSystemId,
          scope: ctx.scope,
          leaseId,
          pending: { startsWith: ctx.eventId + ':' },
        },
        data: { pending: null },
      });
      return result;
    } finally {
      await this.prisma.scimAccess.updateMany({
        where: { targetSystemId, scope: ctx.scope, leaseId },
        data: { leaseId: null, leaseUntil: null },
      });
    }
  }
}

export type ScimContext = Awaited<
  ReturnType<ScimAccessService['authenticate']>
>;

@Controller('admin/target-systems/:id/scim')
export class ScimAdminController {
  private readonly logger = new Logger(ScimAdminController.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly rbac: AdminRbacService,
    private readonly access: ScimAccessService,
  ) {}

  private async authorize(req: AdminRequest, id: string, write: boolean) {
    if (
      !req.adminSession ||
      (write && req.adminSession.provider === 'disabled')
    )
      throw new ForbiddenException();
    const type = await this.rbac.connectorTypeByTargetSystemId(id);
    if (write) await this.rbac.assertWrite(req.adminSession, type);
    else await this.rbac.assertRead(req.adminSession, type);
    return type;
  }

  private conflict(id: string): never {
    this.logger.warn({ event: 'scim.config.conflict', targetSystemId: id });
    throw new ConflictException('Directory changed; reload SCIM settings');
  }

  private async describe(id: string, scope: string, type: string) {
    const target = await this.prisma.targetSystem.findUniqueOrThrow({
      where: { id },
    });
    if (target.type !== type) this.conflict(id);
    const { profile } = this.access.describe(target, scope);
    const scopes = profile.fleet
      ? await this.prisma.linuxServerGroup.findMany({
          where: { targetSystemId: id },
          select: { id: true, code: true, enabled: true },
          orderBy: { code: 'asc' },
        })
      : [];
    if (scope && !scopes.some((g) => g.id === scope))
      throw new BadRequestException('Unknown Server Group');
    return { profile, scopes, target };
  }

  @Get()
  async get(
    @Req() req: AdminRequest,
    @Param('id') id: string,
    @Query('scope') scope = '',
  ) {
    const type = await this.authorize(req, id, false);
    const { profile, scopes, target } = await this.describe(id, scope, type);
    const row = await this.prisma.scimAccess.findUnique({
      where: scopeKey(id, scope),
    });
    const key = scope ? id + '~' + scope : id;
    const allowed = granted(
      profile,
      z.array(z.string()).parse(JSON.parse(row?.allowed ?? '[]')),
      row?.readOnly ?? true,
    );
    return {
      baseUrl: this.access.baseUrl(key),
      username: login(key),
      revision: row?.revision ?? 0,
      directoryRevision: target.directoryRevision,
      enabled: row?.enabled ?? false,
      readOnly: !allowed.length,
      hasKey: Boolean(row?.keyHash),
      writable: profile.capabilities.some((o) => o.available),
      capabilities: profile.capabilities,
      allowed,
      blocked: profile.blocked,
      groups: profile.groups,
      scope,
      scopes,
      fleet: profile.fleet,
      pending:
        row?.pending ??
        (row && (await requiresUidReview(this.prisma, target, scope))
          ? uidReview(target)
          : null),
    };
  }

  @Patch()
  async update(
    @Req() req: AdminRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Query('scope') scope = '',
  ) {
    const type = await this.authorize(req, id, true);
    const { profile, target, scopes } = await this.describe(id, scope, type);
    const parsed = settings.safeParse(body);
    if (!parsed.success) throw new BadRequestException('Invalid SCIM settings');
    const { enabled, readOnly, allowed } = parsed.data;
    if (
      enabled &&
      (!this.access.baseUrl(id) ||
        profile.blocked ||
        (scope && !scopes.some((s) => s.id === scope && s.enabled)))
    )
      throw new BadRequestException(profile.blocked || 'SCIM unavailable');
    if (
      !readOnly &&
      (!allowed.length ||
        granted(profile, allowed, false).length !== allowed.length)
    )
      throw new BadRequestException('Choose supported operations');
    if (parsed.data.directoryRevision !== target.directoryRevision)
      this.conflict(id);
    const saved = await this.prisma.scimAccess.updateMany({
      where: {
        targetSystemId: id,
        scope,
        revision: parsed.data.revision,
        targetSystem: {
          type,
          directoryRevision: target.directoryRevision,
          updatedAt: target.updatedAt,
        },
        ...(enabled ? { keyHash: { not: null } } : {}),
      },
      data: {
        enabled,
        readOnly,
        allowed: JSON.stringify(readOnly ? [] : allowed),
        revision: { increment: 1 },
      },
    });
    if (!saved.count) this.conflict(id);
    this.logger.log({
      event: 'scim.settings',
      targetSystemId: id,
      scope,
      enabled,
      readOnly,
      allowed,
    });
    return this.get(req, id, scope);
  }

  @Post('reconcile')
  @HttpCode(200)
  async reconcile(
    @Req() req: AdminRequest,
    @Param('id') id: string,
    @Body() body: unknown,
    @Query('scope') scope = '',
  ) {
    const type = await this.authorize(req, id, true);
    const { target } = await this.describe(id, scope, type);
    const input = z
      .object({ pending: z.string().min(1) })
      .strict()
      .safeParse(body);
    if (!input.success) throw new BadRequestException();
    const uidMigration =
      target.type === 'linux' &&
      !scope &&
      input.data.pending === uidReview(target);
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockDirectory(tx, target))) this.conflict(id);
      const result = await tx.scimAccess.updateMany({
        where: {
          targetSystemId: id,
          scope,
          pending: uidMigration ? null : input.data.pending,
          OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
        },
        data: { pending: null, revision: { increment: 1 } },
      });
      if (!result.count) this.conflict(id);
      if (uidMigration) {
        const removed = await tx.scimResource.deleteMany({
          where: uidLinks(target),
        });
        if (!removed.count) this.conflict(id);
      }
    });
    this.logger.log({
      event: 'scim.reconciled',
      targetSystemId: id,
      scope,
      pending: input.data.pending,
    });
    return this.get(req, id, scope);
  }

  @Post('rotate')
  @Header('Cache-Control', 'no-store')
  @HttpCode(200)
  async rotate(
    @Req() req: AdminRequest,
    @Param('id') id: string,
    @Query('scope') scope = '',
    @Body() body?: unknown,
  ) {
    const type = await this.authorize(req, id, true);
    if (!this.access.baseUrl(id))
      throw new BadRequestException('Configure SCIM_PUBLIC_ORIGIN first');
    if (!this.access.secure(req))
      throw new ForbiddenException('HTTPS required for SCIM credentials');
    const { profile, target, scopes } = await this.describe(id, scope, type);
    const input = versions.safeParse(body);
    if (!input.success)
      throw new BadRequestException('SCIM revisions required');
    if (input.data.directoryRevision !== target.directoryRevision)
      this.conflict(id);
    if (scope && !scopes.some((g) => g.id === scope && g.enabled))
      throw new BadRequestException('Disabled Server Group');
    if (profile.blocked) throw new BadRequestException(profile.blocked);
    const password = randomBytes(32).toString('base64url');
    const keyHash = digest(password);
    const { revision } = input.data;
    await this.prisma.$transaction(async (tx) => {
      if (!(await lockDirectory(tx, target))) this.conflict(id);
      if (
        scope &&
        !(await tx.linuxServerGroup.count({
          where: { id: scope, targetSystemId: id, enabled: true },
        }))
      )
        this.conflict(id);
      const saved = await tx.scimAccess.updateMany({
        where: { targetSystemId: id, scope, revision },
        data: { keyHash, revision: { increment: 1 } },
      });
      if (saved.count) return;
      if (
        revision !== 0 ||
        (await tx.scimAccess.count({ where: { targetSystemId: id, scope } }))
      )
        this.conflict(id);
      await tx.scimAccess.create({
        data: { targetSystemId: id, scope, keyHash, revision: 1 },
      });
    });
    this.logger.log({ event: 'scim.credentials.rotated', targetSystemId: id });
    return {
      password,
      revision: revision + 1,
      directoryRevision: target.directoryRevision,
    };
  }
}
