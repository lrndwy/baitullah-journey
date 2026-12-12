import sanitizeHtml from 'sanitize-html'

/**
 * The only place admin-authored HTML becomes something the public site renders.
 *
 * `settings.aboutHtml` is a free-text field an administrator fills in, and
 * `app/profil/page.tsx` renders it with `dangerouslySetInnerHTML`. Without this,
 * whoever holds `settings.write` — or whoever takes over such an account — can
 * run script in the browser of every anonymous visitor, and exfiltrate the
 * in-memory access token while they are at it.
 *
 * The policy is an allowlist, because a denylist of "bad tags" is a losing game:
 * `<img onerror>`, `<svg onload>`, `<a href="javascript:">` and a hundred other
 * spellings all reach the same place. Anything not named here is dropped.
 *
 * Sanitising on write is deliberate. Sanitising on read would leave the payload
 * in the database for every other consumer — the API, an export, a backup — to
 * rediscover, and a bug in one reader would re-open the hole everywhere.
 */
const ALLOWED_TAGS = [
  'p',
  'br',
  'hr',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'ul',
  'ol',
  'li',
  'blockquote',
  'h2',
  'h3',
  'h4',
  'a',
]

const ALLOWED_SCHEMES = ['https', 'http', 'mailto']

export function sanitizeAboutHtml(input: string | null | undefined): string | null {
  if (input === null || input === undefined) return null

  const clean = sanitizeHtml(input, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { a: ['href', 'title', 'rel'] },
    // Relative links are resolved against the site, so no scheme is needed.
    allowedSchemes: ALLOWED_SCHEMES,
    allowedSchemesAppliedToAttributes: ['href'],
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    // An anchor opened from this content must not be able to reach back into
    // the page it came from.
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: { ...attribs, rel: 'noopener noreferrer' },
      }),
    },
    // `sanitize-html` strips these by default; stated so the guarantee is
    // visible rather than inherited.
    exclusiveFilter: (frame) => frame.tag === 'script' || frame.tag === 'style',
  })

  return clean.trim() === '' ? null : clean
}
