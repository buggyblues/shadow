import type { RedisClientType } from 'redis'
import type { VoiceParticipant } from '../voice-participant'

export const STALE_PARTICIPANT_MS = 90_000
export const EMPTY_GRACE_MS = 5 * 60_000

type Command =
  | { action: 'read' }
  | { action: 'join'; participant: VoiceParticipant; muted?: boolean; deafened?: boolean }
  | { action: 'leave'; userId: string; id?: string }
  | { action: 'update'; userId: string; id?: string; changes: Record<string, boolean> }

// One Redis operation owns expiry, device replacement and the returned snapshot.
// Keep the participant hash and metadata compatible with existing deployments.
// A delayed heartbeat must never recreate a displaced or expired participant.
const applyPresence = `
local cmd=cjson.decode(ARGV[1])
local raw=redis.call('HGETALL',KEYS[1])
local active={}
local selected=nil
local matching=0
local joined=0
local removed=0
for index=1,#raw,2 do
  local id=raw[index]
  local ok,entry=pcall(cjson.decode,raw[index+1])
  if not ok or type(entry)~='table' or entry.channelId~=cmd.channelId or entry.id~=id
    or type(entry.userId)~='string' or type(entry.updatedAt)~='string'
    or entry.updatedAt<cmd.cutoff then
    redis.call('HDEL',KEYS[1],id)
    removed=removed+1
  elseif cmd.action=='join' and entry.userId==cmd.participant.userId then
    if id==cmd.participant.id then
      selected=entry
    else
      redis.call('HDEL',KEYS[1],id)
    end
  elseif (cmd.action=='leave' or cmd.action=='update')
    and entry.userId==cmd.userId and (not cmd.id or cmd.id==id) then
    matching=matching+1
    selected=entry
    if cmd.action=='leave' then
      redis.call('HDEL',KEYS[1],id)
      removed=removed+1
    else
      active[id]=entry
    end
  else
    active[id]=entry
  end
end
if cmd.action=='join' then
  local next=cmd.participant
  if selected then
    next.joinedAt=selected.joinedAt
    if cmd.muted==nil then next.isMuted=selected.isMuted or false end
    if cmd.deafened==nil then next.isDeafened=selected.isDeafened or false end
    next.isSpeaking=selected.isSpeaking or false
    next.isScreenSharing=selected.isScreenSharing or false
  else
    joined=1
  end
  selected=next
  active[next.id]=next
  redis.call('HSET',KEYS[1],next.id,cjson.encode(next))
elseif cmd.action=='update' then
  if matching==1 then
    for key,value in pairs(cmd.changes) do selected[key]=value end
    selected.updatedAt=cmd.now
    redis.call('HSET',KEYS[1],selected.id,cjson.encode(selected))
  else
    selected=nil
  end
end
local empty=''
if next(active)==nil then
  local since=tonumber(redis.call('HGET',KEYS[2],'emptySince'))
  if not since and removed>0 then since=cmd.time end
  if since and cmd.time-since<=cmd.grace then
    empty=tostring(since)
    redis.call('HSET',KEYS[2],'emptySince',empty)
  else
    redis.call('DEL',KEYS[2])
  end
else
  redis.call('HSET',KEYS[2],'agoraChannelName',cmd.name)
  redis.call('HDEL',KEYS[2],'emptySince')
end
redis.call('PEXPIRE',KEYS[1],cmd.ttl)
redis.call('PEXPIRE',KEYS[2],cmd.ttl)
local result={joined,empty,selected and cjson.encode(selected) or ''}
for _,entry in pairs(active) do table.insert(result,cjson.encode(entry)) end
return result`

export async function applyVoiceCommand(
  redis: RedisClientType,
  channelId: string,
  name: string,
  command: Command,
) {
  const time = Date.now()
  const result = await redis
    .eval(applyPresence, {
      keys: [`voice:channel:${channelId}:participants`, `voice:channel:${channelId}:meta`],
      arguments: [
        JSON.stringify({
          ...command,
          channelId,
          name,
          time,
          now: new Date(time).toISOString(),
          cutoff: new Date(time - STALE_PARTICIPANT_MS).toISOString(),
          grace: EMPTY_GRACE_MS,
          ttl: STALE_PARTICIPANT_MS + EMPTY_GRACE_MS,
        }),
      ],
    })
    .catch(() => {
      throw Object.assign(new Error('Shared voice presence is unavailable'), {
        status: 503,
        code: 'VOICE_PRESENCE_UNAVAILABLE',
      })
    })
  if (!Array.isArray(result) || result.length < 3) throw Error('Invalid voice state')
  const participant = (value: unknown) => {
    if (typeof value !== 'string') throw Error('Invalid voice participant')
    return JSON.parse(value) as VoiceParticipant
  }
  const members = result.slice(3).map(participant)
  return {
    joined: result[0] === 1,
    active: result[2] ? participant(result[2]) : null,
    session: {
      channelId,
      agoraChannelName: name,
      participants: new Map(members.map((p) => [p.id, p])),
      emptySince: result[1] ? Number(result[1]) : null,
    },
  }
}
