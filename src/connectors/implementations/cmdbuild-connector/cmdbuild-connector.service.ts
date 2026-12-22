import { Injectable, Logger, Optional } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { lastValueFrom } from 'rxjs';
import {
  Connector,
  ConnectorCapabilities,
  ConnectorPayload,
  ConnectorResult,
} from '../../connector.interface';
import { createConnectorCapabilities } from '../../connector.capabilities';
import {
  TlsConnectionConfig,
  TlsOptionsFactory,
} from '../../../security/tls-options.factory';
import { SECRET_REDACTION_CENSOR } from '../../../security/secret-redaction';
import { fixedLengthFingerprint } from '../../../security/constant-time';
import { DiagnosticLoggerService } from '../../../diagnostics/diagnostic-logger.service';
import { booleanConfig, groupRefValues } from '../../group-mapping.util';

export type CmdbuildAuthMode = 'session' | 'basic';
export type CmdbuildGroupMode = 'id' | 'name';

export interface CmdbuildConfig {
  baseUrl: string;
  username: string;
  password: string;
  apiPath?: string;
  groupMappingEnabled?: boolean | string;
  groupMappingMode?: string;
  defaultGroups?: unknown[];
  defaultUserGroupId?: string | number;
  defaultUserGroupEnabled?: boolean | string;
  defaultUserGroupMode?: string;
  defaultUserGroupValue?: string | number;
  incomingGroupsEnabled?: boolean | string;
  incomingGroupsMode?: string;
  authMode?: CmdbuildAuthMode;
  diagnosticTargetSystem?: string;
  tls?: TlsConnectionConfig;
}

const CMDBUILD_PARTIAL_OPERATIONS: Record<string, string> = {
  'user.delete':
    'CMDBuild REST v3 user DELETE is not available on the test stand; mapped to active=false.',
  'user.lock':
    'CMDBuild user API has no separate IDM lock flag; mapped to active=false.',
  'user.unlock':
    'CMDBuild user API has no separate IDM unlock flag; mapped to active=true.',
  'user.changePassword':
    'CMDBuild REST v3 /users/{id}/password is not available on the test stand; mapped to full PUT /users/{id} with password.',
  'user.addAttributes':
    'Generic PUT on /users/{id}; accepted attributes depend on CMDBuild user model.',
  'user.removeAttributes':
    'Generic PUT on /users/{id}; requested fields are sent as null values.',
  'schema.get':
    'Returns CMDBuild class catalog, not a transformed Avanpost IDM schema.',
  'group.delete':
    'CMDBuild REST v3 role DELETE is not available on the test stand; mapped to active=false.',
  'group.addMember':
    'CMDBuild REST v3 POST /roles/{id}/users fails on the test stand; mapped to full PUT /users/{id} userGroups update.',
  'group.removeMember':
    'CMDBuild REST v3 POST /roles/{id}/users fails on the test stand; mapped to full PUT /users/{id} userGroups update.',
  'group.search':
    'CMDBuild REST v3 /roles filter is ignored on the test stand; connector applies bounded client-side filtering.',
  'sync.incremental':
    'Uses /users without a CMDBuild change cursor or high-watermark.',
};

const MIN_LITERAL_SECRET_LENGTH = 4;

@Injectable()
export class CmdbuildConnectorService implements Connector {
  readonly name = 'cmdbuild';
  private readonly logger = new Logger(CmdbuildConnectorService.name);
  private readonly sessionTokens = new Map<string, string>();

  constructor(
    private readonly httpService: HttpService,
    private readonly diagnostics: DiagnosticLoggerService,
    @Optional() private readonly tlsOptions?: TlsOptionsFactory,
  ) {}

  getCapabilities(): ConnectorCapabilities {
    return createConnectorCapabilities(CMDBUILD_PARTIAL_OPERATIONS, {
      supportsIncrementalSync: false,
    });
  }

  async execute(payload: ConnectorPayload): Promise<ConnectorResult> {
    const config = payload.payload['config'] as CmdbuildConfig | undefined;
    if (!config?.baseUrl) {
      return { success: false, error: 'Missing CMDBuild config (baseUrl)' };
    }

    try {
      const operation = payload.operation;
      const data = (payload.payload['data'] ?? {}) as Record<string, unknown>;
      const params = (payload.payload['params'] ?? {}) as Record<
        string,
        unknown
      >;
      config.diagnosticTargetSystem = payload.targetSystem;

      // Special handling for group member operations to preserve existing members
      if (
        operation === 'group.addMember' ||
        operation === 'group.removeMember'
      ) {
        const roleId = (params['roleId'] ??
          data['roleId'] ??
          params['id'] ??
          data['id']) as string;
        const userId = (params['userId'] ?? data['userId']) as string;
        if (!roleId || !userId) {
          return {
            success: false,
            error: 'Missing roleId or userId for group member operation',
          };
        }
        const response = await this.updateUserRoleMembership(
          config,
          roleId,
          userId,
          operation === 'group.addMember',
        );
        return { success: true, data: response };
      }

      const specialResponse = await this.executeStatefulOperation(
        config,
        operation,
        data,
        params,
      );
      if (specialResponse !== undefined) {
        this.logger.log(`CMDBuild ${operation} succeeded`);
        return { success: true, data: specialResponse };
      }

      const { url, method, body } = this.buildRequest(
        config,
        operation,
        data,
        params,
      );
      const response = await this.call(config, method, url, body);
      this.logger.log(`CMDBuild ${operation} succeeded`);
      return { success: true, data: response };
    } catch (error: unknown) {
      const msg = this.safeErrorMessage(error, config);
      this.logger.error(`CMDBuild operation failed: ${msg}`);
      return { success: false, error: msg };
    }
  }

  // Preserve upstream pagination metadata; group.search filters a bounded subset.
  async directoryPage(
    config: CmdbuildConfig,
    kind: 'Users' | 'Groups',
    start: number,
    limit: number,
  ) {
    const path = kind === 'Users' ? '/users' : '/roles';
    return this.call(
      config,
      'GET',
      this.appendQuery(path, {
        start,
        limit,
        detailed: kind === 'Users' ? true : undefined,
      }),
    );
  }

  private getApiPath(config: CmdbuildConfig): string {
    return config.apiPath ?? '/cmdbuild/services/rest/v3';
  }

  private getBasicAuthHeader(config: CmdbuildConfig): string {
    const creds = Buffer.from(`${config.username}:${config.password}`).toString(
      'base64',
    );
    return `Basic ${creds}`;
  }

  private normalizeAuthMode(config: CmdbuildConfig): CmdbuildAuthMode {
    const raw = config.authMode as unknown;
    if (raw === undefined || raw === null) {
      return 'session';
    }
    if (typeof raw !== 'string') {
      throw new Error('Invalid CMDBuild authMode: expected session or basic');
    }
    const normalized = raw.trim().toLowerCase();
    if (!normalized || normalized === 'session') {
      return 'session';
    }
    if (normalized === 'basic') {
      return 'basic';
    }
    throw new Error('Invalid CMDBuild authMode: expected session or basic');
  }

  private async getAuthHeaders(
    config: CmdbuildConfig,
    authMode = this.normalizeAuthMode(config),
  ): Promise<Record<string, string>> {
    if (authMode === 'basic') {
      return { Authorization: this.getBasicAuthHeader(config) };
    }

    return { 'Cmdbuild-Authorization': await this.getSessionId(config) };
  }

  private sessionCacheKey(config: CmdbuildConfig): string {
    return [
      config.baseUrl.replace(/\/+$/, ''),
      this.getApiPath(config),
      config.username,
      this.normalizeAuthMode(config),
      fixedLengthFingerprint(config.password ?? '', 'cmdbuild-session-cache'),
    ].join('|');
  }

  private async getSessionId(config: CmdbuildConfig): Promise<string> {
    const cacheKey = this.sessionCacheKey(config);
    const cached = this.sessionTokens.get(cacheKey);
    if (cached) {
      return cached;
    }

    const apiPath = this.getApiPath(config);
    const url = `${config.baseUrl}${apiPath}/sessions?scope=service&returnId=true`;
    const targetSystem = this.diagnosticTargetSystem(config);
    this.diagnostics.verbose('cmdbuild.session.request', {
      targetSystem,
      baseUrlOrigin: this.safeOrigin(config.baseUrl),
      apiPath,
      path: '/sessions',
      authMode: 'session',
    });

    try {
      const response = await lastValueFrom(
        this.httpService.request({
          url,
          method: 'POST',
          data: { username: config.username, password: config.password },
          headers: { 'Content-Type': 'application/json' },
          timeout: 30000,
          ...(this.tlsOptions?.axiosConfig(
            config.baseUrl,
            config.tls,
            'CMDBuild',
          ) ?? {}),
        }),
      );
      const sessionId = this.extractSessionId(response.data);
      if (!sessionId) {
        throw new Error('CMDBuild session response did not include _id');
      }
      this.sessionTokens.set(cacheKey, sessionId);
      this.diagnostics.basic('cmdbuild.session.success', {
        targetSystem,
        baseUrlOrigin: this.safeOrigin(config.baseUrl),
        apiPath,
      });
      return sessionId;
    } catch (error: unknown) {
      this.diagnostics.basic('cmdbuild.session.failure', {
        targetSystem,
        baseUrlOrigin: this.safeOrigin(config.baseUrl),
        apiPath,
        status: this.errorStatus(error),
        message: this.safeErrorMessage(error, config),
      });
      throw new Error(
        `CMDBuild session authentication failed: ${this.safeErrorMessage(
          error,
          config,
        )}`,
      );
    }
  }

  private extractSessionId(value: unknown): string | undefined {
    if (value === null || typeof value !== 'object') {
      return undefined;
    }
    const topLevel = value as Record<string, unknown>;
    const topLevelId = topLevel['_id'];
    if (typeof topLevelId === 'string' && topLevelId.trim()) {
      return topLevelId;
    }
    const data = topLevel['data'];
    if (data === null || typeof data !== 'object') {
      return undefined;
    }
    const nestedId = (data as Record<string, unknown>)['_id'];
    return typeof nestedId === 'string' && nestedId.trim()
      ? nestedId
      : undefined;
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }
    if (
      error !== null &&
      typeof error === 'object' &&
      typeof (error as { message?: unknown }).message === 'string'
    ) {
      return (error as { message: string }).message;
    }
    return String(error);
  }

  private safeErrorMessage(error: unknown, config?: CmdbuildConfig): string {
    let msg = this.getErrorMessage(error);
    const basicHeader =
      config?.username !== undefined && config.password !== undefined
        ? this.getBasicAuthHeader(config)
        : undefined;
    const secrets = [
      config?.password,
      basicHeader,
      ...Array.from(this.sessionTokens.values()),
    ]
      .filter(
        (secret): secret is string =>
          typeof secret === 'string' &&
          secret.length >= MIN_LITERAL_SECRET_LENGTH,
      )
      .sort((left, right) => right.length - left.length);
    for (const secret of secrets) {
      msg = msg.split(secret).join(SECRET_REDACTION_CENSOR);
    }
    return msg
      .replace(
        /\bBasic\s+[A-Za-z0-9+/=._-]+/g,
        `Basic ${SECRET_REDACTION_CENSOR}`,
      )
      .replace(
        /((?:Authorization|Cmdbuild-Authorization)\s*[:=]\s*)(?:Basic\s+)?[^,\s}]+/gi,
        `$1${SECRET_REDACTION_CENSOR}`,
      )
      .replace(
        /((?:password|passwd|pwd|token|secret)\s*[:=]\s*)[^,\s}]+/gi,
        `$1${SECRET_REDACTION_CENSOR}`,
      );
  }

  private errorName(error: unknown): string | undefined {
    if (error === null || typeof error !== 'object') {
      return undefined;
    }
    const name = (error as { name?: unknown }).name;
    return typeof name === 'string' && name.trim() ? name : undefined;
  }

  private errorCode(error: unknown): string | undefined {
    if (error === null || typeof error !== 'object') {
      return undefined;
    }
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') {
      return String(code);
    }
    return undefined;
  }

  private errorResponseData(error: unknown): unknown {
    if (error === null || typeof error !== 'object') {
      return undefined;
    }
    return (error as { response?: { data?: unknown } }).response?.data;
  }

  private responseHeaderValue(error: unknown, key: string): unknown {
    if (error === null || typeof error !== 'object') {
      return undefined;
    }
    const headers = (error as { response?: { headers?: unknown } }).response
      ?.headers;
    if (
      headers === null ||
      typeof headers !== 'object' ||
      Array.isArray(headers)
    ) {
      return undefined;
    }
    const source = headers as Record<string, unknown>;
    return source[key];
  }

  private appendQuery(path: string, query: Record<string, unknown>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        params.set(key, this.toQueryString(value));
      }
    }
    const suffix = params.toString();
    return suffix ? `${path}?${suffix}` : path;
  }

  private firstQueryValue(...values: unknown[]): unknown {
    return values.find(
      (value) => value !== undefined && value !== null && value !== '',
    );
  }

  private buildSimpleFilter(
    attribute: string,
    value: unknown,
    operator: 'equal' | 'like' = 'like',
  ): string | undefined {
    const normalized = this.firstQueryValue(value);
    if (normalized === undefined) {
      return undefined;
    }
    if (typeof normalized === 'object') {
      return JSON.stringify(normalized);
    }
    const text = this.toQueryString(normalized).trim();
    if (!text) {
      return undefined;
    }
    if (text.startsWith('{') || text.startsWith('[')) {
      return text;
    }

    return JSON.stringify({
      attribute: {
        simple: {
          attribute,
          operator,
          value: [text],
        },
      },
    });
  }

  private async call(
    config: CmdbuildConfig,
    method: string,
    path: string,
    body?: unknown,
    retrySessionAuth = true,
  ): Promise<unknown> {
    const authMode = this.normalizeAuthMode(config);
    const apiPath = this.getApiPath(config);
    const url = `${config.baseUrl}${apiPath}${path}`;
    const targetSystem = this.diagnosticTargetSystem(config);

    try {
      this.diagnostics.verbose('cmdbuild.request', {
        targetSystem,
        baseUrlOrigin: this.safeOrigin(config.baseUrl),
        apiPath,
        method,
        path: this.safePath(path),
        authMode,
        ...(body !== undefined
          ? { requestSummary: this.summarizeDiagnosticValue(body) }
          : {}),
      });
      this.logUserCreateDiagnostic(config, method, path, body);
      const authHeaders = await this.getAuthHeaders(config, authMode);
      const response = await lastValueFrom(
        this.httpService.request({
          url,
          method,
          data: body,
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders,
          },
          timeout: 30000,
          ...(this.tlsOptions?.axiosConfig(
            config.baseUrl,
            config.tls,
            'CMDBuild',
          ) ?? {}),
        }),
      );
      this.diagnostics.basic('cmdbuild.request.success', {
        targetSystem,
        baseUrlOrigin: this.safeOrigin(config.baseUrl),
        apiPath,
        method,
        path: this.safePath(path),
        status: response.status,
      });
      return response.data;
    } catch (error: unknown) {
      if (
        retrySessionAuth &&
        authMode === 'session' &&
        this.isSessionAuthFailure(error)
      ) {
        this.sessionTokens.delete(this.sessionCacheKey(config));
        return this.call(config, method, path, body, false);
      }
      this.diagnostics.basic('cmdbuild.request.failure', {
        targetSystem,
        baseUrlOrigin: this.safeOrigin(config.baseUrl),
        apiPath,
        method,
        path: this.safePath(path),
        status: this.errorStatus(error),
        message: this.safeErrorMessage(error, config),
      });
      this.diagnostics.verbose('cmdbuild.request.failure.details', {
        targetSystem,
        baseUrlOrigin: this.safeOrigin(config.baseUrl),
        apiPath,
        method,
        path: this.safePath(path),
        authMode,
        status: this.errorStatus(error),
        message: this.safeErrorMessage(error, config),
        errorName: this.errorName(error),
        errorCode: this.errorCode(error),
        retrySessionAuth,
        ...(body !== undefined
          ? { requestSummary: this.summarizeDiagnosticValue(body) }
          : {}),
        responseSummary: this.summarizeDiagnosticValue(
          this.errorResponseData(error),
        ),
        responseContentType: this.responseHeaderValue(error, 'content-type'),
        responseContentLength: this.responseHeaderValue(
          error,
          'content-length',
        ),
      });
      throw error;
    }
  }

  private logUserCreateDiagnostic(
    config: CmdbuildConfig,
    method: string,
    path: string,
    body: unknown,
  ): void {
    if (method !== 'POST' || this.safePath(path) !== '/users') {
      return;
    }
    const requestBody =
      body !== null && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const hints: string[] = [];
    const hasGroupsField = Array.isArray(requestBody['groups']);
    const hasUserGroups = Array.isArray(requestBody['userGroups']);
    const defaultSettings = this.defaultGroupSettings(config);
    const incomingSettings = this.incomingGroupSettings(config);
    const hasDefaultUserGroupId =
      defaultSettings.enabled && defaultSettings.value !== undefined;
    const hasFirstNameLastName =
      requestBody['firstName'] !== undefined ||
      requestBody['lastName'] !== undefined;

    if (hasGroupsField && !hasUserGroups) {
      hints.push(
        incomingSettings.enabled
          ? 'groups mapping is enabled but userGroups was not produced; check incomingGroupsMode and role lookup'
          : 'groups is not mapped to CMDBuild userGroups; enable incomingGroupsEnabled or use userGroups [{_id}]',
      );
    }
    if (!hasUserGroups && !hasDefaultUserGroupId) {
      hints.push('no CMDBuild user group provided');
    }
    if (hasFirstNameLastName) {
      hints.push(
        'firstName/lastName are passed as-is; use description for CMDBuild user display name',
      );
    }

    this.diagnostics.verbose('cmdbuild.user.create.diagnostic', {
      targetSystem: this.diagnosticTargetSystem(config),
      method,
      path: this.safePath(path),
      hasUsername: requestBody['username'] !== undefined,
      usernameLength:
        typeof requestBody['username'] === 'string'
          ? requestBody['username'].length
          : undefined,
      hasPassword: requestBody['password'] !== undefined,
      hasEmail: requestBody['email'] !== undefined,
      hasDescription: requestBody['description'] !== undefined,
      hasUserGroups,
      userGroupIds: this.userGroupIds(requestBody['userGroups']),
      resolvedUserGroupIds: this.userGroupIds(requestBody['userGroups']),
      hasGroupsField,
      hasFirstNameLastName,
      hasDefaultUserGroupId,
      incomingGroupsEnabled: incomingSettings.enabled,
      incomingGroupsMode: incomingSettings.mode,
      defaultUserGroupEnabled: defaultSettings.enabled,
      defaultUserGroupMode: defaultSettings.mode,
      hints,
    });
  }

  private userGroupIds(value: unknown): unknown[] | undefined {
    if (!Array.isArray(value)) {
      return undefined;
    }
    return value.map((item) =>
      item !== null && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)['_id']
        : undefined,
    );
  }

  private summarizeDiagnosticValue(value: unknown): unknown {
    if (value === undefined) {
      return undefined;
    }
    if (value === null) {
      return { type: 'null' };
    }
    if (Array.isArray(value)) {
      return { type: 'array', count: value.length };
    }
    if (typeof value === 'object') {
      return {
        type: 'object',
        keys: Object.keys(value).sort(),
      };
    }
    if (typeof value === 'string') {
      return { type: 'string', length: value.length };
    }
    return { type: typeof value };
  }

  private diagnosticTargetSystem(config: CmdbuildConfig): string | undefined {
    return typeof config.diagnosticTargetSystem === 'string' &&
      config.diagnosticTargetSystem.trim()
      ? config.diagnosticTargetSystem.trim()
      : undefined;
  }

  private safeOrigin(baseUrl: string): string {
    try {
      return new URL(baseUrl).origin;
    } catch {
      return 'invalid-url';
    }
  }

  private safePath(path: string): string {
    const queryStart = path.indexOf('?');
    return queryStart >= 0 ? path.slice(0, queryStart) : path;
  }

  private errorStatus(error: unknown): number | undefined {
    if (error === null || typeof error !== 'object') {
      return undefined;
    }
    const status = (error as { response?: { status?: unknown } }).response
      ?.status;
    return typeof status === 'number' ? status : undefined;
  }

  private isSessionAuthFailure(error: unknown): boolean {
    if (error === null || typeof error !== 'object') {
      return false;
    }
    const status = (error as { response?: { status?: unknown } }).response
      ?.status;
    return status === 401 || status === 403;
  }

  private async getEntity(
    config: CmdbuildConfig,
    path: string,
  ): Promise<Record<string, unknown>> {
    const response = (await this.call(config, 'GET', path)) as {
      data?: Record<string, unknown>;
    };
    if (!response.data) {
      throw new Error(`CMDBuild entity not found: ${path}`);
    }
    return response.data;
  }

  private async putMerged(
    config: CmdbuildConfig,
    path: string,
    patch: Record<string, unknown>,
  ): Promise<unknown> {
    const current = await this.getEntity(config, path);
    return this.call(config, 'PUT', path, { ...current, ...patch });
  }

  private async applyCmdbuildUserGroups(
    config: CmdbuildConfig,
    data: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (data['userGroups'] !== undefined) {
      return this.withoutGenericGroups(data);
    }

    const incomingSettings = this.incomingGroupSettings(config);
    if (incomingSettings.enabled && Array.isArray(data['groups'])) {
      const userGroups = await this.toCmdbuildUserGroups(
        config,
        incomingSettings.mode,
        data['groups'],
      );
      if (userGroups.length > 0) {
        return {
          active: true,
          service: false,
          language: 'en',
          ...this.withoutGenericGroups(data),
          userGroups,
        };
      }
    }

    const defaultSettings = this.defaultGroupSettings(config);
    if (!defaultSettings.enabled || defaultSettings.values.length === 0) {
      return this.withoutGenericGroups(data);
    }

    const userGroups = await this.toCmdbuildUserGroups(
      config,
      defaultSettings.mode,
      defaultSettings.values,
    );
    return {
      active: true,
      service: false,
      language: 'en',
      ...this.withoutGenericGroups(data),
      userGroups,
    };
  }

  private withoutGenericGroups(
    data: Record<string, unknown>,
  ): Record<string, unknown> {
    const rest = { ...data };
    delete rest['groups'];
    return rest;
  }

  private incomingGroupSettings(config: CmdbuildConfig): {
    enabled: boolean;
    mode: CmdbuildGroupMode;
  } {
    return {
      enabled: booleanConfig(config.incomingGroupsEnabled),
      mode: this.groupMode(config.incomingGroupsMode, 'incomingGroupsMode'),
    };
  }

  private defaultGroupSettings(config: CmdbuildConfig): {
    enabled: boolean;
    mode: CmdbuildGroupMode;
    value: string | number | undefined;
    values: unknown[];
  } {
    const hasModernDefault =
      config.defaultUserGroupEnabled !== undefined ||
      config.defaultUserGroupMode !== undefined ||
      config.defaultUserGroupValue !== undefined;
    const legacyValue = config.defaultUserGroupId;
    const values =
      config.defaultUserGroupValue !== undefined
        ? [config.defaultUserGroupValue]
        : legacyValue !== undefined
          ? [legacyValue]
          : [];
    return {
      enabled: hasModernDefault
        ? booleanConfig(config.defaultUserGroupEnabled)
        : legacyValue !== undefined,
      mode: hasModernDefault
        ? this.groupMode(config.defaultUserGroupMode, 'defaultUserGroupMode')
        : 'id',
      value:
        config.defaultUserGroupValue !== undefined
          ? config.defaultUserGroupValue
          : legacyValue,
      values,
    };
  }

  private groupMode(value: unknown, fieldName: string): CmdbuildGroupMode {
    if (value === undefined || value === null || value === '') {
      return 'id';
    }
    if (typeof value !== 'string') {
      throw new Error(`Invalid CMDBuild ${fieldName}: expected id or name`);
    }
    const normalized = value.trim().toLowerCase();
    if (normalized === 'id' || normalized === 'name') {
      return normalized;
    }
    throw new Error(`Invalid CMDBuild ${fieldName}: expected id or name`);
  }

  private async toCmdbuildUserGroups(
    config: CmdbuildConfig,
    mode: CmdbuildGroupMode,
    values: unknown[],
  ): Promise<Array<{ _id: string | number }>> {
    const normalized = groupRefValues(values, mode, 'groups');

    if (mode === 'id') {
      return normalized.map((value) => ({ _id: value }));
    }

    const roleIds = await this.resolveRoleNames(config, normalized.map(String));
    return roleIds.map((value) => ({ _id: value }));
  }

  private async resolveRoleNames(
    config: CmdbuildConfig,
    names: string[],
  ): Promise<Array<string | number>> {
    if (names.length === 0) {
      return [];
    }
    const uniqueNames = [...new Set(names)];
    const response = (await this.call(
      config,
      'GET',
      this.appendQuery('/roles', { limit: 500 }),
    )) as { data?: Array<Record<string, unknown>> };
    const rows = Array.isArray(response.data) ? response.data : [];
    const byName = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      if (typeof row['name'] === 'string') {
        byName.set(row['name'], row);
      }
    }

    return uniqueNames.map((name) => {
      const row = byName.get(name);
      const id = row?.['_id'];
      if (id === undefined || id === null || id === '') {
        throw new Error(`CMDBuild role not found by name: ${name}`);
      }
      if (typeof id === 'string' || typeof id === 'number') {
        return id;
      }
      throw new Error(`CMDBuild role not found by name: ${name}`);
    });
  }

  private async updateUserRoleMembership(
    config: CmdbuildConfig,
    roleId: string,
    userId: string,
    add: boolean,
  ): Promise<unknown> {
    const safeUserId = this.pathSegment(userId, 'userId');
    const user = await this.getEntity(config, `/users/${safeUserId}`);
    const currentGroups = Array.isArray(user['userGroups'])
      ? (user['userGroups'] as Array<Record<string, unknown>>)
      : [];
    const hasRole = currentGroups.some(
      (group) => String(group['_id']) === String(roleId),
    );
    let nextGroups = currentGroups;
    if (add && !hasRole) {
      nextGroups = [...currentGroups, { _id: roleId }];
    } else if (!add) {
      nextGroups = currentGroups.filter(
        (group) => String(group['_id']) !== String(roleId),
      );
    }

    return this.call(config, 'PUT', `/users/${safeUserId}`, {
      ...user,
      userGroups: nextGroups.map((group) => ({ _id: group['_id'] })),
    });
  }

  private toPositiveInteger(value: unknown, fallback: number): number {
    const numeric = Number(value);
    if (!Number.isInteger(numeric) || numeric <= 0) {
      return fallback;
    }
    return numeric;
  }

  private async searchRoles(
    config: CmdbuildConfig,
    filter: unknown,
    limitValue: unknown,
  ): Promise<unknown> {
    const requestedLimit = this.toPositiveInteger(limitValue, 50);
    const sourceLimit = Math.max(requestedLimit, 500);
    const response = (await this.call(
      config,
      'GET',
      this.appendQuery('/roles', { limit: sourceLimit }),
    )) as { data?: Array<Record<string, unknown>>; meta?: unknown };
    const rows = Array.isArray(response.data) ? response.data : [];
    const text = this.firstQueryValue(filter);
    const needle =
      text === undefined
        ? undefined
        : this.toQueryString(text).trim().toLocaleLowerCase();
    const filtered = needle
      ? rows.filter((row) =>
          [row['name'], row['description']]
            .filter((value) => value !== undefined && value !== null)
            .some((value) =>
              this.toQueryString(value).toLocaleLowerCase().includes(needle),
            ),
        )
      : rows;

    return {
      ...response,
      data: filtered.slice(0, requestedLimit),
      meta: {
        ...((response.meta as Record<string, unknown> | undefined) ?? {}),
        total: filtered.length,
      },
    };
  }

  private async executeStatefulOperation(
    config: CmdbuildConfig,
    operation: string,
    data: Record<string, unknown>,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const id = (params['id'] ?? data['id']) as string | undefined;

    switch (operation) {
      case 'user.create':
        return this.call(
          config,
          'POST',
          '/users',
          await this.applyCmdbuildUserGroups(config, data),
        );

      case 'user.update':
      case 'user.addAttributes':
        return this.putMerged(
          config,
          `/users/${this.pathSegment(id, 'id')}`,
          data,
        );

      case 'user.removeAttributes':
        return this.putMerged(
          config,
          `/users/${this.pathSegment(id, 'id')}`,
          Object.fromEntries(Object.keys(data).map((key) => [key, null])),
        );

      case 'user.enable':
      case 'user.unlock':
        return this.putMerged(config, `/users/${this.pathSegment(id, 'id')}`, {
          active: true,
        });

      case 'user.disable':
      case 'user.lock':
      case 'user.delete':
        return this.putMerged(config, `/users/${this.pathSegment(id, 'id')}`, {
          active: false,
        });

      case 'user.changePassword': {
        const password = this.firstQueryValue(
          data['newValue'],
          data['password'],
        );
        if (!password) {
          throw new Error('Missing password for user.changePassword');
        }
        return this.putMerged(config, `/users/${this.pathSegment(id, 'id')}`, {
          password,
        });
      }

      case 'group.update':
        return this.putMerged(
          config,
          `/roles/${this.pathSegment(id, 'id')}`,
          data,
        );

      case 'group.delete':
        return this.putMerged(config, `/roles/${this.pathSegment(id, 'id')}`, {
          active: false,
        });

      case 'group.search':
        return this.searchRoles(
          config,
          this.firstQueryValue(params['filter'], data['filter']),
          this.firstQueryValue(params['limit'], data['limit']),
        );

      default:
        return undefined;
    }
  }

  private toQueryString(value: unknown): string {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      typeof value === 'bigint'
    ) {
      return String(value);
    }
    return JSON.stringify(value);
  }

  private pathSegment(value: unknown, name: string): string {
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw new Error(`Missing ${name}`);
    }
    const text = String(value).trim();
    if (
      !text ||
      text === '.' ||
      text === '..' ||
      text.includes('/') ||
      text.includes('\\') ||
      text.includes('?') ||
      text.includes('#') ||
      /%2f|%5c/i.test(text)
    ) {
      throw new Error(`Invalid CMDBuild path segment: ${name}`);
    }
    return encodeURIComponent(text);
  }

  private buildRequest(
    config: CmdbuildConfig,
    operation: string,
    data: Record<string, unknown>,
    params: Record<string, unknown>,
  ): { url: string; method: string; body?: unknown } {
    const userId = (params['id'] ?? data['id']) as string | undefined;

    switch (operation) {
      case 'user.create':
        return { url: '/users', method: 'POST', body: data };

      case 'user.update':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'PUT',
          body: data,
        };

      case 'user.delete':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'DELETE',
        };

      case 'user.get':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'GET',
        };

      case 'user.search':
        return {
          url: this.appendQuery('/users', {
            filter: this.buildSimpleFilter(
              'username',
              this.firstQueryValue(params['filter'], data['filter']),
            ),
            limit: this.firstQueryValue(params['limit'], data['limit']),
          }),
          method: 'GET',
        };

      case 'user.enable':
      case 'user.unlock':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'PUT',
          body: { active: true },
        };

      case 'user.disable':
      case 'user.lock':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'PUT',
          body: { active: false },
        };

      case 'user.changePassword': {
        const newPass = data['newValue'] ?? data['password'];
        return {
          url: `/users/${this.pathSegment(userId, 'id')}/password`,
          method: 'POST',
          body: { password: newPass },
        };
      }

      case 'user.resolve':
        return {
          url: this.appendQuery('/users', {
            filter: this.buildSimpleFilter(
              'username',
              this.firstQueryValue(
                params['username'],
                data['username'],
                params['login'],
                data['login'],
                params['filter'],
                data['filter'],
              ),
              'equal',
            ),
          }),
          method: 'GET',
        };

      case 'user.addAttributes':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'PUT',
          body: data,
        };

      case 'user.removeAttributes':
        return {
          url: `/users/${this.pathSegment(userId, 'id')}`,
          method: 'PUT',
          body: Object.fromEntries(Object.keys(data).map((k) => [k, null])),
        };

      case 'group.create':
        return { url: '/roles', method: 'POST', body: data };

      case 'group.update':
        return {
          url: `/roles/${this.pathSegment(userId, 'id')}`,
          method: 'PUT',
          body: data,
        };

      case 'group.delete':
        return {
          url: `/roles/${this.pathSegment(userId, 'id')}`,
          method: 'DELETE',
        };

      case 'group.get':
        return {
          url: `/roles/${this.pathSegment(userId, 'id')}`,
          method: 'GET',
        };

      case 'group.search':
        return {
          url: this.appendQuery('/roles', {
            filter: this.buildSimpleFilter(
              'name',
              this.firstQueryValue(params['filter'], data['filter']),
            ),
            limit: this.firstQueryValue(params['limit'], data['limit']),
          }),
          method: 'GET',
        };

      case 'system.test':
        return { url: '/classes', method: 'GET' };

      case 'schema.get':
        return { url: '/classes', method: 'GET' };

      case 'sync.full':
      case 'sync.incremental':
        return { url: '/users', method: 'GET' };

      default:
        throw new Error(`Unsupported CMDBuild operation: ${operation}`);
    }
  }

  async testConnection(
    config: Record<string, unknown>,
  ): Promise<{ success: boolean; message: string }> {
    const cfg = config as unknown as CmdbuildConfig;
    if (!cfg.baseUrl) {
      return { success: false, message: 'Missing baseUrl in config' };
    }

    try {
      await this.call(cfg, 'GET', '/classes');
      return { success: true, message: 'CMDBuild API reachable' };
    } catch (error: unknown) {
      const msg = this.safeErrorMessage(error, cfg);
      return { success: false, message: `CMDBuild connection failed: ${msg}` };
    }
  }
}
