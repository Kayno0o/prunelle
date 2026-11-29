// The bench's static page: no island, so it must ship 0 B of JS, which scripts/bundle-weight.ts holds with no tolerance.
export default function AboutPage() {
  return (
    <>
      <h1>About the bench shop</h1>
      <p>A shop that sells nothing, rendered on the server and sent as plain HTML.</p>
    </>
  )
}
