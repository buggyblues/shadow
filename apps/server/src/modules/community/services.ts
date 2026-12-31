import { asClass } from 'awilix'
import { ServerUseCase } from './usecases/server.usecase'
import { ServerDao } from './data/server.dao'
import { ServerJoinRequestDao } from './data/server-join-request.dao'
import { ContentFeedDao } from './data/content-feed.dao'
import { ServerService } from './services/server.service'
import { SearchService } from './services/search.service'
import { AssetCatalogService } from './services/asset-catalog.service'
import { CommunityAssetService } from './services/community-asset.service'
import { ContentFeedService } from './services/content-feed.service'

export function communityServices() {
  return {
    serverUseCase: asClass(ServerUseCase).singleton(),
    serverDao: asClass(ServerDao).singleton(),
    serverJoinRequestDao: asClass(ServerJoinRequestDao).singleton(),
    contentFeedDao: asClass(ContentFeedDao).singleton(),
    serverService: asClass(ServerService).singleton(),
    searchService: asClass(SearchService).singleton(),
    assetCatalogService: asClass(AssetCatalogService).singleton(),
    communityAssetService: asClass(CommunityAssetService).singleton(),
    contentFeedService: asClass(ContentFeedService).singleton(),
  }
}
