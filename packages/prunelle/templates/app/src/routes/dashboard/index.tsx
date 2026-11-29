import type { PageProps } from 'prunelle'
import { Button, Card, CardBody, CardHeader, Checkbox, Cluster, Notice, Stack } from '@prunellejs/ui'
import { Head } from 'prunelle'
import { auth } from '../../auth'

export default async function DashboardPage({ locals, url }: PageProps) {
  // A refused export or deletion comes back here with a code naming why.
  const message = auth.formMessage(url)
  const refusal = message?.form === 'account' ? message : undefined

  return (
    <Stack gap="lg">
      <Head><title>Dashboard - __APP_NAME__</title></Head>
      <h1 class="page-title">Dashboard</h1>
      <Card>
        <CardBody>
          <p class="m-0">Signed in as <strong>{locals.user?.email}</strong>.</p>
        </CardBody>
      </Card>
      <Card>
        <CardHeader><h2 class="card-title">Your data</h2></CardHeader>
        <CardBody>
          <Stack gap="md">
            {refusal && (
              <Notice tone="danger" role="alert">
                {refusal.text}
                {refusal.code === 'account.reauth-required' && <>. <a href="/login">Sign in</a></>}
              </Notice>
            )}
            <Cluster>
              <Button href="/auth/me/export" variant="outline">Download my data</Button>
            </Cluster>
            <form action="/auth/me/delete" method="post">
              <Stack gap="sm">
                <input type="hidden" name="redirect" value="/" />
                <Checkbox name="confirm" label="Delete my account and everything kept with it, for good" required />
                <Cluster>
                  <Button type="submit" tone="danger" variant="outline">Delete my account</Button>
                </Cluster>
              </Stack>
            </form>
          </Stack>
        </CardBody>
      </Card>
    </Stack>
  )
}
