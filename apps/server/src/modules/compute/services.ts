import { asClass } from 'awilix'
import { CloudUsageService } from './services/cloud-usage.service'
import { ModelProxyService } from './services/model-proxy.service'

export function computeServices() {
  return {
    cloudUsageService: asClass(CloudUsageService).singleton(),
    modelProxyService: asClass(ModelProxyService).singleton(),
  }
}
