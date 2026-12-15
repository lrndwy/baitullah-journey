'use client'

import Link from 'next/link'

/**
 * The client-rendered twin of `app/not-found.tsx`. The admin shell renders it
 * for anything the current visitor may not see — an anonymous probe of
 * `/admin`, a wrong or expired secret path, an ended session — so the response
 * is indistinguishable from any other missing page and the sign-in endpoint
 * stays undisclosed.
 */
export function NotFoundFallback() {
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
