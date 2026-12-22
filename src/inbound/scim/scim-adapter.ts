import { z } from 'zod';
import type { ScimContext } from './scim-access';
import { ScimError, type Kind } from './scim-protocol';
import type { Config, Op } from './scim-profile';
export const identifier = z
  .union([z.string().min(1), z.number().int()])
  .transform(String);
export const native = z.object({
  _id: identifier,
  username: z.string().optional(),
  name: z.string().optional(),
  active: z.boolean().optional(),
  disabledGroup: z.boolean().optional(),
  email: z.string().nullish(),
  description: z.string().nullish(),
  userGroups: z
    .array(z.object({ _id: identifier, name: z.string().optional() }))
    .nullish(),
});
export type Native = z.infer<typeof native>;
export const collection = z.object({
  success: z.literal(true).optional(),
  data: z.array(native),
  meta: z
    .object({ total: z.number().int().nonnegative().optional() })
    .optional(),
});
export const missing = () => new ScimError(404, 'Resource not found');
export const duplicate = () =>
  new ScimError(
    409,
    'Resource already exists; reconcile before retry',
    'uniqueness',
  );
export const upstream = () =>
  new ScimError(502, 'Directory request failed; reconcile before retry');

export type Change = {
  op: Op;
  kind: Kind;
  data: Config;
  row?: Native;
  member?: Native;
  add?: boolean;
};
export interface Adapter {
  rows(
    kind: Kind,
    page?: { startIndex: number; count: number },
  ): Promise<{ rows: Native[]; total?: number }>;
  write(change: Change): Promise<unknown>;
}
export type Invoke = (
  op: string,
  data?: Config,
  params?: Config,
  extra?: Config,
) => Promise<unknown>;
export type DirectoryContext = ScimContext;
export function invalid(message = 'Invalid attribute'): never {
  throw new ScimError(400, message, 'invalidValue');
}
export function nativeOperation(change: Change) {
  switch (change.op) {
    case 'group.members':
      return change.add ? 'group.addMember' : 'group.removeMember';
    case 'user.resetPassword':
    case 'user.password':
      return 'user.changePassword';
    case 'user.permissions':
      return 'user.update';
    case 'user.active':
      return change.data.active ? 'user.enable' : 'user.disable';
    default:
      return change.op;
  }
}
export function asRows(input: unknown) {
  const { rows } = z.object({ rows: z.array(native) }).parse({ rows: input });
  if (new Set(rows.map((r) => r._id)).size !== rows.length) throw upstream();
  return { rows };
}
