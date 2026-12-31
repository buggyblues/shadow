import { io } from 'socket.io-client'
import {
  type ConversationListener,
  closeConversationWatches,
  watchConversation,
} from './account/conversations'
import { ACCOUNT_EVENTS } from './business'

export * from './canvas-presence'
export * from './compute'
export * from './platform'
export type {
  ShadowAccessRequest,
  ShadowAccessTicket,
  ShadowAgentHistory,
  ShadowAgentTrigger,
  ShadowAgentTurn,
  ShadowAgentTurnInput,
  ShadowAppDomain,
  ShadowAppLogs,
  ShadowApplicationAccess,
  ShadowApplicationChange,
  ShadowApplicationCreate,
  ShadowApplicationFiles,
  ShadowApplicationGrant,
  ShadowApplicationLaunch,
  ShadowApplicationLogs,
  ShadowApplicationOperation,
  ShadowApplicationQuery,
  ShadowApplicationReceipt,
  ShadowApplicationRelease,
  ShadowAppReceipt,
  ShadowAppRelease,
  ShadowComputerAction,
  ShadowComputerApplication,
  ShadowComputerControl,
  ShadowComputerControlInput,
  ShadowHarnessRelease,
  ShadowHostedApp,
  ShadowHosting,
  ShadowHostingAction,
  ShadowHostingDetail,
  ShadowHostingReceipt,
  ShadowManagedComputer,
  ShadowProjectRoom,
  ShadowProjectTemplate,
  ShadowRuntimeSpec,
  ShadowSandboxArtifact,
  ShadowSandboxFile,
  ShadowSandboxJob,
  ShadowSandboxLogs,
  ShadowSandboxPathChange,
  ShadowSandboxRequest,
  ShadowSandboxRevision,
  ShadowSandboxSnapshot,
  ShadowSandboxUsage,
  ShadowSandboxWorkspace,
  ShadowStudioComputerAccess,
  ShadowStudioComputerBot,
  ShadowTriggerAction,
  ShadowTriggerInput,
  ShadowTriggerReceipt,
  ShadowTriggerResult,
  ShadowWorkstation,
} from './types'

const turnListeners = new Set<() => void>()
export function subscribeProjectTurns(update: () => void) {
  turnListeners.add(update)
  return () => {
    turnListeners.delete(update)
  }
}
let connection: ReturnType<typeof io> | undefined
// Share the established first-party account connection and its revocation lifecycle.
export function subscribeConversation(channelId: string, refresh: ConversationListener) {
  if (!connection)
    throw Error('Start the platform event subscription before watching conversations')
  return watchConversation(connection, channelId, refresh)
}
let watch: { projectId: string; channelId: string; update: (name: string) => void } | undefined
let expiry: ReturnType<typeof setTimeout> | undefined
let previous = 0
function bindWatch() {
  if (connection?.connected)
    connection.emit(
      ACCOUNT_EVENTS.projectWatch,
      watch ? { projectId: watch.projectId, channelId: watch.channelId } : null,
    )
}
export function subscribeProjectTyping(
  projectId: string,
  channelId: string,
  update: (name: string) => void,
) {
  const current = { projectId, channelId, update }
  watch = current
  bindWatch()
  return () => {
    if (current === watch) {
      clearTimeout(expiry)
      watch = undefined
      bindWatch()
    }
  }
}
export function publishProjectTyping(projectId: string, channelId: string) {
  if (
    connection?.connected &&
    watch?.projectId === projectId &&
    watch.channelId === channelId &&
    Date.now() - previous > 1500
  ) {
    previous = Date.now()
    connection.volatile.emit(ACCOUNT_EVENTS.projectTyping, { projectId, channelId })
  }
}
export type PlatformInvalidation = 'connect' | 'notification' | 'project' | 'visible' | 'disconnect'

/** Receive invalidations only. All content is fetched with live permissions. */
export function subscribePlatform(
  refresh: (reason: PlatformInvalidation) => void,
  revoked: () => void,
): () => void {
  const socket = io(window.location.origin, {
    transports: ['websocket'],
    forceNew: true,
    reconnectionDelayMax: 10000,
  })
  connection = socket
  socket.on('connect', bindWatch)
  const syncTurns = () => {
    if (!document.hidden) for (const update of turnListeners) update()
  }
  socket.on('connect', syncTurns)
  socket.on(ACCOUNT_EVENTS.turnChanged, syncTurns)
  document.addEventListener('visibilitychange', syncTurns)
  socket.on(ACCOUNT_EVENTS.projectTyping, ({ projectId, channelId, name }) => {
    const current = watch
    if (
      !current ||
      current.projectId !== projectId ||
      current.channelId !== channelId ||
      document.hidden
    )
      return
    current.update(name)
    clearTimeout(expiry)
    expiry = setTimeout(() => current.update(''), 3500)
  })
  const invalidate = (reason: PlatformInvalidation) => {
    if (document.visibilityState === 'visible') refresh(reason)
  }
  const visible = () => invalidate(socket.connected ? 'visible' : 'disconnect')
  socket.on('connect', () => invalidate('connect'))
  socket.on(ACCOUNT_EVENTS.notificationChanged, () => invalidate('notification'))
  socket.on(ACCOUNT_EVENTS.projectChanged, () => invalidate('project'))
  socket.on(ACCOUNT_EVENTS.sessionRevoked, revoked)
  socket.on('disconnect', () => invalidate('disconnect'))
  document.addEventListener('visibilitychange', visible)
  return () => {
    document.removeEventListener('visibilitychange', visible)
    document.removeEventListener('visibilitychange', syncTurns)
    if (connection === socket) {
      connection = undefined
      clearTimeout(expiry)
      watch?.update('')
    }
    closeConversationWatches(socket)
    socket.removeAllListeners()
    socket.disconnect()
  }
}
