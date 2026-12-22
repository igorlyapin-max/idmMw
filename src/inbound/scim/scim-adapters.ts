import { pureLoginOf } from '../../connectors/implementations/consultant-plus-connector/consultant-plus-directory';
import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { ConnectorRegistry } from '../../connectors/connector.registry';
import {
  CmdbuildConnectorService,
  type CmdbuildConfig,
} from '../../connectors/implementations/cmdbuild-connector/cmdbuild-connector.service';
import { PostgresRoleConnectorService } from '../../connectors/implementations/postgres-role-connector/postgres-role-connector.service';
import { MssqlLoginConnectorService } from '../../connectors/implementations/mssql-login-connector/mssql-login-connector.service';
import {
  ZabbixConnectorService,
  type ZabbixConfig,
} from '../../connectors/implementations/zabbix-connector/zabbix-connector.service';
import { LinuxConnectorService } from '../../connectors/implementations/linux-connector/linux-connector.service';
import { ProvisioningService } from '../../core/provisioning.service';
import { PrismaService } from '../../database/prisma.service';
import type { ScimContext } from './scim-access';
import {
  asRows,
  collection,
  identifier,
  nativeOperation,
  upstream,
  type Adapter,
  type Change,
  type Invoke,
  type Native,
} from './scim-adapter';
import { fakeAdapter, mappedAdapter } from './scim-custom-adapters';
import { ScimError, type Kind } from './scim-protocol';
import type { Config } from './scim-profile';

function params({ row, member }: Change) {
  return {
    id: row?._id,
    roleId: row?._id,
    groupId: row?._id,
    userId: member?._id,
  };
}

@Injectable()
export class ScimAdapterRegistry {
  constructor(
    private readonly registry: ConnectorRegistry,
    private readonly prisma: PrismaService,
  ) {}
  bind(ctx: ScimContext, beforeWrite?: () => Promise<void>): Adapter {
    const { type, name } = ctx.target;
    const connector = this.registry.blueprint(type);
    if (!connector || ctx.profile.blocked)
      throw new ScimError(403, 'Directory unavailable');
    const config = { ...ctx.config, diagnosticTargetSystem: name };
    const invoke: Invoke = async (
      operation,
      data = {},
      params = {},
      extra = {},
    ) => {
      const request = {
        operation,
        targetSystem: name,
        payload: { config, data, params, ...extra },
      };
      if (beforeWrite) {
        if (connector.validateWrite?.(request))
          throw new ScimError(
            400,
            'Invalid managed identity or connector settings',
            'invalidValue',
            'scim.identity.conflict',
          );
        await beforeWrite();
      }
      const result = await ProvisioningService.execute(connector, request);
      if (
        !result.success ||
        (result.data as { success?: boolean } | undefined)?.success === false
      )
        throw upstream();
      return result.data;
    };
    if (connector instanceof CmdbuildConnectorService) {
      return {
        rows: (kind, page) =>
          this.cmdbRows(
            connector,
            config as unknown as CmdbuildConfig,
            kind,
            page,
          ),
        write: async (change) => {
          const { op, data } = change;
          const result = await invoke(
            op === 'user.active' || op === 'user.password'
              ? 'user.update'
              : nativeOperation(change),
            op === 'user.create'
              ? { service: false, language: 'en', ...data }
              : data,
            params(change),
          );
          const response = z
            .object({ success: z.literal(true).optional(), data: z.unknown() })
            .parse(result);
          if (op.endsWith('.create'))
            return z.object({ _id: identifier }).parse(response.data)._id;
        },
      };
    }
    if (
      connector instanceof PostgresRoleConnectorService ||
      connector instanceof MssqlLoginConnectorService
    ) {
      return {
        rows: async (kind) =>
          asRows(
            connector instanceof PostgresRoleConnectorService
              ? await connector.directoryUsers(
                  config as Config,
                  kind === 'Groups',
                )
              : await connector.directory(
                  config as Config,
                  kind === 'Groups',
                  ctx.profile.groupPrefix,
                ),
          ),
        write: (change) => {
          const { op, row, data, member, kind } = change;
          const login = z
            .string()
            .parse(member?.username ?? row?.username ?? data.username ?? '')
            .slice(ctx.profile.userPrefix.length);
          const role = kind === 'Groups' ? (row?.name ?? data.name) : undefined;
          return invoke(
            nativeOperation(change),
            {
              login,
              role,
              enabled: data.active,
              password: data.password,
              permissions: data.permissions,
            },
            {},
            op === 'user.create'
              ? { config: { ...config, defaultLogin: data.active } }
              : {},
          );
        },
      };
    }
    if (connector instanceof LinuxConnectorService)
      return linuxAdapter(ctx, connector, invoke, beforeWrite);
    if (connector instanceof ZabbixConnectorService)
      return zabbixAdapter(
        config as unknown as ZabbixConfig,
        invoke,
        connector,
      );
    if (type === 'consultant-plus') return consultantAdapter(ctx, invoke);
    if (type === 'passwork') return passworkAdapter(invoke);
    if (type === 'fake') return fakeAdapter(ctx, this.prisma, beforeWrite);
    if (type === 'db' || type === 'rest') return mappedAdapter(ctx, invoke);
    throw new ScimError(403, 'Unknown directory');
  }

  private async cmdbRows(
    cmdb: CmdbuildConnectorService,
    config: CmdbuildConfig,
    kind: Kind,
    page?: { startIndex: number; count: number },
  ): Promise<{ rows: Native[]; total?: number }> {
    const rows: Native[] = [];
    const seen = new Set<string>();
    const start = page ? page.startIndex - 1 : 0;
    const limit = page ? Math.max(1, page.count) : 500;
    for (let batch = 0; batch < 200; batch++) {
      const result = collection.parse(
        await cmdb.directoryPage(config, kind, start + rows.length, limit),
      );
      const total = result.meta?.total;
      if (page && total === undefined) return this.cmdbRows(cmdb, config, kind);
      if (
        total !== undefined &&
        result.data.length > Math.max(0, total - start - rows.length)
      )
        throw upstream();
      for (const row of result.data) {
        // A short CMDBuild listing has no userGroups; never report that as zero grants.
        if (kind === 'Users' && (!row.username || !row.userGroups))
          throw upstream();
        if (seen.has(row._id)) throw upstream();
        seen.add(row._id);
        rows.push(row);
      }
      if (
        total === undefined
          ? result.data.length < limit
          : start + rows.length >= total
      ) {
        return { rows, total: page ? total : undefined };
      }
      if (!result.data.length) throw upstream();
      if (page && rows.length >= limit) return { rows, total };
    }
    throw new ScimError(503, 'Directory scan limit reached');
  }
}

function linuxAdapter(
  ctx: ScimContext,
  connector: LinuxConnectorService,
  invoke: Invoke,
  beforeWrite?: () => Promise<void>,
): Adapter {
  const { config, profile } = ctx;
  const hosts = (write: boolean) =>
    connector.directoryHosts(config, ctx.target.id, ctx.scope, write);
  return {
    async rows(kind) {
      if (config.provider === 'remote-agent') {
        const result = await invoke('user.search');
        const items = z
          .array(
            z.object({
              login: z.string(),
              uid: identifier,
              enabled: z.boolean(),
            }),
          )
          .parse(Array.isArray(result) ? result : (result as Config).users);
        return asRows(
          items
            .filter(
              (r) => r.login.startsWith(profile.userPrefix) && r.uid !== '0',
            )
            .map((r) => ({
              _id: r.uid + ':' + r.login,
              username: r.login,
              active: r.enabled,
            })),
        );
      }
      let rows: Native[] | undefined;
      for (const host of await hosts(false)) {
        const snapshot = await connector.directorySsh(
          host,
          profile.userPrefix,
          profile.groupPrefix,
        );
        if (kind === 'Groups') return asRows(snapshot.groups);
        const users = snapshot.users
          .map((r) => ({
            ...r,
            _id: profile.fleet ? r.username : r._id + ':' + r.username,
          }))
          .sort((a, b) => a._id.localeCompare(b._id));
        if (rows && JSON.stringify(rows) !== JSON.stringify(users))
          throw new ScimError(502, 'Fleet accounts differ; reconcile hosts');
        rows = users;
      }
      return asRows(rows);
    },
    async write(change) {
      const { data, row, member, op } = change;
      if (op === 'group.members') {
        await beforeWrite?.();
        return connector.directoryMember(
          config,
          member!.username!,
          row!.name!,
          !!change.add,
        );
      }
      const login = z
        .string()
        .parse(row?.username ?? data.username)
        .slice(profile.userPrefix.length);
      for (const host of await hosts(true))
        await invoke(
          nativeOperation(change),
          { login, password: data.password },
          {},
          { config: host },
        );
    },
  };
}

function zabbixAdapter(
  config: ZabbixConfig & { roleId?: string },
  invoke: Invoke,
  connector: ZabbixConnectorService,
): Adapter {
  const lifecycle = [config.enableGroupId, config.disableGroupId];
  return {
    async rows(kind) {
      const result = await connector.directory(config, kind === 'Groups');
      if (kind === 'Groups')
        return asRows(
          z
            .array(
              z.object({
                usrgrpid: identifier,
                name: z.string(),
                users_status: identifier,
              }),
            )
            .parse(result)
            .map((g) => ({
              _id: g.usrgrpid,
              name: g.name,
              disabledGroup: g.users_status !== '0',
            })),
        );
      const users = z
        .array(
          z.object({
            userid: identifier,
            username: z.string(),
            name: z.string().optional(),
            usrgrps: z.array(
              z.object({ usrgrpid: identifier, users_status: identifier }),
            ),
          }),
        )
        .parse(result);
      return asRows(
        users.map((u) => ({
          _id: u.userid,
          username: u.username,
          description: u.name,
          active: !u.usrgrps.some((g) => g.users_status !== '0'),
          userGroups: u.usrgrps.map((g) => ({ _id: g.usrgrpid })),
        })),
      );
    },
    write(change) {
      const { data, kind, row, op } = change;
      if (kind === 'Groups') {
        return invoke(nativeOperation(change), data, params(change));
      }
      const body: Config = {
        username: data.username,
        name: data.description ?? (data.description === null ? '' : undefined),
        passwd: data.password,
      };
      if (op === 'user.create') body.roleid = config.roleId;
      if (data.active !== undefined) {
        const ids = (row?.userGroups ?? [])
          .map((g) => g._id)
          .filter((id) => !lifecycle.includes(id));
        body.usrgrps = [
          ...ids,
          data.active ? config.enableGroupId : config.disableGroupId,
        ].map((usrgrpid) => ({ usrgrpid }));
      }
      return invoke(
        op === 'user.active' || op === 'user.password' ? 'user.update' : op,
        body,
        params(change),
      );
    },
  };
}

function passworkAdapter(invoke: Invoke): Adapter {
  const items = z.array(z.record(z.string(), z.unknown()));
  const ref = z.union([
    identifier,
    z.object({ id: identifier }).transform((x) => x.id),
  ]);
  return {
    async rows(kind) {
      const rows: Config[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < 200; i++) {
        const result = (await invoke(
          kind === 'Users' ? 'user.search' : 'group.search',
          {},
          { offset: rows.length, limit: 500 },
        )) as Config;
        const page = items.parse(
          Array.isArray(result)
            ? result
            : (result.data ??
                result.items ??
                result.users ??
                result.groups ??
                result.rows),
        );
        for (const r of page) {
          const _id = identifier.parse(r.id);
          if (seen.has(_id)) throw upstream();
          seen.add(_id);
          if (kind === 'Groups') rows.push({ _id, name: r.name });
          else {
            const groups = z
              .array(ref)
              .parse(r.userGroups ?? r.userGroupIds ?? r.groups);
            rows.push({
              _id,
              username: r.username,
              email: r.email,
              active: !z.boolean().parse(r.isBlocked),
              userGroups: groups.map((id) => ({ _id: id })),
            });
          }
        }
        if (!page.length || rows.length === result.total) return asRows(rows);
      }
      throw upstream();
    },
    write(change) {
      const data = { ...change.data };
      delete data.active;
      return invoke(nativeOperation(change), data, params(change));
    },
  };
}

function consultantAdapter(ctx: ScimContext, invoke: Invoke): Adapter {
  return {
    async rows() {
      const result = z
        .object({
          users: z.array(
            z.object({
              managedLogin: identifier,
              email: z.string(),
              fio: z.string(),
            }),
          ),
        })
        .parse(await invoke('sync.full'));
      return asRows(
        result.users.map((u) => ({
          _id: u.managedLogin,
          username: u.managedLogin,
          email: u.email || null,
          description: u.fio || null,
        })),
      );
    },
    async write(change) {
      const { data, row } = change;
      const managedLogin = z.string().parse(row?.username ?? data.username);
      const pureLogin = pureLoginOf(managedLogin, ctx.config);
      if (!pureLogin) throw upstream();
      const values = {
        managedLogin,
        pureLogin,
        username: managedLogin,
        login: managedLogin,
        email: data.email ?? row?.email,
        fio:
          data.description === undefined
            ? (row?.description ?? '')
            : (data.description ?? ''),
      };
      return invoke(nativeOperation(change), values, {
        id: managedLogin,
        userId: managedLogin,
      });
    },
  };
}
