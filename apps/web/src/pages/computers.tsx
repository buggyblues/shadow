import { useNavigate, useSearch } from '@tanstack/react-router'
import { ComputerControl } from '../components/computers/computer-control'

export function ComputersPage() {
  const navigate = useNavigate()
  const { project, tab, studio } = useSearch({ strict: false }) as {
    project?: string
    tab?: 'agent'
    studio?: string
  }
  return (
    <ComputerControl
      project={project}
      initialAgent={tab === 'agent' || !!studio}
      studio={studio}
      onClearStudio={(id) =>
        void navigate({ to: '/computers', search: { project: id, tab: 'agent' }, replace: true })
      }
      onSelect={(id) =>
        void navigate({
          to: '/computers',
          search: { project: id, ...(studio ? { studio, tab: 'agent' as const } : {}) },
        })
      }
    />
  )
}
