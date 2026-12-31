import type { MediaService } from '../modules/storage/services/media.service'

export const thumbnail =
  /^\/api\/v1\/media\/(media-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/thumbnail$/
export const avatarAlias =
  /^\/api\/avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
export const isPublicAvatar = (value: string | null): value is string =>
  !!value && (thumbnail.test(value) || avatarAlias.test(value))

type AvatarMediaResolver = Pick<MediaService, 'resolveMediaUrl'> &
  Partial<Pick<MediaService, 'resolveAvatarUrl'>>

export function resolveAvatarUrl(
  mediaService: AvatarMediaResolver | undefined,
  avatarUrl: string | null | undefined,
): string | null {
  if (!avatarUrl) return null
  if (mediaService?.resolveAvatarUrl) return mediaService.resolveAvatarUrl(avatarUrl)
  if (mediaService)
    return mediaService.resolveMediaUrl(avatarUrl, 'image/png', { variant: 'avatar' })
  return isPublicAvatar(avatarUrl) ? avatarUrl : null
}

export function withResolvedAvatarUrl<T extends { avatarUrl?: string | null }>(
  mediaService: AvatarMediaResolver | undefined,
  value: T,
): T {
  return {
    ...value,
    avatarUrl: resolveAvatarUrl(mediaService, value.avatarUrl),
  }
}
