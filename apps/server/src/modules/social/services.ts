import { asClass } from 'awilix'
import { InviteUseCase } from './usecases/invite.usecase'
import { ProfileCommentUseCase } from './usecases/profile-comment.usecase'
import { FriendshipDao } from './data/friendship.dao'
import { InviteCodeDao } from './data/invite-code.dao'
import { ProfileCommentDao } from './data/profile-comment.dao'
import { FriendshipService } from './services/friendship.service'

export function socialServices() {
  return {
    inviteUseCase: asClass(InviteUseCase).singleton(),
    profileCommentUseCase: asClass(ProfileCommentUseCase).singleton(),
    friendshipDao: asClass(FriendshipDao).singleton(),
    inviteCodeDao: asClass(InviteCodeDao).singleton(),
    profileCommentDao: asClass(ProfileCommentDao).singleton(),
    friendshipService: asClass(FriendshipService).singleton(),
  }
}
