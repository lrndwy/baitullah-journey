import { ForbiddenError, type AuthPrincipal } from '@app/core'

/**
 * Checks a permission inside a handler, for the cases a decorator cannot
 * express: a route that is allowed to run without a permission but must not
 * perform one specific thing without it.
 *
 * `@RequirePermissions` is an AND over the whole route, so it cannot say "editing
 * a user is fine, but assigning roles is a separate decision". That distinction
 * is the one that matters here: role assignment is what lets an account become
 * an administrator, and the RBAC module already keeps it behind
 * `rbac.assignment.write`.
 */
export function assertPermission(principal: AuthPrincipal | undefined, permission: string): void {
  if (!principal) throw new ForbiddenError('Authentication required')

  if (!principal.permissions.includes(permission)) {
    throw new ForbiddenError('Insufficient permissions', { missing: [permission] })
  }
}

/** True when the caller holds every listed permission. */
export function hasPermissions(principal: AuthPrincipal | undefined, permissions: string[]): boolean {
  if (!principal) return false
  return permissions.every((permission) => principal.permissions.includes(permission))
}
