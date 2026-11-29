import type { PageProps } from 'prunelle'
import { Card, CardBody, Stack } from '@prunellejs/ui'
import { Head } from 'prunelle'

export default async function DashboardPage({ locals }: PageProps) {
  return (
    <Stack gap="lg">
      <Head><title>Dashboard - __APP_NAME__</title></Head>
      <h1 class="page-title">Dashboard</h1>
      <Card>
        <CardBody>
          <p class="m-0">Signed in as <strong>{locals.user?.email}</strong>.</p>
        </CardBody>
      </Card>
    </Stack>
  )
}
