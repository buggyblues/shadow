import './styles/globals.css'
import './lib/i18n'
import {
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { ConfirmDialogProvider } from './components/confirm-dialog'
import { DashboardPage } from './pages/dashboard'

/* ── Routes ──────────────────────────────────────────── */

const rootRoute = createRootRoute({
  component: () => (
    <>
      <Outlet />
      <ConfirmDialogProvider />
    </>
  ),
})

const dashboardRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: DashboardPage,
})

// The dashboard owns all admin views.
const redirectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/$',
  component: () => {
    window.location.replace('/')
    return null
  },
})

const routeTree = rootRoute.addChildren([dashboardRoute, redirectRoute])

const router = createRouter({ routeTree })

/* ── Mount ───────────────────────────────────────────── */

const root = document.getElementById('root')
if (root) {
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <RouterProvider router={router} />
    </React.StrictMode>,
  )
}
