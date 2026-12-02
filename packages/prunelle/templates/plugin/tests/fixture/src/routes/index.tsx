import { Head } from 'prunelle'

// The smallest app the tests mount the plugin on: what they read comes from the plugin.
export default function Home() {
  return (
    <>
      <Head><title>Fixture</title></Head>
      <h1>Fixture</h1>
    </>
  )
}
