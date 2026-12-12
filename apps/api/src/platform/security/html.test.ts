import { describe, expect, it } from 'vitest'
import { sanitizeAboutHtml } from './html'

/**
 * `aboutHtml` is the one field an administrator writes that the public site
 * renders as HTML. Each case below is a payload that would execute script in a
 * visitor's browser if the field were stored as written.
 */
describe('sanitizeAboutHtml', () => {
  it('keeps the formatting the settings page offers', () => {
    const input = '<h2>Profil</h2><p><strong>Baitullah</strong> <em>Journey</em></p><ul><li>satu</li></ul>'

    expect(sanitizeAboutHtml(input)).toBe(input)
  })

  it('drops a script tag and its contents', () => {
    const result = sanitizeAboutHtml('<p>ok</p><script>fetch("/api/users")</script>')

    expect(result).toBe('<p>ok</p>')
    expect(result).not.toContain('fetch')
  })

  it('drops an event handler attribute', () => {
    const result = sanitizeAboutHtml('<p><img src=x onerror="alert(1)"></p>')

    expect(result).not.toContain('onerror')
    expect(result).not.toContain('<img')
  })

  it('drops a javascript: href but keeps the link text', () => {
    const result = sanitizeAboutHtml('<p><a href="javascript:alert(1)">klik</a></p>')

    expect(result).not.toContain('javascript:')
    expect(result).toContain('klik')
  })

  it('drops svg, which carries its own script surface', () => {
    const result = sanitizeAboutHtml('<svg><script>alert(1)</script></svg><p>after</p>')

    expect(result).not.toContain('<svg')
    expect(result).not.toContain('alert')
    expect(result).toContain('<p>after</p>')
  })

  it('drops an iframe and a style block', () => {
    const result = sanitizeAboutHtml('<iframe src="https://evil.example"></iframe><style>*{display:none}</style><p>x</p>')

    expect(result).not.toContain('iframe')
    expect(result).not.toContain('display:none')
    expect(result).toBe('<p>x</p>')
  })

  it('makes every kept link safe to open from the page', () => {
    const result = sanitizeAboutHtml('<a href="https://example.com">situs</a>')

    expect(result).toContain('rel="noopener noreferrer"')
  })

  it('returns null for an empty or whitespace-only value, so the page falls back', () => {
    expect(sanitizeAboutHtml('   ')).toBeNull()
    expect(sanitizeAboutHtml('')).toBeNull()
    expect(sanitizeAboutHtml(null)).toBeNull()
    expect(sanitizeAboutHtml(undefined)).toBeNull()
  })

  it('returns null when nothing survives sanitising', () => {
    expect(sanitizeAboutHtml('<script>alert(1)</script>')).toBeNull()
  })
})
