import './lib/i18n'
import { spaceAppPathFromSearch } from '@shadowob/shared'
import { QueryClientProvider } from '@tanstack/react-query'
import {
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
  redirect,
} from '@tanstack/react-router'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { InviteCodeGateProvider } from './components/auth/invite-code-gate'
import { AppLayout } from './components/layout/app-layout'
import { RootLayout } from './components/layout/root-layout'
import { fetchApi } from './lib/api'
import {
  authenticatedRouterPathFromRedirect,
  currentAppRedirect,
  defaultAuthenticatedRouterPath,
} from './lib/auth-redirect'
import {
  ensureAuthenticatedSession,
  hasStoredAuthSession,
  installDesktopCommunityAuthStateListener,
  isAuthSessionUnavailableError,
} from './lib/auth-session'
import { queryClient } from './lib/query-client'
import { spaceDestination } from './lib/space-navigation'
import { AuthModalPage } from './pages/auth-modal'
import { AuthStatusPage } from './pages/auth-status'
import { ChannelView } from './pages/channel-view'
import {
  AssetHomePage,
  PersonalShopPage,
  ProductDetailPage,
  PurchaseOrderDetailPage,
} from './pages/commerce'
import { ComputersPage } from './pages/computers'
import { ContractDetailPage } from './pages/contract-detail'
import { CreateListingPage } from './pages/create-listing'
import { CreateSpacePage } from './pages/create-space'
import { DiscoverPage } from './pages/discover'
import { DirectChatPage } from './pages/dm-chat'
import { InvitePage } from './pages/invite'
import { LoginPage } from './pages/login'
import { MarketplaceDetailPage } from './pages/marketplace-detail'
import { OAuthAuthorizePage } from './pages/oauth-authorize'
import { OAuthCallbackPage } from './pages/oauth-callback'
import { RegisterPage } from './pages/register'
import { ResetPasswordPage } from './pages/reset-password'
import { ServerLayout } from './pages/server'
import { ServerIndexView } from './pages/server-index-view'
import { ServerMembersPageRoute } from './pages/server-members'
import { SettingsPage } from './pages/settings'
import { ShopPageRoute } from './pages/shop'
import { ShopAdminPageRoute } from './pages/shop-admin'
import { ShopTagPage } from './pages/shop-tag'
import { SpaceAppDirectoryDetailPage } from './pages/space-app-directory-detail'
import { SpaceAppSharePage } from './pages/space-apps'
import { UserProfilePage } from './pages/user-profile'
import { WorkspacePageRoute } from './pages/workspace'
import './styles/globals.css'

installDesktopCommunityAuthStateListener()

// Routes
const rootRoute = createRootRoute({
  component: RootLayout,
})

async function requireAuthenticatedRoute() {
  const user = await ensureAuthenticatedSession().catch((error) => {
    if (isAuthSessionUnavailableError(error) && hasStoredAuthSession()) return null
    throw error
  })
  if (!user && hasStoredAuthSession()) return
  if (!user) {
    throw redirect({
      to: '/login',
      search: { redirect: currentAppRedirect() },
    })
  }
}

async function redirectIfAuthenticatedRoute() {
  const user = await ensureAuthenticatedSession().catch((error) => {
    if (isAuthSessionUnavailableError(error) && hasStoredAuthSession()) {
      return { unavailable: true }
    }
    throw error
  })
  if (user) {
    const redirectTo = new URLSearchParams(window.location.search).get('redirect')
    const routerRedirect = authenticatedRouterPathFromRedirect(redirectTo)
    throw redirect({ to: routerRedirect })
  }
}

function marketplaceSearch(search: Record<string, unknown>) {
  const section = search.section
  return {
    section:
      section === 'myRented' || section === 'myListings' || section === 'outContracts'
        ? section
        : undefined,
    q: (search.q as string) || undefined,
    device: (search.device as string) || undefined,
    os: (search.os as string) || undefined,
    sort: (search.sort as string) || undefined,
  }
}

function marketplaceDetailSearch(search: Record<string, unknown>) {
  return {
    from: search.from === 'discover' ? 'discover' : undefined,
  }
}

function spaceAppRouteSearch(search: Record<string, unknown>) {
  return {
    appPath: spaceAppPathFromSearch(search) ?? undefined,
    copilot: typeof search.copilot === 'string' ? search.copilot : undefined,
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SERVER_ROUTE_STALE_MS = 5 * 60 * 1000
const SERVER_ROUTE_GC_MS = 30 * 60 * 1000
const LAST_SPACE_STORAGE_KEY = 'shadow:last-im-space'

type ServerRouteSummary = {
  id: string
  slug?: string | null
}

type SpaceRouteServerEntry = {
  server: ServerRouteSummary
}

type SpaceLinkSearch = {
  app?: string
  appPath?: string
  builtin?: string
  channel?: string
  dm?: string
  server?: string
}

type ServerRouteBeforeLoadContext = {
  params: {
    serverSlug?: string
  }
  location: {
    pathname: string
    search?: Record<string, unknown>
  }
}

function spaceLinkSearch(search: Record<string, unknown>): SpaceLinkSearch {
  return {
    app: typeof search.app === 'string' ? search.app : undefined,
    appPath: spaceAppPathFromSearch(search) ?? undefined,
    builtin: typeof search.builtin === 'string' ? search.builtin : undefined,
    channel: typeof search.channel === 'string' ? search.channel : undefined,
    dm: typeof search.dm === 'string' ? search.dm : undefined,
    server: typeof search.server === 'string' ? search.server : undefined,
  }
}

function spaceRouteKey(server?: ServerRouteSummary | null) {
  return server?.slug ?? server?.id ?? ''
}

function readLastSpaceRouteKey() {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(LAST_SPACE_STORAGE_KEY)
  } catch {
    return null
  }
}

async function resolvePreferredSpaceRouteKey() {
  const servers = await queryClient.fetchQuery({
    queryKey: ['servers'],
    queryFn: () => fetchApi<SpaceRouteServerEntry[]>('/api/servers'),
    staleTime: SERVER_ROUTE_STALE_MS,
    gcTime: SERVER_ROUTE_GC_MS,
  })
  if (servers.length === 0) return null

  const lastRouteKey = readLastSpaceRouteKey()
  const lastServer = lastRouteKey
    ? servers.find(
        (entry) =>
          entry.server.id === lastRouteKey ||
          entry.server.slug === lastRouteKey ||
          spaceRouteKey(entry.server) === lastRouteKey,
      )
    : null
  return spaceRouteKey(lastServer?.server ?? servers[0]?.server)
}

async function redirectToPreferredSpace(search: SpaceLinkSearch = {}) {
  const routeKey = search.server?.trim() || (await resolvePreferredSpaceRouteKey())
  if (!routeKey) throw redirect({ to: '/settings/dm', replace: true })
  throw redirect({ ...spaceDestination(routeKey, search), replace: true })
}

function serverChildPathFromLocation(pathname: string, serverSlug: string) {
  const encodedSlug = encodeURIComponent(serverSlug)
  const bases = [
    `/app/servers/${serverSlug}`,
    `/servers/${serverSlug}`,
    `/app/servers/${encodedSlug}`,
    `/servers/${encodedSlug}`,
  ]
  const base = bases.find((candidate) => pathname.startsWith(candidate))
  return base ? pathname.slice(base.length) : ''
}

function canonicalServerChildRoute(childPath: string, serverSlug: string) {
  if (childPath.startsWith('/shop/admin')) {
    return {
      to: '/servers/$serverSlug/shop/admin' as const,
      params: { serverSlug },
    }
  }
  if (childPath.startsWith('/shop')) {
    return {
      to: '/servers/$serverSlug/shop' as const,
      params: { serverSlug },
    }
  }
  if (childPath.startsWith('/workspace')) {
    return {
      to: '/servers/$serverSlug/workspace' as const,
      params: { serverSlug },
    }
  }
  if (childPath.startsWith('/members')) {
    return {
      to: '/servers/$serverSlug/members' as const,
      params: { serverSlug },
    }
  }
  const channelMatch = childPath.match(/^\/channels\/([^/?#]+)/u)
  if (channelMatch?.[1]) {
    return {
      to: '/servers/$serverSlug/channels/$channelId' as const,
      params: { serverSlug, channelId: decodeURIComponent(channelMatch[1]) },
    }
  }
  const appMatch = childPath.match(/^\/space-apps\/([^/?#]+)/u)
  if (appMatch?.[1]) {
    return {
      to: '/servers/$serverSlug/space-apps/$appKey' as const,
      params: { serverSlug, appKey: decodeURIComponent(appMatch[1]) },
    }
  }
  if (childPath.startsWith('/space-apps')) {
    return {
      to: '/servers/$serverSlug/space-apps' as const,
      params: { serverSlug },
    }
  }
  return {
    to: '/servers/$serverSlug' as const,
    params: { serverSlug },
  }
}

function EmptyRoute() {
  return null
}

async function canonicalizeServerRoute({ params, location }: ServerRouteBeforeLoadContext) {
  const serverSlug = params.serverSlug
  if (!serverSlug || !UUID_RE.test(serverSlug)) return
  const server = await queryClient.fetchQuery({
    queryKey: ['server', serverSlug],
    queryFn: () => fetchApi<ServerRouteSummary>(`/api/servers/${encodeURIComponent(serverSlug)}`),
    staleTime: SERVER_ROUTE_STALE_MS,
    gcTime: SERVER_ROUTE_GC_MS,
  })
  if (!server.slug || server.slug === serverSlug) return

  const childPath = serverChildPathFromLocation(location.pathname, serverSlug)
  const target = canonicalServerChildRoute(childPath, server.slug)
  throw redirect({
    ...target,
    search: location.search,
  })
}

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: () => null,
  beforeLoad: async () => {
    const user = await ensureAuthenticatedSession().catch((error) => {
      if (isAuthSessionUnavailableError(error) && hasStoredAuthSession()) {
        return { unavailable: true }
      }
      throw error
    })
    if (user) {
      throw redirect({ to: defaultAuthenticatedRouterPath() })
    }
    throw redirect({ to: '/login' })
  },
})

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/login',
  component: LoginPage,
  beforeLoad: redirectIfAuthenticatedRoute,
})

const authModalRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/modal',
  component: AuthModalPage,
  validateSearch: (search: Record<string, unknown>) => ({
    redirect: typeof search.redirect === 'string' ? search.redirect : undefined,
    origin: typeof search.origin === 'string' ? search.origin : undefined,
    lang: typeof search.lang === 'string' ? search.lang : undefined,
  }),
})

const authStatusRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/auth/status',
  component: AuthStatusPage,
  validateSearch: (search: Record<string, unknown>) => ({
    origin: typeof search.origin === 'string' ? search.origin : undefined,
  }),
})

const registerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/register',
  component: RegisterPage,
  beforeLoad: redirectIfAuthenticatedRoute,
})

const resetPasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/reset-password',
  component: ResetPasswordPage,
})

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/invite/$code',
  component: InvitePage,
})

const oauthCallbackRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/oauth-callback',
  component: OAuthCallbackPage,
})

const oauthAuthorizeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/oauth/authorize',
  component: OAuthAuthorizePage,
  beforeLoad: requireAuthenticatedRoute,
})

const spaceAppShareRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/share/space-app/$serverSlug/$appKey',
  component: SpaceAppSharePage,
  beforeLoad: requireAuthenticatedRoute,
  validateSearch: spaceAppRouteSearch,
})

// Authenticated layout route (pathless — basepath '/app' provides the URL prefix)
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: 'authenticated',
  component: AppLayout,
  beforeLoad: requireAuthenticatedRoute,
})

const computersRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/computers',
  validateSearch: (
    s: Record<string, unknown>,
  ): { project?: string; tab?: 'agent'; studio?: string } => ({
    ...(typeof s.application === 'string' && /^[0-9a-f]{64}$/.test(s.application)
      ? { studio: s.application }
      : typeof s.studio === 'string' && /^[0-9a-f]{64}$/.test(s.studio)
      ? { studio: s.studio }
      : {}),
    ...(typeof s.project === 'string' ? { project: s.project } : {}),
    ...(s.tab === 'agent' ? { tab: 'agent' as const } : {}),
  }),
  component: () => <ComputersPage />,
})

const legacySpaceLink = createRoute({
  getParentRoute: () => appRoute,
  path: '/spaces/$serverIdOrSlug',
  beforeLoad: ({ params, search }) => {
    throw redirect({ ...spaceDestination(params.serverIdOrSlug, search), replace: true })
  },
  validateSearch: spaceLinkSearch,
  component: EmptyRoute,
})

const createSpaceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/create-space',
  component: CreateSpacePage,
})

const spaceFallbackRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/space',
  validateSearch: spaceLinkSearch,
  beforeLoad: ({ search }) => redirectToPreferredSpace(search as SpaceLinkSearch),
  component: EmptyRoute,
})

const spacesFallbackRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/spaces',
  validateSearch: spaceLinkSearch,
  beforeLoad: ({ search }) => redirectToPreferredSpace(search as SpaceLinkSearch),
  component: EmptyRoute,
})

const legacyDesktopLink = createRoute({
  getParentRoute: () => appRoute,
  path: '/os',
  validateSearch: spaceLinkSearch,
  beforeLoad: ({ search }) => redirectToPreferredSpace(search as SpaceLinkSearch),
  component: EmptyRoute,
})

// --- Server layout with nested child routes ---
const serverLayoutRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/servers/$serverSlug',
  beforeLoad: canonicalizeServerRoute,
  component: ServerLayout,
})

const serverIndexRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/',
  component: ServerIndexView,
})

const channelRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/channels/$channelId',
  component: ChannelView,
})

const serverShopRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/shop',
  component: ShopPageRoute,
  validateSearch: (search: Record<string, unknown>) => ({
    product: typeof search.product === 'string' ? search.product : undefined,
  }),
})

const serverShopAdminRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/shop/admin',
  component: ShopAdminPageRoute,
})

const serverWorkspaceRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/workspace',
  component: WorkspacePageRoute,
})

const serverMembersRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/members',
  component: ServerMembersPageRoute,
})

const spaceAppsRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/space-apps',
  component: EmptyRoute,
  validateSearch: spaceAppRouteSearch,
})

const spaceAppDetailRoute = createRoute({
  getParentRoute: () => serverLayoutRoute,
  path: '/space-apps/$appKey',
  component: EmptyRoute,
  validateSearch: spaceAppRouteSearch,
})

function settingsSearch(search: Record<string, unknown>) {
  return {
    request: typeof search.request === 'string' ? search.request : undefined,
    focus: typeof search.focus === 'string' ? search.focus : undefined,
    dm: typeof search.dm === 'string' ? search.dm : undefined,
    tab: typeof search.tab === 'string' ? search.tab : undefined,
  }
}

const settingsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings',
  beforeLoad: ({ search }: { search: Record<string, unknown> }) => {
    const legacyTab = search.tab as string | undefined
    if (legacyTab && ['developer', 'profile', 'account', 'appearance'].includes(legacyTab)) {
      throw redirect({ to: '/settings/buddy', search: { tab: legacyTab } })
    }
    throw redirect({ to: '/settings/buddy' })
  },
  component: SettingsPage,
  validateSearch: settingsSearch,
})

const settingsSubRoutes = [
  { path: '/settings/quickstart' },
  { path: '/settings/profile' },
  { path: '/settings/account' },
  { path: '/settings/invite' },
  { path: '/settings/tasks' },
  { path: '/settings/wallet' },
  { path: '/settings/entitlements' },
  { path: '/settings/wallet/entitlements' },
  { path: '/settings/wallet/assets' },
  { path: '/settings/wallet/settlements' },
  { path: '/settings/wallet/actions' },
  { path: '/settings/shop' },
  { path: '/settings/shop/orders' },
  { path: '/settings/appearance' },
  { path: '/settings/friends' },
].map(({ path }) =>
  createRoute({
    getParentRoute: () => appRoute,
    path: path as '/settings/quickstart',
    component: SettingsPage,
    validateSearch: settingsSearch,
  }),
)

const settingsDmRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/dm',
  component: SettingsPage,
  validateSearch: settingsSearch,
})

// Buddy settings aliases as first-class routes (to keep state in pathname)
const settingsBuddyRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/buddy',
  component: SettingsPage,
  validateSearch: settingsSearch,
})

const settingsBuddyMarketRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/buddy/market',
  component: SettingsPage,
  validateSearch: marketplaceSearch,
})

const buddyContactsAlias = createRoute({
  getParentRoute: () => appRoute,
  path: '/buddies',
  beforeLoad: () => {
    throw redirect({ to: '/settings/buddy' })
  },
  component: () => null,
})

const discoverRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/discover',
  component: DiscoverPage,
})

const discoverBrowseRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/discover/browse',
  component: DiscoverPage,
})

const discoverExploreRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/discover/explore',
  component: DiscoverPage,
})

const discoverMarketRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/discover/market',
  component: DiscoverPage,
})

const discoverAppsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/discover/space-apps',
  component: DiscoverPage,
})

const discoverAppDetailRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/discover/space-apps/$appKey',
  component: SpaceAppDirectoryDetailPage,
})

const marketplaceRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/marketplace',
  validateSearch: marketplaceSearch,
  beforeLoad: ({ search }) => {
    throw redirect({
      to: '/settings/buddy/market',
      search,
    })
  },
  component: () => null,
})

const marketplaceDetailRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/marketplace/$listingId',
  validateSearch: marketplaceDetailSearch,
  component: MarketplaceDetailPage,
})

const myRentalsRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/marketplace/my-rentals',
  beforeLoad: () => {
    throw redirect({
      to: '/settings/buddy/market',
      search: { section: 'myRented' },
    })
  },
  component: () => null,
})

const contractDetailRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/marketplace/contracts/$contractId',
  component: ContractDetailPage,
})

const createListingRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/marketplace/create',
  component: CreateListingPage,
})

const editListingRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/marketplace/edit/$listingId',
  component: CreateListingPage,
})

const userProfileRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/profile/$userId',
  component: UserProfilePage,
})

const dmChatRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/dm/$dmChannelId',
  component: DirectChatPage,
})

const personalShopRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/shop/me',
  component: PersonalShopPage,
  validateSearch: (search: Record<string, unknown>) => ({
    view: (search.view as string) || undefined,
  }),
})

const userShopRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/shop/users/$userId',
  component: PersonalShopPage,
  validateSearch: (search: Record<string, unknown>) => ({
    view: (search.view as string) || undefined,
  }),
})

const productDetailRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/shop/products/$productId',
  component: ProductDetailPage,
})

const shopTagRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/shop/tags/$tag',
  component: ShopTagPage,
})

const assetHomeRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/assets/$assetId',
  component: AssetHomePage,
})

const purchaseOrderDetailRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/settings/wallet/orders/$entitlementId',
  component: PurchaseOrderDetailPage,
  validateSearch: (search: Record<string, unknown>) => ({
    by: typeof search.by === 'string' ? search.by : undefined,
    open: search.open,
  }),
})

// Keep bookmarked console links pointed at the current project control surface.
const computerAliases = (
  ['/cloud', '/cloud/$', '/discover/cloud', '/developers/cloud'] as const
).map((path) =>
  createRoute({
    getParentRoute: () => appRoute,
    path,
    beforeLoad: () => {
      throw redirect({ to: '/computers' })
    },
  }),
)

// Router
const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  authModalRoute,
  authStatusRoute,
  registerRoute,
  resetPasswordRoute,
  inviteRoute,
  oauthCallbackRoute,
  oauthAuthorizeRoute,
  spaceAppShareRoute,
  appRoute.addChildren([
    computersRoute,
    createSpaceRoute,
    legacySpaceLink,
    spaceFallbackRoute,
    spacesFallbackRoute,
    legacyDesktopLink,
    serverLayoutRoute.addChildren([
      serverIndexRoute,
      channelRoute,
      serverShopAdminRoute,
      serverShopRoute,
      serverWorkspaceRoute,
      serverMembersRoute,
      spaceAppsRoute,
      spaceAppDetailRoute,
    ]),
    settingsRoute,
    ...settingsSubRoutes,
    settingsBuddyRoute,
    settingsBuddyMarketRoute,
    settingsDmRoute,
    buddyContactsAlias,
    discoverRoute,
    discoverBrowseRoute,
    discoverExploreRoute,
    discoverMarketRoute,
    discoverAppsRoute,
    discoverAppDetailRoute,
    marketplaceRoute,
    myRentalsRoute,
    contractDetailRoute,
    createListingRoute,
    editListingRoute,
    marketplaceDetailRoute,
    userProfileRoute,
    dmChatRoute,
    personalShopRoute,
    userShopRoute,
    productDetailRoute,
    shopTagRoute,
    assetHomeRoute,
    purchaseOrderDetailRoute,
    ...computerAliases,
  ]),
])

const router = createRouter({ routeTree, basepath: '/app' })

// Render
const root = document.getElementById('root')
if (root) {
  const appTree = (
    <QueryClientProvider client={queryClient}>
      <InviteCodeGateProvider>
        <RouterProvider router={router} />
      </InviteCodeGateProvider>
    </QueryClientProvider>
  )
  ReactDOM.createRoot(root).render(<React.StrictMode>{appTree}</React.StrictMode>)
}
