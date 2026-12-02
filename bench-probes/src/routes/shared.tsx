import { SharedCount } from '../components/SharedCount'

// An island on a signal another module made, written in a handler only: the page weighs what it would without the seeding of #369.
export default function SharedPage() {
  return (
    <>
      <h1>Shared</h1>
      <SharedCount />
    </>
  )
}
