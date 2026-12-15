import Link from 'next/link'

/**
 * The site-wide 404. Anonymous probes for the admin area (the old `/admin`,
 * random paths, expired secret paths) land here — indistinguishable from any
 * other missing page, so the sign-in endpoint stays undisclosed.
 */
export default function NotFound() {
  return (
    <main className="flex min-h-svh flex-col items-center justify-center gap-6 px-6 text-center">
      <p className="text-sm font-medium tracking-wide text-muted-foreground">404</p>
      <h1 className="text-2xl font-semibold">Halaman tidak ditemukan</h1>
      <p className="max-w-md text-sm text-muted-foreground">
        Halaman yang Anda cari tidak ada atau sudah dipindahkan.
      </p>
      <Link
        href="/"
        className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
      >
        Kembali ke beranda
      </Link>
    </main>
  )
}
