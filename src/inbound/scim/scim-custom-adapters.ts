import { ScimError } from './scim-protocol';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PrismaService } from '../../database/prisma.service';
import {
  asRows,
  native,
  upstream,
  type DirectoryContext,
  type Adapter,
  type Invoke,
} from './scim-adapter';
import type { Config } from './scim-profile';

export function fakeAdapter(
  ctx: DirectoryContext,
  prisma: PrismaService,
  beforeWrite?: () => Promise<void>,
): Adapter {
  const where = {
    targetSystemId_scope: { targetSystemId: ctx.target.id, scope: ctx.scope },
  };
  const state = async () => {
    const record = await prisma.scimAccess.findUniqueOrThrow({ where });
    return z
      .object({ Users: z.array(native), Groups: z.array(native) })
      .parse(JSON.parse(record.fakeState ?? '{"Users":[],"Groups":[]}'));
  };
  return {
    async rows(kind) {
      return { rows: (await state())[kind] };
    },
    async write({ op, kind, row, data, member, add }) {
      const db = await state();
      const rows = db[kind];
      const item = rows.find((r) => r._id === row?._id);
      if (op.endsWith('.create'))
        rows.push(native.parse({ ...data, _id: randomUUID(), userGroups: [] }));
      else if (!item) throw upstream();
      else if (op.endsWith('.delete')) {
        rows.splice(rows.indexOf(item), 1);
        if (kind === 'Groups')
          for (const u of db.Users)
            u.userGroups = u.userGroups?.filter((g) => g._id !== item._id);
      } else if (op === 'group.members') {
        const u = db.Users.find((u) => u._id === member?._id);
        if (!u) throw upstream();
        u.userGroups = (u.userGroups ?? []).filter((g) => g._id !== item._id);
        if (add) u.userGroups.push({ _id: item._id });
      } else {
        if (op === 'group.replace')
          for (const u of db.Users)
            u.userGroups = u.userGroups?.filter((g) => g._id !== item._id);
        Object.assign(item, data);
      }
      await beforeWrite?.();
      const result = await prisma.scimAccess.updateMany({
        where: { ...where.targetSystemId_scope, leaseId: ctx.leaseId },
        data: { fakeState: JSON.stringify(db) },
      });
      if (!result.count) throw upstream();
    },
  };
}

const records = z.array(z.record(z.string(), z.unknown()));
function array(value: unknown) {
  const parsed = records.safeParse(value);
  if (parsed.success) return parsed.data;
  // A partial collection cannot prove absence after a delete.
  const counts = z
    .object({
      total: z.number().int().nonnegative().optional(),
      totalResults: z.number().int().nonnegative().optional(),
    })
    .strict();
  const envelope = counts
    .extend({
      data: records,
      meta: counts.optional(),
      next: z.null().optional(),
    })
    .safeParse(value);
  if (envelope.success) {
    const { data, meta, total, totalResults } = envelope.data;
    if (
      [total, totalResults, meta?.total, meta?.totalResults].every(
        (n) => n === undefined || n === data.length,
      )
    )
      return data;
  }
  throw new ScimError(
    502,
    'Incomplete directory response',
    undefined,
    'scim.directory.incomplete',
  );
}
export function mappedAdapter(ctx: DirectoryContext, invoke: Invoke): Adapter {
  const map = ctx.profile.mapped!;
  const rest = ctx.target.type === 'rest';
  const load = async (resource: string) =>
    array(
      await invoke(
        'directory.read',
        {},
        {},
        rest
          ? { method: 'GET', path: resource }
          : { table: resource, sqlOperation: 'query' },
      ),
    );
  return {
    async rows(kind) {
      const user = kind === 'Users';
      const fields = user ? map.users : map.groups!;
      const items = await load(fields.resource);
      const links = user && map.members ? await load(map.members.resource) : [];
      return asRows(
        items.map((r) => {
          const _id = r[fields.id];
          if (!user) return { _id, name: r[fields.name] };
          const active = r[fields.active!];
          const groupIds = map.members
            ? links
                .filter((l) => String(l[map.members!.user]) === String(_id))
                .map((l) => l[map.members!.group])
            : fields.groups
              ? z.array(z.unknown()).parse(r[fields.groups])
              : [];
          return {
            _id,
            username: r[fields.name],
            active: active === 1 ? true : active === 0 ? false : active,
            description: fields.description ? r[fields.description] : undefined,
            email: fields.email ? r[fields.email] : undefined,
            userGroups: groupIds.map((id) => ({ _id: id })),
          };
        }),
      );
    },
    async write(change) {
      const { kind, op, row, data, member, add } = change;
      if (op === 'group.members') {
        const { resource, user, group } = map.members!;
        const keys = { [user]: member!._id, [group]: row!._id };
        return invoke(
          op,
          rest || add ? keys : {},
          {},
          rest
            ? { method: add ? 'POST' : 'DELETE', path: resource }
            : {
                table: resource,
                sqlOperation: add ? 'insert' : 'delete',
                where: keys,
              },
        );
      }
      const f = kind === 'Users' ? map.users : map.groups!;
      const body: Config = {};
      for (const [key, value] of Object.entries(data)) {
        const col =
          key === 'name' || key === 'username'
            ? f.name
            : f[key as keyof typeof f];
        if (!col) throw upstream();
        body[col] = value;
      }
      const remove = op.endsWith('.delete');
      if (rest) {
        if (row && !/^[a-zA-Z0-9_-]+$/.test(row._id)) throw upstream();
        return invoke(
          op,
          body,
          {},
          {
            path: f.resource + (row ? '/' + row._id : ''),
            method: remove ? 'DELETE' : row ? 'PATCH' : 'POST',
          },
        );
      }
      return invoke(
        op,
        body,
        {},
        {
          table: f.resource,
          sqlOperation: remove ? 'delete' : row ? 'update' : 'insert',
          where: row ? { [f.id]: row._id } : undefined,
        },
      );
    },
  };
}
