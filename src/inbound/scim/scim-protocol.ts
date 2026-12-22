import {
  databaseSchema,
  consultantSchema,
  type Op,
  type Profile,
} from './scim-profile';
import { z } from 'zod';

const core = 'urn:ietf:params:scim:schemas:core:2.0:';
const messages = 'urn:ietf:params:scim:api:messages:2.0:';
export const mediaType = 'application/scim+json';
export type Kind = 'Users' | 'Groups';
export const schema = (kind: Kind) => core + kind.slice(0, -1);

export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
    readonly diagnostic?:
      | 'scim.directory.incomplete'
      | 'scim.identity.conflict'
      | 'scim.config.conflict'
      | 'scim.reconciliation.required'
      | 'connector.groupMapping.failed',
  ) {
    super(message);
  }
  body() {
    return {
      schemas: [messages + 'Error'],
      status: String(this.status),
      scimType: this.scimType,
      detail: this.message,
    };
  }
}

export function list(
  Resources: unknown[],
  totalResults = Resources.length,
  startIndex = 1,
) {
  return {
    schemas: [messages + 'ListResponse'],
    totalResults,
    startIndex,
    itemsPerPage: Resources.length,
    Resources,
  };
}

export function discovery(
  path: string,
  id: string | undefined,
  baseUrl: string,
  profile: Profile,
  allowed: Op[],
) {
  const has = (op: Op) => allowed.includes(op);
  const extension = has('user.permissions');
  const reset = has('user.resetPassword');
  const readOnly = !allowed.length;
  if (path === 'ServiceProviderConfig' && !id) {
    return {
      schemas: [core + path],
      patch: {
        supported: allowed.some(
          (o) => !['create', 'delete', 'replace'].includes(o.split('.')[1]),
        ),
      },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 500 },
      changePassword: { supported: has('user.password') },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: 'httpbasic',
          name: 'HTTP Basic',
          description: 'Target-specific credentials over HTTPS',
        },
      ],
    };
  }
  if (path !== 'ResourceTypes' && path !== 'Schemas')
    throw new ScimError(404, 'Unknown endpoint');
  const kinds: Kind[] = profile.groups ? ['Users', 'Groups'] : ['Users'];
  const resources: Record<string, unknown>[] = kinds.map((kind) => {
    const name = kind.slice(0, -1);
    const key = path === 'Schemas' ? schema(kind) : name;
    const resourceType = path === 'Schemas' ? 'Schema' : 'ResourceType';
    const attribute = (
      attr: string,
      type = 'string',
      multiValued = false,
      required = false,
      mutability = 'readWrite',
    ) => ({
      name: attr,
      type,
      multiValued,
      required,
      mutability: readOnly ? 'readOnly' : mutability,
      returned: 'default',
      uniqueness: attr === 'userName' ? 'server' : 'none',
    });
    const mode = (op: Op, create: Op) =>
      has(op) ? 'readWrite' : has(create) ? 'immutable' : 'readOnly';
    const complex = (name: string, mode: string) => ({
      ...attribute(name, 'complex', true, false, mode),
      subAttributes: [attribute('value', 'string', false, false, mode)],
    });
    const edit = mode('user.update', 'user.create');
    const attributes =
      kind === 'Users'
        ? [
            attribute(
              'userName',
              'string',
              false,
              true,
              profile.attrs.includes('username')
                ? edit
                : has('user.create')
                  ? 'immutable'
                  : 'readOnly',
            ),
            ...(profile.exposesActive
              ? [
                  attribute(
                    'active',
                    'boolean',
                    false,
                    false,
                    profile.splitActive
                      ? has('user.enable') || has('user.disable')
                        ? 'readWrite'
                        : 'readOnly'
                      : mode('user.active', 'user.create'),
                  ),
                ]
              : []),
            ...(profile.attrs.includes('description')
              ? [attribute('displayName', 'string', false, false, edit)]
              : []),
            ...(profile.attrs.includes('email')
              ? [
                  {
                    ...complex('emails', edit),
                    required: profile.requiresEmail,
                  },
                ]
              : []),
            ...(has('user.password') ||
            (has('user.create') && profile.requirePassword)
              ? [
                  {
                    ...attribute(
                      'password',
                      'string',
                      false,
                      profile.requirePassword,
                      'writeOnly',
                    ),
                    returned: 'never',
                  },
                ]
              : []),
            ...(profile.groups ? [complex('groups', 'readOnly')] : []),
          ]
        : [
            attribute(
              'displayName',
              'string',
              false,
              true,
              mode('group.update', 'group.create'),
            ),
            complex('members', has('group.members') ? 'readWrite' : 'readOnly'),
          ];
    return {
      schemas: [core + resourceType],
      id: key,
      name,
      meta: { resourceType, location: baseUrl + path + '/' + key },
      ...(path === 'Schemas'
        ? { attributes }
        : {
            endpoint: '/' + kind,
            schema: schema(kind),
            ...((extension || reset) && kind === 'Users'
              ? {
                  schemaExtensions: [
                    {
                      schema: reset ? consultantSchema : databaseSchema,
                      required: false,
                    },
                  ],
                }
              : {}),
          }),
    };
  });
  if (reset && path === 'Schemas')
    resources.push({
      id: consultantSchema,
      schemas: [core + 'Schema'],
      name: 'ConsultantPlusUser',
      attributes: [
        {
          name: 'resetPassword',
          type: 'boolean',
          multiValued: false,
          required: false,
          mutability: 'writeOnly',
          returned: 'never',
        },
      ],
    });
  if (extension && path === 'Schemas')
    resources.push({
      id: databaseSchema,
      schemas: [core + 'Schema'],
      name: 'DatabaseUser',
      attributes: [
        {
          name: 'permissions',
          type: 'complex',
          multiValued: true,
          required: false,
          mutability: 'writeOnly',
          returned: 'never',
          subAttributes: ['action', 'permission', 'scope'].map((name) => ({
            name,
            type: 'string',
            multiValued: false,
            required: true,
            mutability: 'writeOnly',
            returned: 'never',
          })),
        },
      ],
    });
  if (!id) return list(resources);
  const match = resources.find((x) => x.id === id);
  if (!match) throw new ScimError(404, 'Unknown resource');
  return match;
}

export function pageQuery(query: Record<string, unknown>, kind: Kind) {
  const number = (input: unknown, fallback: number) => {
    if (input === undefined) return fallback;
    if (typeof input !== 'string' || !/^\d{1,9}$/.test(input))
      throw new ScimError(400, 'Invalid page', 'invalidValue');
    return Number(input);
  };
  const startIndex = Math.max(1, number(query.startIndex, 1));
  const count = Math.min(500, number(query.count, 100));
  if (query.sortBy !== undefined || query.sortOrder !== undefined)
    throw new ScimError(400, 'Sorting is not supported', 'invalidValue');
  if (query.filter === undefined) return { startIndex, count };
  const match =
    typeof query.filter === 'string' &&
    query.filter.length <= 1024 &&
    /^(\w+)\s+eq\s+("(?:[^"\\]|\\.)*")$/i.exec(query.filter.trim());
  if (
    !match ||
    ![
      'id',
      'externalid',
      kind === 'Users' ? 'username' : 'displayname',
    ].includes(match[1].toLowerCase())
  )
    throw new ScimError(400, 'Unsupported filter', 'invalidFilter');
  try {
    const value = JSON.parse(match[2]) as string;
    return {
      startIndex,
      count,
      filter: { field: match[1].toLowerCase(), value },
    };
  } catch {
    throw new ScimError(400, 'Invalid filter', 'invalidFilter');
  }
}

const text = z.string().trim().min(1).max(256);
const fields = z
  .object({
    userName: text.max(40),
    externalId: text.optional(),
    displayName: text.nullable().optional(),
    active: z.boolean().optional(),
    emails: z
      .array(z.object({ value: text }))
      .max(1)
      .optional(),
    password: z.string().min(1).max(1024).optional(),
    name: z
      .object({
        givenName: text.optional(),
        familyName: text.optional(),
        formatted: text.optional(),
      })
      .optional(),
  })
  .strict();
const change = z
  .object({
    op: z
      .string()
      .toLowerCase()
      .pipe(z.enum(['add', 'remove', 'replace'])),
    path: z.string().optional(),
    value: z.unknown().optional(),
  })
  .strict();
export function changes(body: unknown) {
  const parsed = z
    .object({
      schemas: z.array(z.literal(messages + 'PatchOp')).length(1),
      Operations: z.array(change).min(1).max(50),
    })
    .strict()
    .safeParse(body);
  if (!parsed.success)
    throw new ScimError(400, 'Invalid PatchOp', 'invalidSyntax');
  return parsed.data.Operations;
}

export function userData(body: unknown, create: boolean, defaultActive = true) {
  let input: unknown;
  if (create) {
    const parsed = fields
      .extend({
        schemas: z.array(z.literal(schema('Users'))).length(1),
        id: z.unknown().optional(),
        meta: z.unknown().optional(),
        groups: z.unknown().optional(),
      })
      .safeParse(body);
    if (!parsed.success)
      throw new ScimError(400, 'Invalid User attributes', 'invalidValue');
    input = fields.strip().parse(parsed.data);
  } else {
    const patch: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    const ops = changes(body);
    if (ops.length !== 1)
      throw new ScimError(
        400,
        'Only one atomic change is supported',
        'invalidValue',
      );
    for (const { op, path, value } of ops) {
      if (
        !path &&
        op !== 'remove' &&
        typeof value === 'object' &&
        value &&
        !Array.isArray(value)
      ) {
        Object.assign(patch, value);
      } else if (path && op !== 'remove' && value !== undefined) {
        patch[path] = value;
      } else if (
        op === 'remove' &&
        (path === 'displayName' || path === 'emails')
      ) {
        patch[path] = path === 'emails' ? [] : null;
      } else throw new ScimError(400, 'Unsupported user change', 'invalidPath');
    }
    input = patch;
  }
  const parsed = fields.partial().safeParse(input);
  if (!parsed.success)
    throw new ScimError(400, 'Invalid User attributes', 'invalidValue');
  const { userName, externalId, active, displayName, name, emails, password } =
    parsed.data;
  if (!create && (externalId !== undefined || name !== undefined))
    throw new ScimError(
      400,
      'Use displayName; externalId is immutable',
      'mutability',
    );
  const data: Record<string, unknown> = {};
  if (userName !== undefined) data.username = userName;
  if (active !== undefined || (create && defaultActive))
    data.active = active ?? true;

  if (displayName !== undefined) data.description = displayName;
  else if (name)
    data.description =
      name.formatted ??
      [name.givenName, name.familyName].filter(Boolean).join(' ');
  if (emails) data.email = emails[0]?.value ?? null;
  if (password !== undefined) data.password = password;
  if (!Object.keys(data).length)
    throw new ScimError(400, 'Empty change', 'invalidValue');
  return { data, externalId };
}

// The backend updates one user per PUT. Never split an atomic PATCH into multiple writes.
export function membership(body: unknown) {
  const ops = changes(body);
  const { op, path, value } = ops[0];
  if (ops.length === 1) {
    const remove =
      path && /^members\[value\s+eq\s+"([a-f0-9-]+)"\]$/i.exec(path);
    if (op === 'remove' && remove && value === undefined)
      return { add: false, id: remove[1] };
    if (
      (op === 'add' || op === 'remove') &&
      path?.toLowerCase() === 'members'
    ) {
      const parsed = z
        .array(z.object({ value: z.uuid() }))
        .length(1)
        .safeParse(value);
      if (parsed.success)
        return { add: op === 'add', id: parsed.data[0].value };
    }
  }
  throw new ScimError(
    400,
    'Expected one member addition or removal',
    'invalidPath',
  );
}

export function groupData(body: unknown, create: boolean) {
  const parsed = z
    .object({
      schemas: z.array(z.literal(schema('Groups'))).length(1),
      displayName: text,
      externalId: text.optional(),
      members: z.array(z.never()).max(0).optional(),
    })
    .strict()
    .safeParse(body);
  if (create && parsed.success)
    return {
      data: { name: parsed.data.displayName },
      externalId: parsed.data.externalId,
    };
  if (!create) {
    const ops = changes(body);
    const first = ops[0];
    if (
      ops.length === 1 &&
      first.path === 'displayName' &&
      first.op !== 'remove'
    ) {
      const name = text.safeParse(first.value);
      if (name.success)
        return { data: { name: name.data }, externalId: undefined };
    }
  }
  throw new ScimError(
    400,
    'Invalid group attributes; manage members separately',
    'invalidValue',
  );
}

export function resetPasswordChange(body: unknown) {
  const ops = changes(body);
  const { op, path, value } = ops[0];
  if (path !== consultantSchema + ':resetPassword') return false;
  if (ops.length !== 1 || op !== 'replace' || value !== true)
    throw new ScimError(
      400,
      'Expected one resetPassword=true command',
      'invalidValue',
    );
  return true;
}

export function permissionChange(body: unknown) {
  const ops = changes(body);
  const change = ops[0];
  if (change.path !== databaseSchema + ':permissions') return;
  const parsed = z
    .array(
      z
        .object({
          action: z.enum(['GRANT', 'REVOKE', 'DENY']),
          permission: z.enum([
            'SELECT',
            'INSERT',
            'UPDATE',
            'DELETE',
            'EXECUTE',
            'USAGE',
            'CONNECT',
            'CREATE',
            'REFERENCES',
            'TRUNCATE',
            'TRIGGER',
            'ALTER',
            'CONTROL',
            'VIEW DEFINITION',
          ]),
          scope: z
            .string()
            .regex(
              /^(?:DATABASE|SCHEMA::[A-Za-z_][\w]*|(?:(?:TABLE|OBJECT|FUNCTION|SEQUENCE)::)?[A-Za-z_]\w*\.[A-Za-z_]\w*)$/,
            ),
        })
        .strict(),
    )
    .length(1)
    .safeParse(change.value);
  if (ops.length !== 1 || change.op !== 'add' || !parsed.success)
    throw new ScimError(400, 'Expected one permission action', 'invalidValue');
  return parsed.data[0];
}

export function projection(query: Record<string, unknown>) {
  const { attributes, excludedAttributes } = query;
  const input = attributes ?? excludedAttributes;
  if (input === undefined) return <T extends object>(r: T) => r;
  if (
    typeof input !== 'string' ||
    (attributes !== undefined && excludedAttributes !== undefined) ||
    !/^\w+(?:\.value)?(?:\s*,\s*\w+(?:\.value)?)*$/i.test(input)
  )
    throw new ScimError(400, 'Invalid attribute projection', 'invalidValue');
  const keys = input
    .toLowerCase()
    .split(',')
    .map((k) => k.trim().split('.')[0]);
  return <T extends object>(r: T) =>
    Object.fromEntries(
      Object.entries(r).filter(
        ([key]) =>
          ['id', 'schemas'].includes(key) ||
          keys.includes(key.toLowerCase()) === (attributes !== undefined),
      ),
    );
}
