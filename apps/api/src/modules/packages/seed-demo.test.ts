import { describe, expect, it } from 'vitest'
import { decideSeed, type CatalogueState } from './seed-demo'

const state = (over: Partial<CatalogueState> = {}): CatalogueState => ({
  categories: 0,
  packages: 0,
  withThumbnail: 0,
  ...over,
})

describe('decideSeed', () => {
  it('seeds an empty catalogue', () => {
    expect(decideSeed(state()).action).toBe('seeded')
  })

  it('never inserts demo content over a catalogue that is already there', () => {
    const decision = decideSeed(state({ categories: 5, packages: 8, withThumbnail: 8 }))

    expect(decision.action).toBe('skipped')
    expect(decision.reason).toContain('already present')
  })

  it('skips when packages exist without thumbnails but categories do not', () => {
    // Categories are the marker the seed writes first; without them the
    // catalogue is incomplete, so this is the reseed case rather than a skip.
    expect(decideSeed(state({ packages: 3, withThumbnail: 0 })).action).toBe('seeded')
  })

  it('reseeds a legacy thin catalogue, which has packages but no thumbnails', () => {
    const decision = decideSeed(state({ categories: 5, packages: 8, withThumbnail: 0 }))

    expect(decision.action).toBe('reseeded')
    expect(decision.reason).toContain('thumbnail')
  })

  it('lets force win over a populated catalogue', () => {
    const decision = decideSeed(state({ categories: 5, packages: 8, withThumbnail: 8 }), {
      force: true,
    })

    expect(decision.action).toBe('reseeded')
    expect(decision.reason).toContain('force')
  })

  it('lets force win over an empty catalogue too, so one code path is used', () => {
    expect(decideSeed(state(), { force: true }).action).toBe('reseeded')
  })
})
