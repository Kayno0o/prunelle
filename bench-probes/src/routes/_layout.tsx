import type { PrunelleChild } from 'prunelle'
import { Head } from 'prunelle'

export default function Layout({ children }: { children?: PrunelleChild }) {
  return (
    <>
      <Head>
        <title>Bench probes</title>
      </Head>
      <main>{children}</main>
    </>
  )
}
