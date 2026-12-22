import { ScimDirectory } from './scim-directory';
import type {
  ConnectorPayload,
  ConnectorResult,
} from '../../connectors/connector.interface';
import type { ConnectorRegistry } from '../../connectors/connector.registry';
import type { PrismaService } from '../../database/prisma.service';
import { ZabbixConnectorService } from '../../connectors/implementations/zabbix-connector/zabbix-connector.service';
import { MssqlLoginConnectorService } from '../../connectors/implementations/mssql-login-connector/mssql-login-connector.service';
import { LinuxConnectorService } from '../../connectors/implementations/linux-connector/linux-connector.service';
import { ScimAdapterRegistry } from './scim-adapters';
import { ScimAdminController, type ScimContext } from './scim-access';
import type { AdminRequest } from '../../auth/admin-request';
import { profileFor, granted, type Config } from './scim-profile';
import { discovery, ScimError } from './scim-protocol';

const context = (type: string, config: Config = {}, scope = '') =>
  ({
    target: { name: 'test', id: 'target', type },
    profile: profileFor(type, config, false, scope),
    config,
    scope,
  }) as ScimContext;
function setup(ctx: ScimContext, prototype: object = {}, stub: Config = {}) {
  const execute = jest
    .fn<Promise<ConnectorResult>, [ConnectorPayload]>()
    .mockResolvedValue({ success: true });
  const connector = Object.assign(
    Object.create(prototype) as object,
    { execute },
    stub,
  );
  const registry = new ScimAdapterRegistry(
    { blueprint: () => connector } as unknown as ConnectorRegistry,
    {} as PrismaService,
  );
  return { execute, registry, adapter: registry.bind(ctx) };
}

describe('SCIM connector contracts', () => {
  it('denies unknown, unconfigured and unsafe profiles', () => {
    for (const ctx of [
      context('rest'),
      context('db'),
      context('unknown'),
      context('consultant-plus'),
      context('linux', { provider: 'ssh-sudo-fleet', loginPrefix: 'u_' }),
      context('postgres-role', {
        rolePrefix: 'a_',
        managedRolePrefix: 'a_r_',
        connectionString: 'pg',
      }),
    ]) {
      expect(() => setup(ctx)).toThrow(ScimError);
    }
    expect(profileFor('fake', {}, true).blocked).toBeTruthy();
  });
  it('enforces administrative write access even for reconciliation and rotation', async () => {
    const write = jest.fn().mockRejectedValue(new Error('write denied'));
    const controller = new ScimAdminController(
      {} as PrismaService,
      {
        connectorTypeByTargetSystemId: () => 'linux',
        assertWrite: write,
      } as never,
      {} as never,
    );
    const req = { adminSession: { provider: 'oidc' } } as AdminRequest;
    await expect(controller.update(req, 'id', {})).rejects.toThrow(
      'write denied',
    );
    await expect(controller.rotate(req, 'id')).rejects.toThrow('write denied');
    await expect(
      controller.reconcile(req, 'id', { pending: 'id' }),
    ).rejects.toThrow('write denied');
    expect(write).toHaveBeenCalledTimes(3);
  });
  it('does not advertise inactive or unsupported permissions', () => {
    const p = profileFor(
      'postgres-role',
      {
        rolePrefix: 'user_',
        managedRolePrefix: 'grp_',
        connectionString: 'pg',
      },
      false,
    );
    const ops = granted(
      p,
      ['user.create', 'user.delete', 'user.permissions', 'group.delete'],
      false,
    );
    expect(ops).toEqual(['user.create']);
    expect(
      discovery('ServiceProviderConfig', undefined, 'https://local/', p, ops),
    ).toMatchObject({
      patch: { supported: false },
      changePassword: { supported: false },
    });
  });
  it('uses SQL Login suffix once, and database role names rather than server roles', async () => {
    const ctx = context('mssql-login', {
      loginPrefix: 'u_',
      managedRolePrefix: 'r_',
      connectionString: 'sql',
      defaultDatabase: 'app',
    });
    const { adapter, execute } = setup(
      ctx,
      MssqlLoginConnectorService.prototype,
    );
    await adapter.write({
      op: 'group.members',
      add: true,
      kind: 'Groups',
      row: { _id: 'app:1', name: 'r_a' },
      member: { _id: 'app:2', username: 'u_u_alice' },
      data: {},
    });
    expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({
      operation: 'group.addMember',
      payload: {
        data: { login: 'u_alice', role: 'r_a' },
      },
    });
  });
  it('refuses rotation after a target type change between authorization and description', async () => {
    const prisma = {
      targetSystem: { findUniqueOrThrow: () => ({ type: 'linux' }) },
      $transaction: jest.fn(),
    };
    const controller = new ScimAdminController(
      prisma as never,
      {
        connectorTypeByTargetSystemId: () => 'cmdbuild',
        assertWrite: jest.fn(),
      } as never,
      { baseUrl: () => true, secure: () => true } as never,
    );
    await expect(
      controller.rotate(
        { adminSession: { provider: 'local' } } as AdminRequest,
        'id',
        '',
        { revision: 0, directoryRevision: 0 },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it.each(['remote-agent', 'ssh-sudo'])(
    'does not apply the old SCIM ID to the next %s user with the same UID',
    async (provider) => {
      const ctx = context('linux', { provider, loginPrefix: 'u_' });
      ctx.allowed = ['user.active'];
      const { execute, registry, adapter } = setup(
        ctx,
        LinuxConnectorService.prototype,
        {
          directoryHosts: () => [{}],
          directorySsh: () => ({
            users: [{ _id: '1001', username: 'u_bob', active: true }],
          }),
        },
      );
      if (provider === 'remote-agent')
        execute.mockResolvedValue({
          success: true,
          data: [{ uid: 1001, login: 'u_bob', enabled: true }],
        });
      expect((await adapter.rows('Users')).rows[0]._id).toBe('1001:u_bob');
      const claim = jest.fn();
      const directory = new ScimDirectory(
        {
          scimResource: { findFirst: () => ({ nativeId: '1001:u_alice' }) },
          scimAccess: { updateMany: claim },
        } as never,
        registry,
      );
      await expect(
        directory.patch(ctx, 'Users', 'old', {}, false),
      ).rejects.toMatchObject({ status: 404 });
      expect(claim).not.toHaveBeenCalled();
      expect(
        execute.mock.calls.every(
          ([request]) => request.operation === 'user.search',
        ),
      ).toBe(true);
    },
  );
  it.each(['add', 'remove'])(
    'denies indirect Zabbix status changes on membership %s',
    async (op) => {
      const ctx = context('zabbix');
      ctx.allowed = ['group.members'];
      const { registry, execute } = setup(
        ctx,
        ZabbixConnectorService.prototype,
        {
          directory: (_: unknown, groups: boolean) =>
            groups
              ? [{ usrgrpid: '3', name: 'Suspended', users_status: '1' }]
              : [
                  {
                    userid: '1',
                    username: 'member',
                    usrgrps:
                      op === 'remove'
                        ? [{ usrgrpid: '3', users_status: '1' }]
                        : [],
                  },
                ],
        },
      );
      const claim = jest.fn();
      const directory = new ScimDirectory(
        {
          scimResource: {
            findFirst: jest
              .fn()
              .mockResolvedValueOnce({ nativeId: '3' })
              .mockResolvedValueOnce({ nativeId: '1' }),
          },
          scimAccess: { updateMany: claim },
        } as never,
        registry,
      );
      const body = {
        schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
        Operations: [
          {
            op,
            path: 'members',
            value: [{ value: '00000000-0000-4000-8000-000000000001' }],
          },
        ],
      };
      await expect(
        directory.patch(ctx, 'Groups', 'test', body, false),
      ).rejects.toMatchObject({ status: 403 });
      expect(claim).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it('preserves unrelated Zabbix grants across active changes', async () => {
    const ctx = context('zabbix', {
      enableGroupId: '7',
      disableGroupId: '9',
      roleId: '3',
    });
    const { adapter, execute } = setup(ctx, ZabbixConnectorService.prototype, {
      directory: () => [
        {
          userid: '123',
          username: 'name',
          usrgrps: [
            { usrgrpid: '7', users_status: '0' },
            { usrgrpid: '12', users_status: '0' },
          ],
        },
      ],
    });
    const [row] = (await adapter.rows('Users')).rows;
    expect(row.active).toBe(true);
    await adapter.write({
      op: 'user.active',
      kind: 'Users',
      row,
      data: { active: false },
    });
    expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({
      operation: 'user.update',
      payload: {
        data: {
          usrgrps: [{ usrgrpid: '12' }, { usrgrpid: '9' }],
        },
      },
    });
  });
  it('reads all Passwork pages and dispatches blocking without a password', async () => {
    const { adapter, execute } = setup(context('passwork'));
    const page = Array.from({ length: 501 }, (_, id) => ({
      id,
      username: 'pw' + id,
      isBlocked: false,
      userGroups: [{ id: 'g' }],
    }));
    execute
      .mockResolvedValueOnce({ success: true, data: page.slice(0, 500) })
      .mockResolvedValueOnce({ success: true, data: page.slice(500) })
      .mockResolvedValueOnce({ success: true, data: [] });
    const result = await adapter.rows('Users');
    expect(result.rows).toHaveLength(501);
    expect(result.rows[500].userGroups).toEqual([{ _id: 'g' }]);
    await adapter.write({
      op: 'user.active',
      kind: 'Users',
      row: result.rows[500],
      data: { active: false },
    });
    expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({
      operation: 'user.disable',
      payload: {
        params: { id: '500' },
        data: {},
      },
    });
  });
  it('does not combine divergent fleet snapshots or swallow partial failures', async () => {
    const ctx = context(
      'linux',
      { provider: 'ssh-sudo-fleet', loginPrefix: 'u_' },
      'group',
    );
    const directorySsh = jest
      .fn()
      .mockResolvedValueOnce({ users: [] })
      .mockResolvedValueOnce({
        users: [{ _id: '1', username: 'u_a', active: true }],
      });
    const { adapter, execute } = setup(ctx, LinuxConnectorService.prototype, {
      directoryHosts: () => [{}, {}],
      directorySsh,
    });
    await expect(adapter.rows('Users')).rejects.toThrow(
      'Fleet accounts differ',
    );
    execute
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false });
    await expect(
      adapter.write({
        op: 'user.active',
        kind: 'Users',
        row: { _id: 'u_a', username: 'u_a' },
        data: { active: false },
      }),
    ).rejects.toThrow(ScimError);
  });
  it('blocks overlap before opening a fleet SSH connection', async () => {
    const host = {
      enabled: true,
      targetSystemId: 'target',
      groups: [{ groupId: 'other', group: { enabled: true } }],
    };
    const prisma = {
      linuxServerGroup: { findFirst: () => ({ hosts: [{ host }] }) },
    };
    const linux = new LinuxConnectorService(
      {} as never,
      prisma as never,
      {} as never,
      {} as never,
    );
    await expect(
      linux.directoryHosts(
        { provider: 'ssh-sudo-fleet' },
        'target',
        'scope',
        true,
      ),
    ).rejects.toThrow('overlapping');
  });
  it('maps REST fields and refuses paths outside the configured namespace', async () => {
    const config = {
      baseUrl: 'https://example.org',
      scimProfile: {
        users: {
          resource: '/employees',
          id: 'emp_id',
          name: 'login',
          active: 'enabled',
        },
        operations: ['user.create'],
      },
    };
    const { adapter, execute } = setup(context('rest', config));
    await adapter.write({
      kind: 'Users',
      op: 'user.create',
      data: { username: 'sample', active: false },
    });
    expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({
      payload: {
        method: 'POST',
        path: '/employees',
        data: { login: 'sample', enabled: false },
      },
    });
    for (const page of [
      { total: 503 },
      { next: '/page2' },
      { meta: { total: 503 } },
      { totalResults: 5 },
      { hasMore: true },
    ]) {
      execute.mockResolvedValueOnce({
        success: true,
        data: { data: [], ...page },
      });
      await expect(adapter.rows('Users')).rejects.toMatchObject({
        status: 502,
      });
    }
    execute.mockResolvedValueOnce({
      success: true,
      data: { data: [], meta: { total: 0 } },
    });
    await expect(adapter.rows('Users')).resolves.toEqual({ rows: [] });
    for (const resource of ['//other', '/../users', 'https://other']) {
      config.scimProfile.users.resource = resource;
      expect(() => setup(context('rest', config))).toThrow(ScimError);
    }
  });
});
