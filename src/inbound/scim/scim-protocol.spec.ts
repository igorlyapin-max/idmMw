import { profileFor } from './scim-profile';
import type { JsonHelper } from '../../database/json.helper';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { PrismaService } from '../../database/prisma.service';
import { ScimAccessService } from './scim-access';
import {
  discovery,
  membership,
  pageQuery,
  schema,
  ScimError,
  userData,
} from './scim-protocol';

const patch = (...Operations: unknown[]) => ({
  schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
  Operations,
});
const value = '840c1096-4d56-4687-bb22-6ba71b576388';

describe('SCIM profile', () => {
  it('publishes connector-specific capabilities and safe paging defaults', () => {
    expect(
      discovery(
        'ResourceTypes',
        undefined,
        'https://test/',
        profileFor(
          'postgres-role',
          { rolePrefix: 'scim_', connectionString: 'test' },
          false,
        ),
        [],
      ),
    ).toMatchObject({ totalResults: 1 });
    expect(
      discovery(
        'ServiceProviderConfig',
        undefined,
        'https://test/',
        profileFor('cmdbuild', {}, false),
        [],
      ),
    ).toMatchObject({ patch: { supported: false } });
    expect(
      pageQuery(
        { startIndex: '0', count: '800', filter: 'userName EQ "a"' },
        'Users',
      ),
    ).toMatchObject({
      count: 500,
      startIndex: 1,
      filter: { field: 'username', value: 'a' },
    });
    expect(() =>
      pageQuery({ filter: 'userName eq "a" or active eq true' }, 'Users'),
    ).toThrow(ScimError);
  });
  it('maps only supported attributes and ignores read-only groups at create', () => {
    const user = {
      schemas: [schema('Users')],
      userName: 'user',
      name: { givenName: 'First', familyName: 'Last' },
      groups: [{ value }],
    };
    expect(userData(user, true).data).toEqual({
      username: 'user',
      description: 'First Last',
      active: true,
    });
    for (const extra of [
      { config: {} },
      { userGroups: [{ _id: 1 }] },
      { username: 'override' },
      { targetSystem: 'other' },
      { userName: 'a'.repeat(41) },
    ]) {
      expect(() => userData({ ...user, ...extra }, true)).toThrow(ScimError);
    }
  });
  it('validates the entire patch before issuing a change', () => {
    const active = { op: 'Replace', path: 'active', value: false };
    expect(() =>
      userData(patch(active, { op: 'remove', path: 'emails' }), false),
    ).toThrow(ScimError);
    expect(() =>
      userData(
        patch(active, { op: 'replace', path: 'userGroups', value: [] }),
        false,
      ),
    ).toThrow(ScimError);
    expect(() => userData(patch({ ...active, value: 'false' }), false)).toThrow(
      ScimError,
    );
    const add = { op: 'add', path: 'members', value: [{ value }] };
    expect(membership(patch(add))).toEqual({ add: true, id: value });
    expect(() => membership(patch(add, add))).toThrow(ScimError);
    expect(() =>
      membership(patch({ ...add, value: [{ value }, { value }] })),
    ).toThrow(ScimError);
  });
  it('rejects forwarded HTTPS from untrusted peers and invalid public origins', () => {
    const access = (origin: string) =>
      new ScimAccessService(
        {} as PrismaService,
        new ConfigService({
          ADMIN_AUTH_ENABLED: true,
          SCIM_PUBLIC_ORIGIN: origin,
          SCIM_TRUSTED_PROXY_CIDRS: '192.0.2.1/32',
        }),
        {} as JsonHelper,
      );
    const proxy = (remoteAddress: string) =>
      ({
        headers: { 'x-forwarded-proto': 'https' },
        socket: { remoteAddress },
      }) as unknown as Request;
    expect(access('https://example.org').secure(proxy('192.0.2.1'))).toBe(true);
    expect(access('https://example.org').secure(proxy('192.0.2.2'))).toBe(
      false,
    );
    for (const origin of [
      'http://example.org',
      'https://name@example.org',
      'https://example.org/wrong',
    ])
      expect(access(origin).baseUrl(value)).toBeNull();
  });
});
