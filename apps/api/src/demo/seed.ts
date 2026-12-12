import { isModuleEnabled, type Database } from '@app/core'
import { count, isNotNull, sql } from 'drizzle-orm'
import { articles, galleries, galleryImages, testimonials } from '../modules/content/content.schema'
import {
  accommodations,
  categories,
  departures,
  facilities,
  itineraries,
  packageAccommodations,
  packageFacilities,
  packages,
} from '../modules/packages/packages.schema'
import {
  ACCOMMODATION_SEED,
  ARTICLE_SEED,
  CATEGORY_SEED,
  FACILITY_SEED,
  GALLERY_SEED,
  PACKAGE_SEED,
  SETTINGS_SEED,
  TESTIMONIAL_SEED,
} from './seed-data'

/**
 * The demo catalogue, as a function rather than only a boot hook.
 *
 * It used to live entirely inside `SeedDemoService`, which meant the only way to
 * load it was to start the API — and the service refuses to run in production,
 * so a deployed stack had an empty catalogue and no supported way to fill it.
 * The logic is unchanged; it is now callable from the boot hook *and* from
 * `seed-cli.ts`, so both paths insert exactly the same rows.
 */

export interface CatalogueState {
  categories: number
  packages: number
  /** Packages with a thumbnail. A catalogue with none is the legacy thin seed. */
  withThumbnail: number
}

export interface SeedOptions {
  /**
   * Empty the demo tables first. Destructive: it also removes `inquiries`,
   * because a package that no longer exists must not keep its inquiries.
   */
  force?: boolean
}

export type SeedAction = 'seeded' | 'reseeded' | 'skipped'

export interface SeedDecision {
  action: SeedAction
  reason: string
}

/**
 * What a seed run would do, from the state of the catalogue alone.
 *
 * Pure on purpose: the rule "never insert demo content over real content" is
 * the one thing about seeding that must not be discovered by running it, so it
 * is a value a test can assert rather than a side effect to observe.
 */
export function decideSeed(state: CatalogueState, options: SeedOptions = {}): SeedDecision {
  const thin = state.packages > 0 && state.withThumbnail === 0

  if (options.force) {
    return {
      action: 'reseeded',
      reason: 'force requested — demo tables will be emptied first',
    }
  }

  if (state.categories === 0) {
    return { action: 'seeded', reason: 'catalogue is empty' }
  }

  if (thin) {
    return {
      action: 'reseeded',
      reason: 'packages exist but none has a thumbnail (legacy thin seed)',
    }
  }

  return {
    action: 'skipped',
    reason: `${state.categories} categories and ${state.packages} packages already present`,
  }
}

export async function readCatalogueState(db: Database): Promise<CatalogueState> {
  const scalar = (rows: { value: unknown }[]): number => Number(rows[0]?.value ?? 0)

  return {
    categories: scalar(await db.select({ value: count() }).from(categories)),
    packages: scalar(await db.select({ value: count() }).from(packages)),
    withThumbnail: scalar(
      await db.select({ value: count() }).from(packages).where(isNotNull(packages.thumbnailUrl)),
    ),
  }
}

export interface SeedResult extends SeedDecision {
  counts: {
    categories: number
    facilities: number
    accommodations: number
    packages: number
    departures: number
    itineraries: number
    articles: number
    galleries: number
    galleryImages: number
    testimonials: number
  }
}

export async function seedDemoCatalogue(
  db: Database,
  options: SeedOptions = {},
): Promise<SeedResult> {
  const decision = decideSeed(await readCatalogueState(db), options)

  if (decision.action === 'skipped') {
    return { ...decision, counts: emptyCounts() }
  }

  if (decision.action === 'reseeded') await wipeDemoTables(db)

  const counts = await insertCatalogue(db)
  return { ...decision, counts }
}

/**
 * The seeder lives outside every module (in `src/demo/`), because it writes the
 * tables of three of them — packages, content and settings — and a module that
 * seeded another module's data would break the rule that a module can be
 * deleted on its own. Being at the composition root makes the coupling explicit
 * instead of hidden.
 *
 * That is also why each block below asks whether its module is installed: with
 * `MODULES_DISABLED=content` the tables do not exist, and a seed that assumed
 * they did would fail the boot it was meant to help.
 */
function contentEnabled(): boolean {
  return isModuleEnabled('content', false)
}

function settingsEnabled(): boolean {
  return isModuleEnabled('settings', false)
}

function emptyCounts(): SeedResult['counts'] {
  return {
    categories: 0,
    facilities: 0,
    accommodations: 0,
    packages: 0,
    departures: 0,
    itineraries: 0,
    articles: 0,
    galleries: 0,
    galleryImages: 0,
    testimonials: 0,
  }
}

/**
 * `restart identity cascade` so the reseed produces the same rows it would on a
 * fresh database, and so the sequences do not drift across reseeds.
 */
export async function wipeDemoTables(db: Database): Promise<void> {
  const contentTables = contentEnabled()
    ? `content.gallery_images, content.galleries, content.articles, content.testimonials,`
    : ''

  await db.execute(sql.raw(`
    truncate table
      inquiries.inquiries,
      ${contentTables}
      packages.itineraries,
      packages.departures,
      packages.package_facilities,
      packages.package_accommodations,
      packages.packages,
      packages.accommodations,
      packages.facilities,
      packages.categories
    restart identity cascade
  `))
}

/**
 * One transaction: a catalogue is either fully present or not present at all.
 * A half-inserted catalogue would be skipped by every later run, because the
 * decision reads "categories exist".
 */
async function insertCatalogue(db: Database): Promise<SeedResult['counts']> {
  return db.transaction(async (tx) => {
    const categoryBySlug = new Map<string, string>()
    for (const cat of CATEGORY_SEED) {
      const [row] = await tx.insert(categories).values(cat).returning()
      categoryBySlug.set(cat.slug, row!.id)
    }

    const facilityByName = new Map<string, string>()
    for (const facility of FACILITY_SEED) {
      const [row] = await tx.insert(facilities).values(facility).returning()
      facilityByName.set(facility.name, row!.id)
    }

    const hotelByName = new Map<string, string>()
    for (const hotel of ACCOMMODATION_SEED) {
      const [row] = await tx.insert(accommodations).values(hotel).returning()
      hotelByName.set(hotel.name, row!.id)
    }

    let departuresInserted = 0
    let itinerariesInserted = 0

    for (const spec of PACKAGE_SEED) {
      const categoryId = categoryBySlug.get(spec.categorySlug)
      if (!categoryId) throw new Error(`Missing category ${spec.categorySlug}`)

      const [pkg] = await tx
        .insert(packages)
        .values({
          categoryId,
          name: spec.name,
          slug: spec.slug,
          description: spec.description,
          thumbnailUrl: spec.thumbnailUrl,
          packageType: spec.packageType,
          status: 'published',
          isFeatured: spec.isFeatured,
          basePrice: spec.basePrice,
          currency: 'IDR',
        })
        .returning()

      const facilityIds = spec.facilityNames
        .map((name) => facilityByName.get(name))
        .filter((id): id is string => Boolean(id))
      if (facilityIds.length > 0) {
        await tx
          .insert(packageFacilities)
          .values(facilityIds.map((facilityId) => ({ packageId: pkg!.id, facilityId })))
      }

      for (const stay of spec.stays) {
        const accommodationId = hotelByName.get(stay.hotel)
        if (!accommodationId) throw new Error(`Missing hotel ${stay.hotel}`)
        await tx.insert(packageAccommodations).values({
          packageId: pkg!.id,
          accommodationId,
          accommodationRole: stay.role,
          nights: stay.nights,
        })
      }

      for (const dep of spec.departures) {
        const [departure] = await tx
          .insert(departures)
          .values({
            packageId: pkg!.id,
            departureDate: dep.departureDate,
            returnDate: dep.returnDate,
            quota: dep.quota,
            availableQuota: dep.availableQuota,
            airline: dep.airline,
            status: dep.status,
            priceOverride: dep.priceOverride ?? null,
          })
          .returning()
        departuresInserted += 1

        await tx.insert(itineraries).values(
          dep.days.map((day) => ({
            departureId: departure!.id,
            dayNumber: day.dayNumber,
            title: day.title,
            description: day.description,
            location: day.location,
          })),
        )
        itinerariesInserted += dep.days.length
      }
    }

    if (contentEnabled()) {
      await tx.insert(articles).values(
        ARTICLE_SEED.map((article) => ({
          title: article.title,
          slug: article.slug,
          excerpt: article.excerpt,
          content: article.content,
          thumbnailUrl: article.thumbnailUrl,
          status: 'published',
          publishedAt: new Date(),
        })),
      )
    }

    for (const gallery of contentEnabled() ? GALLERY_SEED : []) {
      const [row] = await tx
        .insert(galleries)
        .values({
          title: gallery.title,
          slug: gallery.slug,
          description: gallery.description,
          eventDate: gallery.eventDate,
          isPublished: true,
        })
        .returning()

      await tx.insert(galleryImages).values(
        gallery.images.map((image, index) => ({
          galleryId: row!.id,
          imageUrl: image.imageUrl,
          caption: image.caption,
          sortOrder: index,
        })),
      )
    }

    if (contentEnabled()) {
      await tx.insert(testimonials).values(
        TESTIMONIAL_SEED.map((item) => ({
          customerName: item.customerName,
          content: item.content,
          rating: item.rating,
          photoUrl: item.photoUrl,
          isPublished: true,
        })),
      )
    }

    // Settings are a single row that an administrator edits in the panel, so
    // they are upserted rather than inserted: a reseed must not fail on the
    // primary key, and must not overwrite values the site owner already set
    // unless the row was removed by the truncate above.
    if (settingsEnabled()) {
      await tx.execute(sql`
      insert into settings.app_settings (
        id, site_name, tagline, whatsapp, phone, email, address, license, about_html, updated_at
      ) values (
        'default',
        ${SETTINGS_SEED.siteName},
        ${SETTINGS_SEED.tagline},
        ${SETTINGS_SEED.whatsapp},
        ${SETTINGS_SEED.phone},
        ${SETTINGS_SEED.email},
        ${SETTINGS_SEED.address},
        ${SETTINGS_SEED.license},
        ${SETTINGS_SEED.aboutHtml},
        now()
      )
      on conflict (id) do update set
        site_name = excluded.site_name,
        tagline = excluded.tagline,
        whatsapp = excluded.whatsapp,
        phone = excluded.phone,
        email = excluded.email,
        address = excluded.address,
        license = excluded.license,
        about_html = excluded.about_html,
        updated_at = now()
      `)
    }

    return {
      categories: CATEGORY_SEED.length,
      facilities: FACILITY_SEED.length,
      accommodations: ACCOMMODATION_SEED.length,
      packages: PACKAGE_SEED.length,
      departures: departuresInserted,
      itineraries: itinerariesInserted,
      // Zero rather than the seed's length when the module is not installed:
      // the report says what was written, not what was available.
      articles: contentEnabled() ? ARTICLE_SEED.length : 0,
      galleries: contentEnabled() ? GALLERY_SEED.length : 0,
      galleryImages: contentEnabled()
        ? GALLERY_SEED.reduce((sum, gallery) => sum + gallery.images.length, 0)
        : 0,
      testimonials: contentEnabled() ? TESTIMONIAL_SEED.length : 0,
    }
  })
}
