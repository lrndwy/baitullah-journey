import { createHash, randomInt, timingSafeEqual } from 'node:crypto'
import { Inject, Injectable } from '@nestjs/common'
import { and, eq, gt, isNull } from 'drizzle-orm'
import {
  loginVerificationCodes,
  BadRequestError,
  type DatabaseHandle,
  type Env,
} from '@app/core'
import { APP_ENV, DATABASE } from '../../platform/tokens'

export interface IssuedVerificationCode {
  code: string
  expiresAt: Date
}

/**
 * Issues and verifies the six-digit codes that complete a password sign-in.
 *
 * Same shape as the password-reset codes — hashed at rest, single-use, expiring
 * and invalidated after a bounded number of guesses — but a separate table, so
 * a pending reset and a pending sign-in cannot consume each other's code.
 */
@Injectable()
export class LoginVerificationService {
  constructor(
    @Inject(DATABASE) private readonly database: DatabaseHandle,
    @Inject(APP_ENV) private readonly env: Env,
  ) {}

  async issue(userId: string): Promise<IssuedVerificationCode> {
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0')
    const expiresAt = new Date(Date.now() + this.env.LOGIN_VERIFICATION_TTL_SECONDS * 1000)

    // Supersede any outstanding code: two live codes is one too many.
    await this.database.db
      .update(loginVerificationCodes)
      .set({ consumedAt: new Date() })
      .where(
        and(eq(loginVerificationCodes.userId, userId), isNull(loginVerificationCodes.consumedAt)),
      )

    await this.database.db.insert(loginVerificationCodes).values({
      userId,
      codeHash: hash(code),
      expiresAt,
    })

    return { code, expiresAt }
  }

  /**
   * Verifies and consumes a code. A single generic error covers every failure
   * mode: distinguishing "expired" from "wrong" helps an attacker more than it
   * helps a legitimate user.
   */
  async consume(userId: string, code: string): Promise<void> {
    const [record] = await this.database.db
      .select({
        id: loginVerificationCodes.id,
        codeHash: loginVerificationCodes.codeHash,
        attempts: loginVerificationCodes.attempts,
      })
      .from(loginVerificationCodes)
      .where(
        and(
          eq(loginVerificationCodes.userId, userId),
          isNull(loginVerificationCodes.consumedAt),
          gt(loginVerificationCodes.expiresAt, new Date()),
        ),
      )
      .limit(1)

    const invalid = new BadRequestError('That code is invalid or has expired')

    if (!record) throw invalid

    if (record.attempts >= this.env.LOGIN_VERIFICATION_MAX_ATTEMPTS) {
      await this.invalidateAll(userId)
      throw invalid
    }

    if (!matches(code, record.codeHash)) {
      await this.database.db
        .update(loginVerificationCodes)
        .set({ attempts: record.attempts + 1 })
        .where(eq(loginVerificationCodes.id, record.id))
      throw invalid
    }

    await this.database.db
      .update(loginVerificationCodes)
      .set({ consumedAt: new Date() })
      .where(eq(loginVerificationCodes.id, record.id))
  }

  /** No code stays usable once a session is established — or revoked. */
  async invalidateAll(userId: string): Promise<void> {
    await this.database.db
      .update(loginVerificationCodes)
      .set({ consumedAt: new Date() })
      .where(
        and(eq(loginVerificationCodes.userId, userId), isNull(loginVerificationCodes.consumedAt)),
      )
  }
}

function hash(code: string): string {
  return createHash('sha256').update(code).digest('hex')
}

function matches(code: string, storedHash: string): boolean {
  const provided = Buffer.from(hash(code), 'hex')
  const expected = Buffer.from(storedHash, 'hex')
  return provided.length === expected.length && timingSafeEqual(provided, expected)
}
