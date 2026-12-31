import { type SQL, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AppContainer } from '../../../bootstrap/services'
import { resolveAvatarUrl } from '../../../lib/avatar-url'
import { visibleChannelTopic } from '../../messaging/channel-visibility'

export const directoryQuery = z.object({
  type: z.enum(['all', 'servers', 'channels', 'rentals']).default('all'),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(2147483647)
    .default(20)
    .transform((n) => Math.min(n, 50)),
  offset: z.coerce.number().int().min(0).max(1000000).default(0),
  q: z.string().trim().max(160).optional(),
})
interface Row {
  id: string
  type: 'server' | 'channel' | 'rental'
  heatScore: number
  data: Record<string, unknown> & {
    iconUrl?: string | null
    bannerUrl?: string | null
    server?: { iconUrl?: string | null }
  }
}

// Public search and recommendations share an allow-list. Membership and
// conversations stay in the IM service. Rentals advertise available listings
// without access to any participant, lease receipt or machine credentials.
export async function directory(
  container: AppContainer,
  input: z.infer<typeof directoryQuery>,
  search = false,
) {
  const { q, type, limit, offset } = input
  if (search && (!q || q.length < 2)) return { items: [], total: 0, hasMore: false }
  const sources: SQL[] = []
  const match = (name: SQL) => (q ? sql`and strpos(lower(${name}),lower(${q}))>0` : sql``)
  if (type === 'all' || type === 'servers')
    sources.push(sql`
   select s.id,'server' as kind,count(m.id) as popularity,s.created_at as stamp,
   jsonb_build_object('id',s.id,'name',s.name,'slug',s.slug,'description',s.description,
     'iconUrl',s.icon_url,'bannerUrl',s.banner_url,'memberCount',count(m.id),
     'isPublic',true,'createdAt',s.created_at) as data
   from servers s left join members m on m.server_id=s.id
   where s.is_public ${match(sql`s.name`)} group by s.id`)
  if (type === 'all' || type === 'channels')
    sources.push(sql`
   select c.id,'channel',count(cm.id),c.created_at,
   jsonb_build_object('id',c.id,'name',c.name,'type',c.type,'topic',c.topic,
    'memberCount',count(cm.id),'lastMessage',null,
    'server',jsonb_build_object('id',s.id,'name',s.name,'slug',s.slug,'iconUrl',s.icon_url))
   from channels c join servers s on s.id=c.server_id left join channel_members cm on cm.channel_id=c.id
   where s.is_public and c.kind='server' and not c.is_archived and not c.is_private and ${visibleChannelTopic(sql`c.topic`)}
    and not c.is_shop_support and c.name not like 'space-app:%' ${match(sql`c.name`)}
   group by c.id,s.id`)
  if (type === 'all' || type === 'rentals')
    sources.push(sql`
   select id,'rental',rental_count::bigint*10+view_count,created_at,
   jsonb_build_object('listing',jsonb_build_object(
     'id',id,'title',title,'description',description,'deviceTier',device_tier,'osType',os_type,
     'baseDailyRate',base_daily_rate,'messageFee',message_fee,'depositAmount',deposit_amount,
     'tags',coalesce(tags,'[]'::jsonb)))
   from agent_listings where ${container.resolve('agentListingDao').available()} ${match(sql`title`)}`)
  const [page] = await container.resolve('db').execute<{ items: Row[]; total: number }>(sql`
   with candidates(id,kind,popularity,stamp,data) as (${sql.join(sources, sql` union all `)}),
   scored as (select id,kind,data,
    round(popularity*(1+greatest(0,1-extract(epoch from (statement_timestamp()-stamp))/604800))) as score from candidates),
   page as (select * from scored order by score desc,kind,id limit ${limit} offset ${offset})
   select (select count(*)::int from scored) as total,
    coalesce(jsonb_agg(jsonb_build_object('id',id,'type',kind,'heatScore',score,'data',data)
    order by score desc,kind,id),'[]'::jsonb) as items from page`)
  const items = page?.items ?? []
  const total = page?.total ?? 0
  const media = container.resolve('mediaService')
  for (const { data, type } of items) {
    if (type === 'server') {
      data.iconUrl = resolveAvatarUrl(media, data.iconUrl)
      data.bannerUrl = media.resolveMediaUrl(data.bannerUrl)
    }
    if (data.server) data.server.iconUrl = resolveAvatarUrl(media, data.server.iconUrl)
  }
  return { items, total, hasMore: offset + items.length < total }
}
