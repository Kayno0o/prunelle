import type { PageProps } from 'prunelle'
import { Button, Card, CardBody, CardHeader, Field, Grid, Notice, Stack } from '@prunellejs/ui'
import { Head } from 'prunelle'
import { auth } from '../auth'

export default function LoginPage({ url }: PageProps) {
  // A failed sign-in or sign-up comes back here with a code naming its form and, when it is about one, its field.
  const message = auth.formMessage(url)
  const fieldError = (form: 'signin' | 'signup', field: 'email' | 'password') =>
    message?.form === form && message.field === field ? message.text : undefined
  const formNotice = (form: 'signin' | 'signup') =>
    message?.form === form && message.field === undefined
      ? <Notice tone={message.tone} role={message.tone === 'danger' ? 'alert' : 'status'}>{message.text}</Notice>
      : undefined

  return (
    <Stack gap="lg">
      <Head><title>Sign in - __APP_NAME__</title></Head>
      <h1 class="page-title">Sign in or create an account</h1>
      <Grid min="md" gap="lg">
        <Card>
          <CardHeader><h2 class="card-title">Sign in</h2></CardHeader>
          <CardBody>
            <form action="/auth/signin" method="post">
              <Stack gap="sm">
                {formNotice('signin')}
                <input type="hidden" name="redirect" value="/dashboard" />
                <Field id="in-email" label="Email" required><input id="in-email" name="email" type="email" autocomplete="email" required /></Field>
                <Field id="in-pass" label="Password" error={fieldError('signin', 'password')} required><input id="in-pass" name="password" type="password" autocomplete="current-password" required /></Field>
                <Button type="submit" tone="accent">Sign in</Button>
              </Stack>
            </form>
          </CardBody>
        </Card>
        <Card>
          <CardHeader><h2 class="card-title">Create account</h2></CardHeader>
          <CardBody>
            <form action="/auth/signup" method="post">
              <Stack gap="sm">
                {formNotice('signup')}
                <input type="hidden" name="redirect" value="/dashboard" />
                <Field id="up-email" label="Email" error={fieldError('signup', 'email')} required><input id="up-email" name="email" type="email" autocomplete="email" required /></Field>
                <Field id="up-pass" label="Password" hint="Min 12 characters" error={fieldError('signup', 'password')} required><input id="up-pass" name="password" type="password" autocomplete="new-password" minlength="12" required /></Field>
                <p class="form-note">Your email is used only to run your account. <a href="/privacy">How your data is handled</a></p>
                <Button type="submit" tone="accent">Create account</Button>
              </Stack>
            </form>
          </CardBody>
        </Card>
      </Grid>
    </Stack>
  )
}
