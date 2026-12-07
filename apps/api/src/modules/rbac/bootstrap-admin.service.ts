import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common'
import {
  bootstrapAdminConfigured,
  createLogger,
  getEnv,
  hashPassword,
  roles,
  userRoles,
  users,
  type DatabaseHandle,
} from '@app/core'
import { and, eq, isNull } from 'drizzle-orm'
import { DATABASE } from '../../platform/tokens'
import { assertPasswordPolicy } from '../../platform/security/password-policy'
import { RbacSetupService } from './rbac-setup.service'

const logger = createLogger('bootstrap-admin')

/**
 * Creates the env-configured administrator once. Never overwrites an existing
 * account — password rotation stays an explicit admin action.
 */
@Injectable()
export class BootstrapAdminService implements OnApplicationBootstrap {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    private readonly rbacSetup: RbacSetupService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!bootstrapAdminConfigured()) return

    // The `admin` role is created by the RBAC reconciliation, and provider hook
    // order is not guaranteed — it follows dependency resolution. Awaiting it
    // here is what stops the first boot from creating an administrator with no
    // role, which signs in successfully and can then do nothing at all.
    await this.rbacSetup.ensureReady()

    const env = getEnv()
    const email = env.BOOTSTRAP_ADMIN_EMAIL!.toLowerCase()
    const password = env.BOOTSTRAP_ADMIN_PASSWORD!
    const name = env.BOOTSTRAP_ADMIN_NAME?.trim() || 'Administrator'

    // Fail loudly at boot rather than silently seeding an account that the
    // application's own policy would have refused to create through the API.
    assertPasswordPolicy(env, password, { email, name })

    const [existing] = await this.database.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.email, email), isNull(users.deletedAt)))
      .limit(1)

    if (existing) {
      // The account may already exist from a boot that ran before the `admin`
      // role did, leaving it able to sign in and do nothing. Granting the role
      // here is idempotent and repairs that without manual SQL.
      const granted = await this.grantAdminRole(existing.id)
      logger.info({ email, granted }, 'bootstrap admin skipped — user already exists')
      return
    }

    const passwordHash = await hashPassword(password)

    await this.database.db.transaction(async (tx) => {
      const [created] = await tx
        .insert(users)
        .values({
          email,
          name,
          emailVerified: true,
          passwordHash,
          status: 'active',
        })
        .returning({ id: users.id })

      if (!created) throw new Error('Failed to bootstrap admin user')

      const [adminRole] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.key, 'admin')).limit(1)
      if (!adminRole) {
        logger.warn({ email }, 'bootstrap admin created without role — admin role missing')
        return
      }

      await tx.insert(userRoles).values({ userId: created.id, roleId: adminRole.id }).onConflictDoNothing()
    })

    logger.info({ email }, 'bootstrap admin created')
  }

  /** Returns true when the role was missing and has just been added. */
  private async grantAdminRole(userId: string): Promise<boolean> {
    const [adminRole] = await this.database.db
      .select({ id: roles.id })
      .from(roles)
      .where(eq(roles.key, 'admin'))
      .limit(1)

    if (!adminRole) return false

    const inserted = await this.database.db
      .insert(userRoles)
      .values({ userId, roleId: adminRole.id })
      .onConflictDoNothing()
      .returning({ roleId: userRoles.roleId })

    return inserted.length > 0
  }
}
