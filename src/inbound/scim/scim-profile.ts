import { consultantDirectoryError } from '../../connectors/implementations/consultant-plus-connector/consultant-plus-directory';
import { z } from 'zod';

export type Config = Record<string, unknown>;
export const operations = [
  'user.create',
  'user.update',
  'user.active',
  'user.disable',
  'user.enable',
  'user.resetPassword',
  'user.password',
  'user.delete',
  'group.create',
  'group.update',
  'group.members',
  'group.delete',
  'user.permissions',
  'user.replace',
  'group.replace',
] as const;
export type Op = (typeof operations)[number];
export const consultantSchema =
  'urn:idmmw:params:scim:schemas:extension:consultant-plus:2.0:User';
export const databaseSchema =
  'urn:idmmw:params:scim:schemas:extension:database:2.0:User';

const column = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/)
  .refine((x) => !['constructor', 'prototype'].includes(x));
const source = z
  .object({
    resource: z.string(),
    id: column,
    name: column,
    active: column.optional(),
    description: column.optional(),
    email: column.optional(),
    groups: column.optional(),
  })
  .strict()
  .refine((s) => {
    const keys = Object.values(s).slice(1);
    return new Set(keys).size === keys.length;
  });
const mapping = z
  .object({
    users: source,
    groups: source.optional(),
    members: z
      .object({ resource: z.string(), user: column, group: column })
      .strict()
      .optional(),
    operations: z.array(z.enum(operations)).default([]),
  })
  .strict();
export type Mapping = z.infer<typeof mapping>;
export function parseMapping(type: string, config: Config) {
  const r = mapping.safeParse(config.scimProfile);
  if (!r.success || !r.data.users.active) return;
  const { users, groups, members } = r.data;
  const valid =
    type === 'rest'
      ? /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/
      : /^[a-zA-Z][a-zA-Z0-9_]*$/;
  if ([users, groups, members].some((s) => s && !valid.test(s.resource)))
    return;
  if (members && (!groups || members.user === members.group)) return;
  if (groups && !members && !users.groups) return;
  if (users.groups && (!groups || members)) return;
  const paths = [users.resource, groups?.resource, members?.resource].filter(
    Boolean,
  );
  if (new Set(paths).size !== paths.length) return;
  return r.data;
}
const prefix = (value: unknown) =>
  typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(value)
    ? value
    : '';
export function profileFor(
  type: string,
  c: Config,
  production: boolean,
  scope = '',
) {
  const supported = new Set<Op>();
  const reasons: Partial<Record<Op, string>> = {};
  const attrs: string[] = [];
  let blocked = '',
    groups = false,
    requirePassword = false,
    inactiveCreate = true;
  let userPrefix = '',
    groupPrefix = '';
  const consultant = type === 'consultant-plus';
  const exposesActive = !consultant;
  const fleet = type === 'linux' && c.provider === 'ssh-sudo-fleet';
  const add = (...ops: Op[]) => ops.forEach((o) => supported.add(o));
  const conditional = (op: Op, ok: boolean, reason: string) => {
    if (ok) add(op);
    else reasons[op] = reason;
  };
  const physical = () =>
    conditional(
      'user.delete',
      c.physicalDeleteEnabled === true,
      'Requires physicalDeleteEnabled',
    );
  const mapped = parseMapping(type, c);
  switch (type) {
    case 'cmdbuild':
    case 'fake':
    case 'passwork':
    case 'zabbix': {
      if (type === 'fake' && production)
        blocked = 'Fake is disabled in production';
      groups = true;
      add('user.update', 'group.create', 'group.update', 'group.members');
      if (type !== 'cmdbuild') add('user.delete', 'group.delete');
      if (type !== 'passwork' && type !== 'fake') add('user.password');
      if (type !== 'zabbix') attrs.push('email');
      if (type !== 'passwork') attrs.push('description');
      if (type === 'cmdbuild' || type === 'fake' || type === 'passwork')
        attrs.push('username');
      if (type === 'fake') add('user.replace', 'group.replace');
      if (type === 'zabbix') {
        const lifecycle =
          [c.enableGroupId, c.disableGroupId].every(
            (id) => typeof id === 'string' && /^\d+$/.test(id),
          ) && c.enableGroupId !== c.disableGroupId;
        requirePassword = true;
        conditional(
          'user.active',
          lifecycle,
          'Set different enableGroupId and disableGroupId',
        );
        conditional(
          'user.create',
          lifecycle && typeof c.roleId === 'string' && /^\d+$/.test(c.roleId),
          'Requires roleId and lifecycle groups',
        );
      } else {
        add('user.create', 'user.active');
        inactiveCreate = type !== 'passwork';
      }
      break;
    }
    case 'postgres-role':
    case 'mssql-login': {
      const pg = type === 'postgres-role';
      userPrefix = prefix(pg ? c.rolePrefix : c.loginPrefix);
      groupPrefix = prefix(c.managedRolePrefix);
      if (!userPrefix || !c.connectionString || (!pg && !c.defaultDatabase))
        blocked = 'Configure a connection, login namespace and database';
      const a = userPrefix.toLowerCase(),
        b = groupPrefix.toLowerCase();
      if (!b || a.startsWith(b) || b.startsWith(a)) {
        if (!pg)
          blocked = 'Requires separate loginPrefix and managedRolePrefix';
        for (const op of operations)
          reasons[op] =
            'Requires separate login and managedRolePrefix namespaces';
        if (b) blocked = 'Overlapping role prefixes';
        break;
      }
      groups = true;
      requirePassword = true;
      add(
        'user.create',
        'user.active',
        'user.password',
        'group.create',
        'group.members',
      );
      physical();
      conditional(
        'group.delete',
        c.physicalRoleDeleteEnabled === true,
        'Requires physicalRoleDeleteEnabled',
      );
      conditional(
        'user.permissions',
        c.permissionPolicyMode === 'idm-full-control' ||
          (c.permissionPolicyMode === 'managed-allowlist' &&
            Array.isArray(c.allowedPermissions) &&
            c.allowedPermissions.length > 0),
        'Requires permissionPolicyMode and permitted scopes',
      );
      break;
    }
    case 'linux':
      userPrefix = prefix(c.loginPrefix);
      if (
        !userPrefix ||
        !['ssh-sudo', 'ssh-sudo-fleet', 'remote-agent'].includes(
          String(c.provider),
        )
      )
        blocked = 'Requires Linux provider and loginPrefix';
      if (fleet && !scope) blocked = 'Select a Server Group';
      requirePassword = true;
      inactiveCreate = false;
      add('user.create', 'user.active', 'user.password');
      physical();
      if (!fleet && c.provider === 'ssh-sudo' && prefix(c.managedGroupPrefix)) {
        groups = true;
        groupPrefix = prefix(c.managedGroupPrefix);
        add('group.members');
      }
      break;
    case 'rest':
    case 'db':
      if (
        !mapped ||
        (type === 'rest' ? !c.baseUrl : !c.client || !c.connection)
      ) {
        blocked = 'Configure a server-side scimProfile';
        break;
      }
      groups = !!mapped.groups;
      if (mapped.users.email) attrs.push('email');
      if (mapped.users.description) attrs.push('description');
      for (const o of mapped.operations) {
        if (o === 'user.update' && !attrs.length) continue;
        if (o === 'group.members' && !mapped.members) continue;
        if (o.startsWith('group.') && !groups) continue;
        if (
          ![
            'user.replace',
            'group.replace',
            'user.password',
            'user.permissions',
            'user.resetPassword',
            'user.disable',
            'user.enable',
          ].includes(o)
        )
          add(o);
      }
      break;
    case 'consultant-plus':
      blocked = consultantDirectoryError(c);
      attrs.push('email', 'description');
      for (const [op, key] of [
        ['user.create', 'userCreatePath'],
        ['user.update', 'userUpdatePath'],
        ['user.resetPassword', 'userChangePasswordPath'],
      ] as const) {
        conditional(
          op,
          typeof c[key] === 'string' && !!c[key].trim(),
          'Requires ' + key,
        );
      }
      conditional(
        'user.delete',
        c.scimDeleteEnabled === true &&
          typeof c.userDeletePath === 'string' &&
          !!c.userDeletePath.trim(),
        'Requires userDeletePath and scimDeleteEnabled',
      );
      reasons['user.disable'] = 'Block status cannot be verified';
      reasons['user.enable'] = 'No confirmed unlock operation';
      break;
    default:
      blocked = 'No directory profile';
  }
  if (blocked) supported.clear();
  const capabilities = operations
    .filter((o) =>
      consultant
        ? [
            'user.create',
            'user.update',
            'user.disable',
            'user.enable',
            'user.delete',
            'user.resetPassword',
          ].includes(o)
        : !['user.disable', 'user.enable', 'user.resetPassword'].includes(o),
    )
    .map((operation) => ({
      operation,
      available: supported.has(operation),
      status: supported.has(operation)
        ? operation === 'user.permissions' || operation === 'user.resetPassword'
          ? 'extension'
          : 'supported'
        : reasons[operation] || blocked
          ? 'conditional'
          : 'unsupported',
      reason:
        blocked ||
        reasons[operation] ||
        (supported.has(operation) ? '' : 'Not supported by this directory'),
    }));
  return {
    blocked,
    groups,
    attrs,
    capabilities,
    exposesActive,
    requiresEmail: consultant,
    splitActive: consultant,
    requirePassword,
    inactiveCreate,
    userPrefix,
    groupPrefix,
    fleet,
    mapped,
  };
}
export type Profile = ReturnType<typeof profileFor>;
export function granted(
  profile: Profile,
  allowed: string[],
  readOnly: boolean,
) {
  return profile.capabilities
    .filter((x) => !readOnly && x.available && allowed.includes(x.operation))
    .map((x) => x.operation);
}
