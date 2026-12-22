import * as sql from 'mssql';
import { MssqlLoginConnectorService } from './mssql-login-connector.service';

jest.mock('mssql', () => ({
  ConnectionPool: jest.fn(),
  NVarChar: 'NVarChar',
}));

const query = jest.fn<Promise<unknown>, [string]>();
const input = jest.fn();
const close = jest.fn();
const connect = jest.fn();
const request = jest.fn();
const begin = jest.fn();
const commit = jest.fn();
const rollback = jest.fn();
const transaction = jest.fn();
const mockedPool = sql.ConnectionPool as unknown as jest.Mock;

describe('MssqlLoginConnectorService', () => {
  let service: MssqlLoginConnectorService;

  beforeEach(() => {
    service = new MssqlLoginConnectorService();
    query.mockReset();
    input.mockReset();
    close.mockReset();
    connect.mockReset();
    request.mockReset();
    begin.mockReset().mockResolvedValue(undefined);
    commit.mockReset().mockResolvedValue(undefined);
    rollback.mockReset().mockResolvedValue(undefined);
    transaction.mockReset().mockReturnValue({
      begin,
      commit,
      rollback,
      request: () => ({ query }),
    });
    mockedPool.mockReset();
    query.mockResolvedValue({ recordset: [] });
    input.mockReturnValue({ input, query });
    close.mockResolvedValue(undefined);
    connect.mockImplementation(function connectPool(this: unknown) {
      return Promise.resolve(this);
    });
    request.mockReturnValue({ input, query });
    mockedPool.mockImplementation(() => ({
      connect,
      close,
      request,
      transaction,
    }));
  });

  it('creates login, database user, role memberships, and permissions', async () => {
    const result = await service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          loginPrefix: 'idm_',
          defaultDatabase: 'appdb',
          defaultDatabaseRoles: ['app_reader'],
          defaultPermissions: [
            {
              action: 'GRANT',
              permission: 'SELECT',
              scope: 'SCHEMA::dbo',
            },
          ],
        },
        data: {
          login: 'ivanov',
          password: 'secret-password',
          roles: ['app_writer'],
          permissions: [
            {
              action: 'DENY',
              permission: 'DELETE',
              scope: 'OBJECT::dbo.Customer',
            },
          ],
        },
      },
    });

    expect(result).toEqual({
      success: true,
      data: { login: 'idm_ivanov', database: 'appdb', enabled: true },
    });
    expect(request).not.toHaveBeenCalled();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(begin.mock.invocationCallOrder[0]).toBeLessThan(
      query.mock.invocationCallOrder[0],
    );
    const checks = query.mock.calls[0][0];
    expect(checks).toContain("name = N'app_reader'");
    expect(checks).toContain("name = N'app_writer'");
    expect(checks).toContain("sys.fn_builtin_permissions(N'SCHEMA')");
    expect(checks).toContain("permission_name = N'SELECT'");
    expect(checks).toContain("SCHEMA_ID(N'dbo')");
    expect(checks).toContain("sys.fn_builtin_permissions(N'OBJECT')");
    expect(checks).toContain("permission_name = N'DELETE'");
    expect(checks).toContain("OBJECT_ID(N'dbo.Customer')");
    expect(query).toHaveBeenNthCalledWith(
      2,
      "CREATE LOGIN [idm_ivanov] WITH PASSWORD = N'secret-password', CHECK_POLICY = ON",
    );
    expect(query).toHaveBeenNthCalledWith(
      3,
      'USE [appdb]; CREATE USER [idm_ivanov] FOR LOGIN [idm_ivanov]',
    );
    expect(query).toHaveBeenNthCalledWith(
      4,
      'USE [appdb]; ALTER ROLE [app_reader] ADD MEMBER [idm_ivanov]',
    );
    expect(query).toHaveBeenNthCalledWith(
      5,
      'USE [appdb]; ALTER ROLE [app_writer] ADD MEMBER [idm_ivanov]',
    );
    expect(query).toHaveBeenNthCalledWith(
      6,
      'USE [appdb]; GRANT SELECT ON SCHEMA::[dbo] TO [idm_ivanov]',
    );
    expect(query).toHaveBeenNthCalledWith(
      7,
      'USE [appdb]; DENY DELETE ON OBJECT::[dbo].[Customer] TO [idm_ivanov]',
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.invocationCallOrder[0]).toBeGreaterThan(
      query.mock.invocationCallOrder[6],
    );
    expect(rollback).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalled();
  });

  function create(
    data: Record<string, unknown>,
    config: Record<string, unknown> = {},
  ) {
    return service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;',
          groupMappingEnabled: true,
          ...config,
        },
        data: { login: 'ivanov', password: 'secret-password', ...data },
      },
    });
  }

  const grant = { action: 'GRANT', permission: 'SELECT' };

  it.each([
    { data: { enabled: 'false' } },
    { data: { enabled: null } },
    { data: { roles: 'reader' } },
    { data: { roles: ['reader', 1] } },
    { data: { roles: ['reader', 'invalid role'] } },
    { data: { groups: [{ id: 'missing-name' }] } },
    { data: { groups: ['reader', ' '] } },
    { data: { groups: 'reader' } },
    { data: { permissions: grant } },
    { data: { permissions: [grant, { ...grant, scope: false }] } },
    { data: { permissions: [grant, { ...grant, scope: 'OBJECT::bad' }] } },
    { data: {}, config: { defaultDatabaseRoles: 'reader' } },
    { data: {}, config: { defaultDatabaseRoles: ['reader', ''] } },
    { data: {}, config: { defaultGroups: [{ name: 'bad name' }] } },
    { data: {}, config: { defaultPermissions: [grant, { action: 'BAD' }] } },
  ])('rejects invalid create input before starting SQL: %j', async (item) => {
    const result = await create(item.data, item.config);
    expect(result.success).toBe(false);
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('checks mapped roles before creating a login', async () => {
    query.mockRejectedValueOnce(new Error('Unknown MSSQL role'));
    const result = await create(
      { groups: ['missing'] },
      { defaultGroups: [{ name: 'reader' }] },
    );
    expect(result).toEqual({ success: false, error: 'Unknown MSSQL role' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("N'reader'"));
    expect(query).toHaveBeenCalledWith(expect.stringContaining("N'missing'"));
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('CREATE'));
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([
    'CREATE LOGIN',
    'CREATE USER',
    'ALTER ROLE',
    'GRANT SELECT',
    'ALTER LOGIN',
  ])('rolls back the entire create on %s failure', async (step) => {
    query.mockImplementation((statement: string) => {
      if (statement.includes(step)) throw new Error('DDL failed');
      return Promise.resolve({});
    });
    const result = await create({
      enabled: false,
      roles: ['reader'],
      permissions: [grant],
    });
    expect(result).toEqual({ success: false, error: 'DDL failed' });
    expect(request).not.toHaveBeenCalled();
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining(step));
    expect(commit).not.toHaveBeenCalled();
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(rollback.mock.invocationCallOrder[0]).toBeLessThan(
      close.mock.invocationCallOrder[0],
    );
  });

  it('disables the login before committing enabled=false', async () => {
    const result = await create({ enabled: false });
    expect(result).toMatchObject({ success: true, data: { enabled: false } });
    expect(query).toHaveBeenLastCalledWith('ALTER LOGIN [ivanov] DISABLE');
    expect(request).not.toHaveBeenCalled();
    expect(commit.mock.invocationCallOrder[0]).toBeGreaterThan(
      query.mock.invocationCallOrder[2],
    );
    expect(rollback).not.toHaveBeenCalled();
  });

  it('attempts rollback and preserves a commit error if rollback fails', async () => {
    commit.mockRejectedValueOnce(new Error('Commit failed'));
    rollback.mockRejectedValueOnce(new Error('Rollback failed'));
    const result = await create({});
    expect(result).toEqual({ success: false, error: 'Commit failed' });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('maps generic IDM groups to MSSQL database roles when enabled', async () => {
    const result = await service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
          groupMappingEnabled: true,
          groupMappingMode: 'name',
          defaultGroups: [{ name: 'app_reader' }],
        },
        data: {
          login: 'ivanov',
          password: 'secret-password',
          groups: [{ name: 'app_writer' }],
        },
      },
    });

    expect(result.success).toBe(true);
    expect(query).toHaveBeenCalledWith(
      'USE [appdb]; ALTER ROLE [app_reader] ADD MEMBER [ivanov]',
    );
    expect(query).toHaveBeenCalledWith(
      'USE [appdb]; ALTER ROLE [app_writer] ADD MEMBER [ivanov]',
    );
  });

  it('ignores default and incoming mapped groups when MSSQL group mapping is disabled', async () => {
    const result = await service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
          groupMappingEnabled: false,
          defaultGroups: [{ name: 'app_reader' }],
        },
        data: {
          login: 'ivanov',
          password: 'secret-password',
          groups: [{ name: 'app_writer' }],
        },
      },
    });

    expect(result.success).toBe(true);
    expect(query).not.toHaveBeenCalledWith(
      'USE [appdb]; ALTER ROLE [app_reader] ADD MEMBER [ivanov]',
    );
    expect(query).not.toHaveBeenCalledWith(
      'USE [appdb]; ALTER ROLE [app_writer] ADD MEMBER [ivanov]',
    );
  });

  it('maps delete to safe DISABLE by default', async () => {
    const result = await service.execute({
      operation: 'user.delete',
      targetSystem: 'mssql-prod',
      payload: {
        config: { connectionString: 'Server=sql;User Id=sa;Password=Secret;' },
        data: { login: 'ivanov' },
      },
    });

    expect(result).toEqual({
      success: true,
      data: { login: 'ivanov', enabled: false, deleted: false },
    });
    expect(query).toHaveBeenCalledWith('ALTER LOGIN [ivanov] DISABLE');
  });

  it('drops database user and login only when physical delete is enabled', async () => {
    const result = await service.execute({
      operation: 'user.delete',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
          physicalDeleteEnabled: true,
        },
        data: { login: 'ivanov' },
      },
    });

    expect(result).toEqual({
      success: true,
      data: { login: 'ivanov', database: 'appdb', deleted: true },
    });
    expect(query).toHaveBeenNthCalledWith(
      1,
      "USE [appdb]; IF USER_ID(N'ivanov') IS NOT NULL DROP USER [ivanov]",
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      "IF SUSER_ID(N'ivanov') IS NOT NULL DROP LOGIN [ivanov]",
    );
  });

  it('changes password without returning it', async () => {
    const result = await service.execute({
      operation: 'user.changePassword',
      targetSystem: 'mssql-prod',
      payload: {
        config: { connectionString: 'Server=sql;User Id=sa;Password=Secret;' },
        data: { login: 'ivanov', newValue: 'new-secret' },
      },
    });

    expect(result).toEqual({
      success: true,
      data: { login: 'ivanov', passwordChanged: true },
    });
    expect(query).toHaveBeenCalledWith(
      "ALTER LOGIN [ivanov] WITH PASSWORD = N'new-secret'",
    );
  });

  it('creates roles and manages role membership', async () => {
    await service.execute({
      operation: 'group.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
        },
        data: { name: 'app_operator' },
      },
    });
    await service.execute({
      operation: 'group.addMember',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
        },
        data: { login: 'ivanov', role: 'app_operator' },
      },
    });
    await service.execute({
      operation: 'group.removeMember',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
        },
        data: { login: 'ivanov', role: 'app_operator' },
      },
    });

    expect(query).toHaveBeenNthCalledWith(
      1,
      "USE [appdb]; IF DATABASE_PRINCIPAL_ID(N'app_operator') IS NULL CREATE ROLE [app_operator]",
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      'USE [appdb]; ALTER ROLE [app_operator] ADD MEMBER [ivanov]',
    );
    expect(query).toHaveBeenNthCalledWith(
      3,
      'USE [appdb]; ALTER ROLE [app_operator] DROP MEMBER [ivanov]',
    );
  });

  it('rejects physical role delete unless explicitly enabled', async () => {
    const result = await service.execute({
      operation: 'group.delete',
      targetSystem: 'mssql-prod',
      payload: {
        config: { connectionString: 'Server=sql;User Id=sa;Password=Secret;' },
        data: { name: 'app_operator' },
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('physicalRoleDeleteEnabled=true');
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects invalid identifiers and permissions before SQL execution', async () => {
    const badLogin = await service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: { connectionString: 'Server=sql;User Id=sa;Password=Secret;' },
        data: { login: 'bad login', password: 'secret-password' },
      },
    });
    const badPermission = await service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: { connectionString: 'Server=sql;User Id=sa;Password=Secret;' },
        data: {
          login: 'ivanov',
          password: 'secret-password',
          permissions: [
            {
              action: 'GRANT',
              permission: 'SELECT; DROP LOGIN x',
              scope: 'DATABASE',
            },
          ],
        },
      },
    });

    expect(badLogin.success).toBe(false);
    expect(badLogin.error).toContain('Invalid MSSQL login');
    expect(badPermission.success).toBe(false);
    expect(badPermission.error).toContain('Invalid MSSQL permission name');
    expect(transaction).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('checks mapped roles before changing the login on update', async () => {
    query.mockRejectedValueOnce(new Error('Unknown MSSQL role'));
    const result = await service.execute({
      operation: 'user.update',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;',
          defaultDatabase: 'appdb',
          groupMappingEnabled: true,
          groupMappingMode: 'name',
        },
        data: {
          login: 'ivanov',
          enabled: true,
          groups: ['ExistingRole', 'MissingRole'],
        },
      },
    });
    expect(result.success).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('MissingRole'));
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
  });

  it('generates valid MSSQL REVOKE and database-scope permission statements', async () => {
    const result = await service.execute({
      operation: 'user.update',
      targetSystem: 'mssql-prod',
      payload: {
        config: {
          connectionString: 'Server=sql;User Id=sa;Password=Secret;',
          defaultDatabase: 'appdb',
        },
        data: {
          login: 'ivanov',
          permissions: [
            {
              action: 'REVOKE',
              permission: 'SELECT',
              scope: 'DATABASE',
            },
          ],
        },
      },
    });

    expect(result.success).toBe(true);
    expect(query).toHaveBeenCalledWith(
      'USE [appdb]; REVOKE SELECT ON DATABASE::[appdb] FROM [ivanov]',
    );
  });

  it('redacts MSSQL connector secrets from returned errors', async () => {
    query.mockRejectedValueOnce(
      new Error(
        'failed with Server=sql;User Id=sa;Password=Secret; and secret-password',
      ),
    );

    const result = await service.execute({
      operation: 'user.create',
      targetSystem: 'mssql-prod',
      payload: {
        config: { connectionString: 'Server=sql;User Id=sa;Password=Secret;' },
        data: { login: 'ivanov', password: 'secret-password' },
      },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('[REDACTED]');
    expect(result.error).not.toContain('secret-password');
    expect(result.error).not.toContain('Password=Secret');
  });

  it('marks unsupported MSSQL login operations in capabilities', () => {
    const capabilities = service.getCapabilities();

    expect(capabilities.operationStatus['user.addAttributes']).toEqual(
      expect.objectContaining({ status: 'unsupported' }),
    );
    expect(capabilities.operationStatus['group.addMember']).toEqual({
      status: 'implemented',
    });
  });
});
