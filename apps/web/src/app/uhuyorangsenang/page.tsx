'use client'

import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Loader2Icon, MailCheckIcon, ShieldCheckIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ApiError } from '@/lib/api'
import { ensureAdminPath } from '@/lib/admin-path'
import { useBranding } from '@/components/branding-provider'
import { useSession } from '@/lib/session'

type Step = 'password' | 'code'

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof ApiError ? cause.message : fallback
}

export default function LoginPage() {
  const router = useRouter()
  const { signIn, verifyLogin, status } = useSession()
  const branding = useBranding()
  const [step, setStep] = useState<Step>('password')
  const [email, setEmail] = useState('admin@baitullahjourney.id')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [devCode, setDevCode] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  // The gate doubles as the re-entry point: a visitor who is already signed in
  // is sent straight into the workspace, an anonymous one stays on the form —
  // "stuck" is the point.
  useEffect(() => {
    if (status === 'authenticated') router.replace(ensureAdminPath())
  }, [router, status])

  // Step one runs twice: once to send the first code, once on "resend".
  // Returns false when verification is disabled and we are already signed in.
  async function requestCode(sentMessage: string): Promise<boolean> {
    const challenge = await signIn(email, password)
    if (!challenge) return false
    setDevCode(challenge.devCode ?? null)
    if (challenge.devCode) {
      // Mail is not configured, so the API hands the code back locally.
      toast.info(`Kode verifikasi (dev): ${challenge.devCode}`, { duration: 15_000 })
    } else {
      toast.success(sentMessage)
    }
    return true
  }

  async function onSubmitPassword(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      if (!(await requestCode('Kode verifikasi sudah dikirim ke email Anda.'))) {
        // Verification is off: the session is already live, skip the code step.
        router.replace(ensureAdminPath())
        return
      }
      setCode('')
      setStep('code')
    } catch (cause) {
      toast.error(errorMessage(cause, 'Gagal masuk. Periksa email dan password.'))
    } finally {
      setBusy(false)
    }
  }

  async function onSubmitCode(event: React.FormEvent) {
    event.preventDefault()
    setBusy(true)
    try {
      await verifyLogin(email, code)
      router.replace(ensureAdminPath())
    } catch (cause) {
      toast.error(errorMessage(cause, 'Kode salah atau sudah kedaluwarsa.'))
    } finally {
      setBusy(false)
    }
  }

  async function onResend() {
    setBusy(true)
    try {
      await requestCode('Kode baru sudah dikirim.')
    } catch (cause) {
      toast.error(errorMessage(cause, 'Gagal mengirim ulang kode.'))
    } finally {
      setBusy(false)
    }
  }

  function onBack() {
    setStep('password')
    setCode('')
    setDevCode(null)
  }

  return (
    <main className="flex min-h-svh items-center justify-center px-6 py-16">
      <Card className="w-full max-w-sm">
        <CardHeader>
          {branding.logoUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={branding.logoUrl} alt="" className="mb-2 h-10 w-fit object-contain" />
          )}
          {step === 'password' ? (
            <>
              <CardTitle>Masuk ke {branding.siteName}</CardTitle>
              <CardDescription>Akses dashboard admin dengan email dan password.</CardDescription>
            </>
          ) : (
            <>
              <CardTitle className="flex items-center gap-2">
                <MailCheckIcon className="size-5" />
                Verifikasi email
              </CardTitle>
              <CardDescription>
                Masukkan kode 6 digit yang dikirim ke{' '}
                <span className="font-medium">{email}</span>.
              </CardDescription>
            </>
          )}
        </CardHeader>

        <CardContent>
          {step === 'password' ? (
            <PasswordForm
              email={email}
              password={password}
              busy={busy}
              onEmail={setEmail}
              onPassword={setPassword}
              onSubmit={onSubmitPassword}
            />
          ) : (
            <CodeForm
              code={code}
              devCode={devCode}
              busy={busy}
              onCode={setCode}
              onSubmit={onSubmitCode}
              onResend={onResend}
            />
          )}
        </CardContent>

        <CardFooter className="flex-col items-start gap-2 border-t text-xs text-muted-foreground">
          {step === 'password' ? (
            <Link href="/forgot-password" className="hover:underline">
              Lupa password?
            </Link>
          ) : (
            <button type="button" className="hover:underline" onClick={onBack}>
              Kembali ke halaman masuk
            </button>
          )}
        </CardFooter>
      </Card>
    </main>
  )
}

function PasswordForm({
  email,
  password,
  busy,
  onEmail,
  onPassword,
  onSubmit,
}: {
  email: string
  password: string
  busy: boolean
  onEmail: (value: string) => void
  onPassword: (value: string) => void
  onSubmit: (event: React.FormEvent) => void
}) {
  return (
    <form className="flex flex-col gap-4" onSubmit={onSubmit}>
      <div className="flex flex-col gap-2">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(event) => onEmail(event.target.value)}
        />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(event) => onPassword(event.target.value)}
        />
      </div>
      <Button type="submit" disabled={busy}>
        {busy && <Loader2Icon className="animate-spin" />}
        {busy ? 'Memeriksa...' : 'Masuk'}
      </Button>
    </form>
  )
}

function CodeForm({
  code,
  devCode,
  busy,
  onCode,
  onSubmit,
  onResend,
}: {
  code: string
  devCode: string | null
  busy: boolean
  onCode: (value: string) => void
  onSubmit: (event: React.FormEvent) => void
  onResend: () => void
}) {
  return (
    <form className="flex flex-col gap-4" onSubmit={onSubmit}>
      <div className="flex flex-col gap-2">
        <Label htmlFor="code">Kode verifikasi</Label>
        <Input
          id="code"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          required
          pattern="[0-9]{6}"
          maxLength={6}
          placeholder="000000"
          className="text-center text-lg tracking-[0.4em]"
          value={code}
          onChange={(event) => onCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
        />
      </div>
      {devCode && (
        <p className="flex items-center gap-2 rounded-md border border-dashed px-3 py-2 text-xs text-muted-foreground">
          <ShieldCheckIcon className="size-4 shrink-0" />
          Mode dev: kode {devCode}
        </p>
      )}
      <Button type="submit" disabled={busy || code.length !== 6}>
        {busy && <Loader2Icon className="animate-spin" />}
        {busy ? 'Memverifikasi...' : 'Verifikasi & masuk'}
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={onResend}>
        Kirim ulang kode
      </Button>
    </form>
  )
}