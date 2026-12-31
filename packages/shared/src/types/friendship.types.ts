export type FriendshipStatus = 'pending' | 'accepted' | 'blocked'

export interface Friendship {
  id: string
  requesterId: string
  addresseeId: string
  status: FriendshipStatus
  createdAt: string
  updatedAt: string
}

export type FriendSource = 'friend' | 'owned_bot' | 'rented_bot'

export interface FriendEntry {
  friendshipId: string
  botId?: string
  botStatus?: 'available' | 'listed' | 'rented_out'
  rentalExpiresAt?: string | null
  /** Where this friend entry comes from */
  source: FriendSource
  user: {
    id: string
    username: string
    displayName: string | null
    avatarUrl: string | null
    status: string
    isBot: boolean
  }
  createdAt: string
}
