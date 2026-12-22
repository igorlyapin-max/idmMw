import { DOMParser } from '@xmldom/xmldom';
import type { ConsultantPlusConfig } from './consultant-plus-connector.service';

export const userListPath = '/cloud/cgi/online.cgi';
export type ConsultantUser = {
  managedLogin: string;
  pureLogin: string;
  username: string;
  email: string;
  fio: string;
};

export function managedPrefix(config: Partial<ConsultantPlusConfig>) {
  const value =
    config.managedLoginPrefix ??
    config.login ??
    (config.loginEnv ? process.env[config.loginEnv] : undefined);
  return typeof value === 'string' ? value.trim().replace(/#$/, '') : '';
}

export function directorySettingsError(config: Partial<ConsultantPlusConfig>) {
  const size = config.userListPageSize ?? 25;
  const path = config.userListPath ?? userListPath;
  if (!Number.isInteger(size) || size < 1 || size > 500)
    return 'Invalid directory page size (1-500)';
  if (
    typeof path !== 'string' ||
    !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*(?:\.[a-zA-Z0-9_-]+)?\??$/.test(
      path,
    )
  )
    return 'Invalid directory path';
  return '';
}

export function consultantDirectoryError(
  config: Partial<ConsultantPlusConfig>,
) {
  if (config.directoryEnabled !== true)
    return 'Enable ConsultantPlus directory reads';
  const error = directorySettingsError(config);
  if (error) return error;
  if (
    !config.baseUrl ||
    !(config.login || (config.loginEnv && process.env[config.loginEnv])) ||
    !(
      config.password ||
      (config.passwordEnv && process.env[config.passwordEnv])
    )
  )
    return 'Configure the operator credentials';
  if (!/^[A-Za-z0-9._-]+$/.test(managedPrefix(config)))
    return 'Invalid managed login prefix';
  return '';
}

export function pureLoginOf(
  login: string,
  config: Partial<ConsultantPlusConfig>,
) {
  const prefix = managedPrefix(config) + '#';
  if (!login.startsWith(prefix)) return;
  const pure = login.slice(prefix.length);
  if (
    !/^[^\s#@,;/\\]+$/u.test(pure) ||
    Array.from(pure).some(
      (ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127,
    )
  )
    return;
  const operator =
    config.login ??
    (config.loginEnv ? process.env[config.loginEnv] : undefined);
  if (
    [
      operator,
      config.protectedOperatorLogin,
      '1393020',
      managedPrefix(config),
    ].includes(pure)
  )
    return;
  return pure;
}

function rejectXml(): never {
  throw new Error('Invalid ConsultantPlus directory response');
}

function count(value: string) {
  if (!/^\d{1,9}$/.test(value)) rejectXml();
  return Number(value);
}

// A missing list, an incomplete page and a valid empty directory must never be interchangeable.
export function parseDirectoryPage(
  xml: unknown,
  config: ConsultantPlusConfig,
  offset: number,
  size: number,
) {
  if (
    typeof xml !== 'string' ||
    !xml.trim().endsWith('>') ||
    /<!DOCTYPE|<!ENTITY/i.test(xml)
  )
    rejectXml();
  let malformed = false;
  const doc = new DOMParser({
    errorHandler: () => {
      malformed = true;
    },
  }).parseFromString(xml, 'application/xml');
  const lists = doc.getElementsByTagName('userlist');
  if (
    malformed ||
    lists.length !== 1 ||
    ['err', 'errdata', 'error', 'html'].some(
      (tag) => doc.getElementsByTagName(tag).length,
    )
  )
    rejectXml();
  const list = lists.item(0)!;
  const total = count(list.getAttribute('existingusers') ?? '');
  const entries = Array.from(doc.getElementsByTagName('user'));
  if (
    entries.length !== Math.min(size, total - offset) ||
    entries.some((entry) => entry.parentNode !== list)
  )
    rejectXml();
  if (
    list.hasAttribute('shownusersfrom') ||
    list.hasAttribute('shownusersto')
  ) {
    const from = count(list.getAttribute('shownusersfrom') ?? '');
    const to = count(list.getAttribute('shownusersto') ?? '');
    if (
      to !== offset + entries.length ||
      (total ? from !== offset + 1 : from > 1)
    )
      rejectXml();
  }
  const users = entries.map((entry): ConsultantUser => {
    const managedLogin = entry.getAttribute('login') ?? '';
    const pureLogin = pureLoginOf(managedLogin, config);
    if (
      !pureLogin ||
      (entry.hasAttribute('purelogin') &&
        entry.getAttribute('purelogin') !== pureLogin)
    )
      rejectXml();
    return {
      managedLogin,
      pureLogin,
      username: managedLogin,
      email: entry.getAttribute('email') ?? '',
      fio: entry.getAttribute('fio') ?? '',
    };
  });
  return { total, users };
}
