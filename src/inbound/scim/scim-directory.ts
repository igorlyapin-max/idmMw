import { pureLoginOf } from '../../connectors/implementations/consultant-plus-connector/consultant-plus-directory';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { lockDirectory, type ScimContext } from './scim-access';
import { ScimAdapterRegistry } from './scim-adapters';
import {
  duplicate,
  missing,
  upstream,
  invalid,
  type Change,
  type Native,
} from './scim-adapter';
import type { Config, Op } from './scim-profile';
import {
  changes,
  groupData,
  type Kind,
  list,
  membership,
  pageQuery,
  permissionChange,
  resetPasswordChange,
  projection,
  schema,
  ScimError,
  userData,
} from './scim-protocol';

const keyKind = (ctx: ScimContext, kind: Kind) =>
  ctx.scope ? ctx.scope + ':' + kind : kind;
const name = (row: Native, kind: Kind) =>
  kind === 'Users' ? row.username : row.name;

function permit(ctx: ScimContext, op: Op) {
  ctx.operation = op;
  if (!ctx.profile.capabilities.some((x) => x.operation === op && x.available))
    throw new ScimError(405, 'Unsupported operation');
  if (!ctx.allowed.includes(op))
    throw new ScimError(403, 'Operation not authorized');
}

function validateName(ctx: ScimContext, kind: Kind, value: unknown) {
  const { profile } = ctx;
  if (
    ctx.target.type === 'consultant-plus' &&
    value !== undefined &&
    (typeof value !== 'string' || !pureLoginOf(value, ctx.config))
  )
    invalid('Use a managedLogin from this directory');
  const prefix = kind === 'Users' ? profile.userPrefix : profile.groupPrefix;
  if (value !== undefined && prefix) {
    if (typeof value !== 'string') invalid();
    const id = value;
    if (
      !id.startsWith(prefix) ||
      id.length <= prefix.length ||
      !/^[A-Za-z_][A-Za-z0-9_@$.-]{0,62}$/.test(id)
    )
      invalid('Use the full managed name, including its prefix');
    if (
      id.slice(prefix.length).trim() !== id.slice(prefix.length) ||
      (id.startsWith('pg_') && ctx.target.type === 'postgres-role')
    )
      invalid('Reserved name');
    if (ctx.target.type === 'linux' && !/^[a-z_][a-z0-9_-]{0,31}$/i.test(id))
      invalid('Invalid Linux login');
  }
}

function validate(ctx: ScimContext, kind: Kind, data: Config, create: boolean) {
  const { profile } = ctx;
  validateName(ctx, kind, kind === 'Users' ? data.username : data.name);
  if (kind === 'Groups') return;
  if (!profile.exposesActive && create && 'active' in data)
    invalid('Account status unavailable');
  if (
    profile.requiresEmail &&
    (create || 'email' in data) &&
    (typeof data.email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(data.email))
  )
    invalid('One email address required');
  if (create && profile.requirePassword && !data.password)
    invalid('Password required on create');
  if (create && !profile.inactiveCreate && data.active === false)
    invalid('Create an active user, then disable separately');
  for (const k of Object.keys(data)) {
    if (k === 'password') {
      if (!create || !profile.requirePassword) permit(ctx, 'user.password');
      if (/[\r\n\0]/.test(String(data.password)))
        invalid('Invalid password format');
    } else if (
      k !== 'active' &&
      !(create && k === 'username') &&
      !profile.attrs.includes(k)
    )
      invalid('Unsupported user attribute: ' + k);
  }
}

function permission(
  ctx: ScimContext,
  entry: NonNullable<ReturnType<typeof permissionChange>>,
) {
  permit(ctx, 'user.permissions');
  const { config } = ctx;
  const pg = ctx.target.type === 'postgres-role';
  if (pg && entry.action === 'DENY') invalid('DENY is not supported');
  if (!entry.scope.includes('::') && entry.scope !== 'DATABASE')
    entry.scope = (pg ? 'TABLE::' : 'OBJECT::') + entry.scope;
  if (
    pg
      ? entry.scope.startsWith('OBJECT::')
      : /^(TABLE|FUNCTION|SEQUENCE)::/.test(entry.scope)
  )
    invalid('Unsupported permission scope');
  if (
    config.permissionPolicyMode !== 'idm-full-control' &&
    (!Array.isArray(config.allowedPermissions) ||
      !(config.allowedPermissions as Config[]).some(
        (x) =>
          x.action === entry.action &&
          x.permission === entry.permission &&
          x.scope === entry.scope,
      ))
  )
    throw new ScimError(403, 'Permission outside policy');
  return { permissions: [entry] };
}

@Injectable()
export class ScimDirectory {
  constructor(
    private readonly prisma: PrismaService,
    private readonly adapters: ScimAdapterRegistry,
  ) {}
  private async rows(
    ctx: ScimContext,
    kind: Kind,
    page?: { startIndex: number; count: number },
  ) {
    const result = await this.adapters.bind(ctx).rows(kind, page);
    for (const row of result.rows) {
      if (
        !name(row, kind) ||
        (kind === 'Users' &&
          ((ctx.profile.exposesActive && typeof row.active !== 'boolean') ||
            (ctx.profile.groups && !row.userGroups)))
      )
        throw upstream();
    }
    return result;
  }

  private async links(
    ctx: ScimContext,
    kind: Kind,
    ids: string[],
    externalId?: string,
  ) {
    const { id: targetSystemId, directoryRevision } = ctx.target;
    const links = new Map<string, { id: string; externalId: string | null }>();
    const unique = [...new Set(ids)];
    // Steady-state reconciliation should not rewrite the mapping table on every GET.
    for (let start = 0; start < unique.length; start += 500) {
      const chunk = unique.slice(start, start + 500);
      const existing = await this.prisma.scimResource.findMany({
        where: {
          targetSystemId,
          directoryRevision,
          kind: keyKind(ctx, kind),
          nativeId: { in: chunk },
        },
      });
      for (const link of existing) links.set(link.nativeId, link);
      const missingIds = chunk.filter(
        (id) => !links.has(id) || externalId !== undefined,
      );
      if (!missingIds.length) continue;
      await this.prisma.$transaction(async (tx) => {
        if (!(await lockDirectory(tx, ctx.target)))
          throw new ScimError(
            409,
            'Directory changed',
            undefined,
            'scim.config.conflict',
          );
        for (const nativeId of missingIds) {
          const key = { targetSystemId, kind: keyKind(ctx, kind), nativeId };
          const link = await tx.scimResource.upsert({
            where: { targetSystemId_kind_nativeId: key, directoryRevision },
            create: { ...key, directoryRevision, externalId },
            update: externalId === undefined ? { nativeId } : { externalId },
          });
          links.set(nativeId, link);
        }
      });
    }
    return links;
  }

  private async resolve(ctx: ScimContext, kind: Kind, id: string) {
    const link = await this.prisma.scimResource.findFirst({
      where: {
        id,
        kind: keyKind(ctx, kind),
        targetSystemId: ctx.target.id,
        directoryRevision: ctx.target.directoryRevision,
      },
    });
    if (!link) throw missing();
    return link;
  }

  private async represent(
    ctx: ScimContext,
    kind: Kind,
    rows: Native[],
    externalId?: string,
  ) {
    const groupMembers = new Map<string, { value: string }[]>();
    const links = await this.links(
      ctx,
      kind,
      rows.map((row) => row._id),
      externalId,
    );
    const groupRefs = await this.links(
      ctx,
      'Groups',
      rows.flatMap((row) => row.userGroups?.map((g) => g._id) ?? []),
    );
    if (kind === 'Groups' && rows.length) {
      for (const row of rows) groupMembers.set(row._id, []);
      const users = await this.rows(ctx, 'Users');
      const relevant = users.rows.filter((user) =>
        user.userGroups?.some((group) => groupMembers.has(group._id)),
      );
      const members = await this.links(
        ctx,
        'Users',
        relevant.map((user) => user._id),
      );
      for (const user of relevant) {
        const groups = user.userGroups?.filter((group) =>
          groupMembers.has(group._id),
        );
        if (!groups?.length) continue;
        const { id } = members.get(user._id)!;
        for (const group of groups)
          groupMembers.get(group._id)?.push({ value: id });
      }
    }
    const resources = [];
    for (const row of rows) {
      const link = links.get(row._id)!;
      const common = {
        schemas: [schema(kind)],
        id: link.id,
        externalId: link.externalId ?? undefined,
        meta: {
          resourceType: kind.slice(0, -1),
          location: ctx.baseUrl + kind + '/' + link.id,
        },
      };
      if (kind === 'Groups') {
        if (!row.name) throw upstream();
        resources.push({
          ...common,
          displayName: row.name,
          members: groupMembers.get(row._id),
        });
      } else {
        if (
          !row.username ||
          (ctx.profile.exposesActive && typeof row.active !== 'boolean') ||
          (ctx.profile.groups && !row.userGroups)
        )
          throw upstream();
        const groups = [];
        for (const group of row.userGroups ?? []) {
          groups.push({ value: groupRefs.get(group._id)!.id });
        }
        resources.push({
          ...common,
          userName: row.username,
          active: ctx.profile.exposesActive ? row.active : undefined,
          displayName: row.description ?? undefined,
          emails: row.email ? [{ value: row.email }] : undefined,
          groups: ctx.profile.groups ? groups : undefined,
        });
      }
    }
    return resources;
  }

  async read(
    ctx: ScimContext,
    kind: Kind,
    id: string | undefined,
    query: Record<string, unknown>,
  ) {
    const project = projection(query);
    if (id) {
      const link = await this.resolve(ctx, kind, id);
      const { rows } = await this.rows(ctx, kind);
      const row = rows.find((item) => item._id === link.nativeId);
      if (!row) throw missing();
      return project((await this.represent(ctx, kind, [row]))[0]);
    }
    const page = pageQuery(query, kind);
    const { startIndex, count, filter } = page;
    const result = await this.rows(ctx, kind, filter ? undefined : page);
    let rows = result.rows;
    if (filter) {
      if (filter.field === 'id' || filter.field === 'externalid') {
        const mapped = await this.prisma.scimResource.findFirst({
          where: {
            targetSystemId: ctx.target.id,
            directoryRevision: ctx.target.directoryRevision,
            kind: keyKind(ctx, kind),
            ...(filter.field === 'id'
              ? { id: filter.value }
              : { externalId: filter.value }),
          },
        });
        rows = rows.filter((row) => row._id === mapped?.nativeId);
      } else {
        rows = rows.filter(
          (row) =>
            (kind === 'Users' ? row.username : row.name)?.toLowerCase() ===
            filter.value.toLowerCase(),
        );
      }
    }
    const offset = result.total === undefined ? startIndex - 1 : 0;
    const resources = await this.represent(
      ctx,
      kind,
      rows.slice(offset, offset + count),
    );
    return list(
      resources.map(project),
      result.total ?? rows.length,
      startIndex,
    );
  }

  private async current(ctx: ScimContext, kind: Kind, id: string) {
    const link = await this.resolve(ctx, kind, id);
    const { rows } = await this.rows(ctx, kind);
    const row = rows.find((r) => r._id === link.nativeId);
    if (!row) throw missing();
    return row;
  }

  // Persist intent before the first external side effect. No secrets or user attributes.
  private async apply(ctx: ScimContext, change: Change) {
    permit(ctx, change.op);
    if (change.row)
      validateName(ctx, change.kind, name(change.row, change.kind));
    if (change.member) validateName(ctx, 'Users', change.member.username);
    if (
      change.op === 'user.password' &&
      ctx.target.type === 'linux' &&
      !change.row?.active
    )
      invalid('Enable the account before changing its password');
    if (
      ctx.target.type === 'zabbix' &&
      change.kind === 'Groups' &&
      change.row &&
      [ctx.config.enableGroupId, ctx.config.disableGroupId].includes(
        change.row._id,
      )
    )
      invalid('Lifecycle groups are reserved');
    if (
      ctx.profile.requiresEmail &&
      ['user.update', 'user.resetPassword'].includes(change.op) &&
      !change.data.email &&
      !change.row?.email
    )
      invalid('Current email required');
    if (
      ctx.target.type === 'zabbix' &&
      change.row?.disabledGroup &&
      (change.op === 'group.members' || change.op === 'group.delete') &&
      !ctx.allowed.includes('user.active')
    ) {
      throw new ScimError(
        403,
        'Disabled group changes require user.active',
        undefined,
        'connector.groupMapping.failed',
      );
    }
    const beforeWrite = async () => {
      if (ctx.confirming) return;
      const claim = await this.prisma.scimAccess.updateMany({
        where: {
          targetSystemId: ctx.target.id,
          scope: ctx.scope,
          leaseId: ctx.leaseId,
          leaseUntil: { gt: new Date() },
          revision: ctx.revision,
          pending: null,
          enabled: true,
          readOnly: false,
          targetSystem: {
            enabled: true,
            directoryRevision: ctx.target.directoryRevision,
            updatedAt: ctx.target.updatedAt,
          },
        },
        data: { pending: ctx.eventId + ':' + change.op },
      });
      if (!claim.count)
        throw new ScimError(
          409,
          'Reconciliation required before another write',
          undefined,
          'scim.reconciliation.required',
        );
      ctx.confirming = true;
    };
    return this.adapters.bind(ctx, beforeWrite).write(change);
  }

  private verify(row: Native | undefined, data: Config): asserts row is Native {
    if (
      !row ||
      Object.entries(data).some(
        ([key, v]) =>
          !['password', 'permissions'].includes(key) &&
          (row[key as keyof Native] ?? null) !== v,
      )
    )
      throw upstream();
  }

  async create(ctx: ScimContext, kind: Kind, body: unknown) {
    const op = kind === 'Users' ? 'user.create' : 'group.create';
    permit(ctx, op);
    const { data, externalId } =
      kind === 'Users'
        ? userData(body, true, ctx.profile.exposesActive)
        : groupData(body, true);
    validate(ctx, kind, data, true);
    if (
      externalId &&
      (await this.prisma.scimResource.findFirst({
        where: {
          targetSystemId: ctx.target.id,
          directoryRevision: ctx.target.directoryRevision,
          kind: keyKind(ctx, kind),
          externalId,
        },
      }))
    )
      throw duplicate();
    const value = String(
      kind === 'Users' ? (data as Config).username : (data as Config).name,
    );
    const matches = (row: Native) =>
      name(row, kind)?.toLowerCase() === value.toLowerCase();
    const before = (await this.rows(ctx, kind)).rows;
    if (before.some(matches)) throw duplicate();
    const created = await this.apply(ctx, { op, kind, data });
    const rows = (await this.rows(ctx, kind)).rows.filter(matches);
    if (
      rows.length !== 1 ||
      before.some((r) => r._id === rows[0]._id) ||
      (typeof created === 'string' &&
        ctx.target.type === 'cmdbuild' &&
        rows[0]._id !== created)
    )
      throw upstream();
    this.verify(rows[0], data);
    return (await this.represent(ctx, kind, rows, externalId))[0];
  }

  async patch(
    ctx: ScimContext,
    kind: Kind,
    id: string,
    body: unknown,
    replace = false,
  ) {
    const row = await this.current(ctx, kind, id);
    let op: Op;
    let data: Config;
    if (replace) {
      op = kind === 'Users' ? 'user.replace' : 'group.replace';
      permit(ctx, op);
      if (kind === 'Users') {
        const input = userData(body, true);
        if (input.externalId !== undefined) invalid('externalId is immutable');
        if (input.data.active !== row.active) permit(ctx, 'user.active');
        data = { email: null, description: null, ...input.data };
        validate(ctx, kind, data, true);
      } else {
        const input = groupData(body, true);
        if (input.externalId !== undefined) invalid('externalId is immutable');
        data = input.data;
        permit(ctx, 'group.members');
      }
    } else if (kind === 'Users') {
      const action = permissionChange(body);
      if (resetPasswordChange(body)) {
        op = 'user.resetPassword';
        permit(ctx, op);
        data = {};
      } else if (action) {
        op = 'user.permissions';
        data = permission(ctx, action);
      } else {
        data = userData(body, false).data;
        validate(ctx, kind, data, false);
        if (Object.keys(data).length > 1)
          invalid('Only one attribute per PATCH');
        op =
          'active' in data
            ? ctx.profile.splitActive
              ? data.active
                ? 'user.enable'
                : 'user.disable'
              : 'user.active'
            : 'password' in data
              ? 'user.password'
              : 'user.update';
      }
    } else if (changes(body)[0].path === 'displayName') {
      op = 'group.update';
      data = groupData(body, false).data;
    } else {
      permit(ctx, 'group.members');
      const change = membership(body);
      const member = await this.current(ctx, 'Users', change.id);
      const present = (r: Native) =>
        r.userGroups!.some((g) => g._id === row._id);
      if (present(member) !== change.add) {
        await this.apply(ctx, {
          op: 'group.members',
          kind,
          row,
          member,
          add: change.add,
          data: {},
        });
        if (present(await this.current(ctx, 'Users', change.id)) !== change.add)
          throw upstream();
      }
      return (await this.represent(ctx, kind, [row]))[0];
    }
    // An unchanged admupd payload can be identical to a password reset request.
    if (
      ctx.target.type === 'consultant-plus' &&
      op === 'user.update' &&
      Object.entries(data).every(
        ([key, value]) => (row[key as keyof Native] ?? null) === value,
      )
    ) {
      permit(ctx, op);
      return (await this.represent(ctx, kind, [row]))[0];
    }
    if (data.username !== undefined || data.name !== undefined) {
      const value = String(data.username ?? data.name).toLowerCase();
      if (
        (await this.rows(ctx, kind)).rows.some(
          (r) => r._id !== row._id && name(r, kind)?.toLowerCase() === value,
        )
      )
        throw duplicate();
    }
    await this.apply(ctx, { op, kind, row, data });
    const updated = await this.current(ctx, kind, id);
    this.verify(
      updated,
      ctx.target.type === 'consultant-plus'
        ? {
            username: row.username,
            email: row.email,
            description: row.description,
            ...data,
          }
        : data,
    );
    return (await this.represent(ctx, kind, [updated]))[0];
  }

  async remove(ctx: ScimContext, kind: Kind, id: string) {
    const op = kind === 'Users' ? 'user.delete' : 'group.delete';
    permit(ctx, op);
    const row = await this.current(ctx, kind, id);
    await this.apply(ctx, { op, kind, row, data: {} });
    if (
      (await this.rows(ctx, kind)).rows.some(
        (r) => r._id === row._id || name(r, kind) === name(row, kind),
      )
    )
      throw upstream();
    await this.prisma.scimResource.deleteMany({
      where: {
        id,
        targetSystemId: ctx.target.id,
        kind: keyKind(ctx, kind),
        directoryRevision: ctx.target.directoryRevision,
      },
    });
    return null;
  }
}
