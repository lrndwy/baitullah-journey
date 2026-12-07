import { describe, expect, it } from 'vitest'
import { PasswordLoginSchema, VerifyLoginSchema } from './auth'

describe('PasswordLoginSchema', () => {
  it('lower-cases and trims the address', () => {
    const parsed = PasswordLoginSchema.parse({ email: '  Admin@Example.COM ', password: 'x' })
    expect(parsed.email).toBe('admin@example.com')
  })
})

describe('VerifyLoginSchema', () => {
  const base = { email: 'admin@example.com', code: '123456' }

  it('accepts a six-digit code', () => {
    expect(VerifyLoginSchema.parse(base).code).toBe('123456')
  })

  it('rejects a code that is not exactly six digits', () => {
    expect(() => VerifyLoginSchema.parse({ ...base, code: '12345' })).toThrow()
    expect(() => VerifyLoginSchema.parse({ ...base, code: '1234567' })).toThrow()
  })

  it('rejects anything that is not a digit', () => {
    expect(() => VerifyLoginSchema.parse({ ...base, code: '12a456' })).toThrow()
    expect(() => VerifyLoginSchema.parse({ ...base, code: '' })).toThrow()
  })
})