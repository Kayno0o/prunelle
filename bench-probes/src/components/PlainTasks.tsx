import { signal } from 'prunelle'

export function PlainTasks() {
  const tasks = signal(['Write', 'Ship'])

  return (
    <>
      <button type="button" onClick={() => { tasks.value = tasks.value.slice(1) }}>Done</button>
      <ul>{tasks.value.map(task => <li key={task}>{task}</li>)}</ul>
    </>
  )
}
