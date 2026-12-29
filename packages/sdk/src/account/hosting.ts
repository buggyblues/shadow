import { AccountTransport, base, part } from './transport'
import {
  type ShadowPrivateHome,
  type ShadowPrivateHomeChange,
  type ShadowPrivateHomeReceipt,
  type ShadowNativeHostingTargets,
  type ShadowNativeHostedBotInput,
  type ShadowNativeHostedBot,
  type ShadowNativeReauthorization,
  type ShadowNativeBotState,
  type ShadowNativeBotChange,
  type ShadowNativeBotReceipt,
} from './types'

const nativeHostingTargets = (projectId: string) => {
  if (typeof projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(projectId))
    throw TypeError('Invalid route segment')
  return base + 'studio/projects/' + part(projectId) + '/native/hosting-targets'
}
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
function privateHomeRoute(computer: string) {
  if (typeof computer !== 'string' || !uuid.test(computer)) throw TypeError('Invalid computer')
  return '/api/cloud/computers/' + computer + '/private-home'
}
function nativeBotRoute(project: string, computer: string, bot: string) {
  if (
    typeof project !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,120}$/.test(project) ||
    typeof computer !== 'string' ||
    !uuid.test(computer) ||
    typeof bot !== 'string' ||
    !/^agent-[a-f0-9]{32}$/.test(bot)
  )
    throw TypeError('Invalid Studio Bot placement')
  return '/api/cloud/computers/' + computer + '/studio-bots/' + project + '/' + bot
}

function nativeChange(input: ShadowNativeBotChange) {
  const { intent, generation, action } = input
  const valid = (id: number) => Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_646
  if (typeof intent !== 'string' || !uuid.test(intent) || !valid(generation))
    throw TypeError('Invalid Bot change')
  const extras = action === 'publish' ? ['releaseId'] : action === 'rollback' ? ['revision'] : []
  if (Object.keys(input).some((k) => !['intent', 'generation', 'action', ...extras].includes(k)))
    throw TypeError('Unexpected Bot change field')
  if (
    action === 'publish' &&
    typeof input.releaseId === 'string' &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(input.releaseId)
  )
    return { intent, generation, action, releaseId: input.releaseId }
  if (action === 'rollback' && valid(input.revision))
    return { intent, generation, action, revision: input.revision }
  if (action === 'drain' || action === 'start') return { intent, generation, action }
  throw TypeError('Invalid Bot action')
}
export class HostingMethods extends AccountTransport {
  getPrivateHome(computerId: string, signal?: AbortSignal) {
    return this.api<ShadowPrivateHome>(privateHomeRoute(computerId), 'GET', undefined, signal)
  }
  /** Owner only. Power off first. Forget removes the checkpoint and disables future saves. */
  changePrivateHome(computerId: string, input: ShadowPrivateHomeChange, signal?: AbortSignal) {
    const { generation, action } = input
    if (
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      generation >= 2147483647 ||
      (action !== 'retain' && action !== 'forget') ||
      Object.keys(input).some((k) => k !== 'generation' && k !== 'action')
    )
      throw TypeError('Invalid private home change')
    return this.api<ShadowPrivateHomeReceipt>(
      privateHomeRoute(computerId),
      'PUT',
      { generation, action },
      signal,
    )
  }
  listNativeHostingTargets(projectId: string, signal?: AbortSignal) {
    return this.api<ShadowNativeHostingTargets>(
      nativeHostingTargets(projectId),
      'GET',
      undefined,
      signal,
    )
  }
  /** Reuse the same intent and target revision when retrying a creation. */
  createNativeHostedBot(
    projectId: string,
    input: ShadowNativeHostedBotInput,
    signal?: AbortSignal,
  ) {
    const { intent, bot, computerId, revision, computerAccess, profile } = input
    if (typeof profile !== 'string' || !/^[a-f0-9]{64}$/.test(profile))
      throw TypeError('Invalid hosting profile')
    if (
      typeof intent !== 'string' ||
      !uuid.test(intent) ||
      typeof computerId !== 'string' ||
      !uuid.test(computerId)
    )
      throw TypeError('Expected UUIDs for intent and computerId')
    if (!Number.isInteger(revision) || revision < 1 || revision > 2_147_483_647)
      throw TypeError('Invalid target revision')
    if (
      computerAccess !== undefined &&
      computerAccess !== 'isolated' &&
      computerAccess !== 'workspace' &&
      computerAccess !== 'desktop'
    )
      throw TypeError('Invalid computer access mode')
    if (
      typeof bot?.name !== 'string' ||
      !bot.name.trim() ||
      bot.name.length > 50 ||
      typeof bot.body !== 'string' ||
      !bot.body.trim()
    )
      throw TypeError('Expected a Bot name and body')
    return this.api<ShadowNativeHostedBot>(
      nativeHostingTargets(projectId),
      'POST',
      {
        intent,
        bot: { name: bot.name, body: bot.body },
        computerId,
        revision,
        computerAccess,
        profile,
      },
      signal,
    )
  }
  /** Reconnect a stopped Bot to a matching grant. Starting it is a separate decision. */
  reauthorizeNativeBot(
    projectId: string,
    input: ShadowNativeReauthorization,
    signal?: AbortSignal,
  ) {
    const { botId, computerId, generation, intent, profile } = input
    nativeBotRoute(projectId, computerId, botId)
    if (
      typeof intent !== 'string' ||
      !uuid.test(intent) ||
      typeof profile !== 'string' ||
      !/^[a-f0-9]{64}$/.test(profile) ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      generation > 2_147_483_646 ||
      Object.keys(input).some(
        (k) => !['intent', 'computerId', 'botId', 'generation', 'profile'].includes(k),
      )
    ) {
      throw TypeError('Invalid model reauthorization')
    }
    return this.api<ShadowNativeHostedBot>(
      nativeHostingTargets(projectId),
      'PUT',
      { intent, computerId, botId, generation, profile },
      signal,
    )
  }
  getNativeHostedBot(projectId: string, computerId: string, botId: string, signal?: AbortSignal) {
    return this.api<ShadowNativeBotState>(
      nativeBotRoute(projectId, computerId, botId),
      'GET',
      undefined,
      signal,
    )
  }
  /** Drain, wait for canStart, then submit the desired revision with a fresh intent. */
  changeNativeHostedBot(
    projectId: string,
    computerId: string,
    botId: string,
    input: ShadowNativeBotChange,
    signal?: AbortSignal,
  ) {
    return this.api<ShadowNativeBotReceipt>(
      nativeBotRoute(projectId, computerId, botId),
      'POST',
      nativeChange(input),
      signal,
    )
  }
}
