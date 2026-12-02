import { PlainTasks } from '../components/PlainTasks'

// /animate without the ref: the difference between the two pages is what animate() costs.
export default function ListPage() {
  return (
    <>
      <h1>Tasks</h1>
      <PlainTasks />
    </>
  )
}
