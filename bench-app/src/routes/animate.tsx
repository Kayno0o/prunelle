import { Tasks } from '../components/Tasks'

// The page that imports animate(): its weight against /, which hydrates a counter, is what the module costs.
export default function AnimatePage() {
  return (
    <>
      <h1>Tasks</h1>
      <Tasks />
    </>
  )
}
