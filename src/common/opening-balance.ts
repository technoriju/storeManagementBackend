import { ForbiddenException } from "@nestjs/common";

export type ActingUser = { permissions?: string[] } | null;

/**
 * An opening balance changes what a party owes, so it needs the same permission as correcting a
 * balance. `undefined` user = internal call and is allowed.
 */
export function assertMayChangeOpening(
  user: ActingUser | undefined,
  permission: string,
) {
  if (user === undefined) return;
  const permissions = user?.permissions || [];
  if (!permissions.includes("*") && !permissions.includes(permission))
    throw new ForbiddenException(
      "You do not have permission to set an opening balance",
    );
}
