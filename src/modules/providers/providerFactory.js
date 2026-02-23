import { Homeassistant } from '@/modules/homeassistant/homeassistant'
import { SprutHub } from '@/modules/spruthub/spruthub'
import { buildSprutHubWebsocketUrl, normalizeGlobalSettings } from '@/modules/common/globalSettings'

export function createProviderClient(globalSettings, onReady, onError, onClose) {
  const normalizedSettings = normalizeGlobalSettings(globalSettings)

  if (normalizedSettings.provider === 'spruthub') {
    return new SprutHub(
      buildSprutHubWebsocketUrl(normalizedSettings.spruthub),
      onReady,
      onError,
      onClose
    )
  }

  return new Homeassistant(
    normalizedSettings.homeassistant.serverUrl,
    normalizedSettings.homeassistant.accessToken,
    onReady,
    onError,
    onClose
  )
}
