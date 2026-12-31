# Notification center

Hub and Studio share a notification center for each Ninoid account. It covers project replies and mentions, community activity, direct messages, friend requests, membership decisions and order updates. Ordinary project chat contributes to channel unread counts only. Reading a notification leaves channel read positions and pending approvals unchanged.

## Account session

Use the signed-in user's first-party session. Browser clients import `ShadowPlatformClient` from `@shadowob/sdk/platform`. For writes, send an exact same-site `Origin` and an `application/json` body. The center does not accept CLI personal access tokens.

| Method and path | Behavior |
| --- | --- |
| GET `/api/v1/notification-center` | Returns `items,nextCursor,unreadCount,watermark` with newest items first |
| GET `/api/v1/notification-center?limit=0` | Fetches only the unread count for a collapsed bell. Omit `cursor` |
| PUT `/api/v1/notification-center/{id}/read` | Send `{}` to mark one notification read. The ID is a notification UUID |
| PUT `/api/v1/notification-center/read-all` | Send `{"through":"watermark from the first page"}` to mark visible items through that position |

The default `limit` is 20, with a maximum of 50. Set `unreadOnly=true` to filter the list. Pass `nextCursor` back as `cursor` to load the next page. Restart from the first page after changing the session or filter. The first page provides a `watermark` only when `limit` is positive and unread items exist. Disable the bulk action while the watermark is null. Both writes return `{updated,unreadCount}`. Repeated reads return `updated:0`.

## Opening a target

Each item has `id,source,kind,createdAt,read,actorName,title,preview,target`. Select the destination using `target.type`, then fetch it with the current user's permissions. Discard cached previews when access is revoked.

| Source | Events | Destination |
| --- | --- | --- |
| `project` | `project.mention` and `project.reply` | `project` with `projectId,channelId,messageId` |
| `community` | Follows, likes, comments, replies and ratings | `creator` or `note` with `handle` or `noteId` and an optional `commentId` |
| `account` | Direct messages, mentions and replies | `message` with `channelId,messageId` and nullable `serverId,threadId` |
| `account` | Friend requests and Space or channel membership decisions | `friendRequest`, `serverRequest` or `channelRequest`. Only pending applications can be reviewed |
| `account` | Payment and shipment | `order` with `orderId` |

The [realtime event](./websocket) `notification:changed` has no payload. Refresh the page or badge when this event arrives or the connection resumes. Use `project:changed` separately to refresh project channels.

## TypeScript

```ts
import { ShadowPlatformClient } from '@shadowob/sdk/platform'

const client = new ShadowPlatformClient()
const badge = await client.listNotifications(undefined, { limit: 0 })
const page = await client.listNotifications(undefined, { unreadOnly: true })
if (page.nextCursor) {
  await client.listNotifications(page.nextCursor, { unreadOnly: true })
}

// Call only after the user chooses the corresponding action.
const readOne = (id: string) => client.readNotification(id)
const readAll = () => page.watermark ? client.readNotifications(page.watermark) : undefined
```

## Python

Use a signed-in `ShadowPlatformClient` with a separate session for each user.

```python
badge = client.list_notifications(limit=0)
page = client.list_notifications(unread_only=True)
if page["nextCursor"]:
    client.list_notifications(page["nextCursor"], unread_only=True)

def read_one(item):
    return client.read_notification(item["id"])

def read_all():
    if page["watermark"]:
        return client.read_notifications(page["watermark"])
```

An invalid cursor or watermark returns 400. Reload the first page and let the user decide whether to retry. Missing sessions return 401, invalid origins return 403, unavailable targets return 404 and rate limits return 429.
