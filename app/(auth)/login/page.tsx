import { login, signInWithGoogle, signInWithMagicLink, forgotPassword } from '@/lib/actions/auth'
import { SubmitButton } from '@/components/submit-button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'

// Server actions return error objects but form action types expect void
// This is safe - Next.js handles the return value for useActionState patterns
type FormAction = (formData: FormData) => void

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ message?: string; error?: string; next?: string }>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  const { message, error, next } = await searchParams
  // Only team-invite links may be returned to (no open redirect).
  const safeNext = next && /^\/invite\/[0-9a-f-]{36}$/i.test(next) ? next : null

  if (user) {
    redirect(safeNext ?? '/dashboard')
  }

  return (
    <div className="flex min-h-screen items-center justify-center">
      <div className="w-full max-w-md space-y-6">
        <div className="flex justify-center">
          <img src="/logo.png" alt="Retirement Expert" className="h-10 w-auto hidden dark:block" />
          <img src="/logo-light.png" alt="Retirement Expert" className="h-10 w-auto dark:hidden" />
        </div>
      <Card className="w-full">
        <CardHeader>
          <CardTitle>Sign In</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {message && (
            <p className="text-sm text-green-600">{message}</p>
          )}
          {error && (
            <p className="text-sm text-red-600">{error}</p>
          )}

          <form action={login as FormAction} className="space-y-4">
            {safeNext && <input type="hidden" name="next" value={safeNext} />}
            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input id="email" name="email" type="email" required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="password">Password</Label>
              <Input id="password" name="password" type="password" required />
            </div>
            <SubmitButton className="w-full" pendingText="Signing in...">
              Sign In
            </SubmitButton>
          </form>

          <form action={forgotPassword as FormAction} className="space-y-2">
            <div className="space-y-2">
              <Label htmlFor="reset-email">Forgot your password?</Label>
              <Input id="reset-email" name="email" type="email" placeholder="Enter your email" required />
            </div>
            <SubmitButton variant="ghost" className="w-full text-sm" pendingText="Sending...">
              Send Reset Link
            </SubmitButton>
          </form>

          <div className="relative">
            <div className="absolute inset-0 flex items-center">
              <span className="w-full border-t" />
            </div>
            <div className="relative flex justify-center text-xs uppercase">
              <span className="bg-background px-2 text-muted-foreground">Or</span>
            </div>
          </div>

          <form action={signInWithGoogle as unknown as FormAction}>
            <SubmitButton variant="outline" className="w-full" pendingText="Connecting...">
              Continue with Google
            </SubmitButton>
          </form>

          <form action={signInWithMagicLink as FormAction} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="magic-email">Magic Link</Label>
              <Input id="magic-email" name="email" type="email" placeholder="Enter email for magic link" />
            </div>
            <SubmitButton variant="secondary" className="w-full" pendingText="Sending...">
              Send Magic Link
            </SubmitButton>
          </form>

          <p className="text-center text-sm">
            Don&apos;t have an account?{' '}
            <Link href="/plans" className="underline">View plans</Link>
          </p>
        </CardContent>
      </Card>
      </div>
    </div>
  )
}
