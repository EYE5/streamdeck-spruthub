const DEFAULT_PROVIDER = 'homeassistant'
const DEFAULT_SPRUTHUB_PORT = 80
const DEFAULT_SPRUTHUB_PROTOCOL = 'ws'
const DEFAULT_SPRUTHUB_API_PATH = '/api'

export function normalizeGlobalSettings(settings) {
  const raw = settings || {}
  const provider = raw.provider === 'spruthub' ? 'spruthub' : DEFAULT_PROVIDER

  const homeassistant = {
    serverUrl: raw.homeassistant?.serverUrl || raw.serverUrl || '',
    accessToken: raw.homeassistant?.accessToken || raw.accessToken || ''
  }

  const parsedSprutHostAndPort = parseSprutHubHostAndPort(raw.spruthub?.host, raw.spruthub?.port)
  const spruthub = {
    protocol: raw.spruthub?.protocol === 'wss' ? 'wss' : DEFAULT_SPRUTHUB_PROTOCOL,
    host: parsedSprutHostAndPort.host || '',
    port: parsedSprutHostAndPort.port,
    apiPath: normalizeApiPath(raw.spruthub?.apiPath || DEFAULT_SPRUTHUB_API_PATH),
    accessToken: raw.spruthub?.accessToken || raw.spruthub?.token || ''
  }

  return {
    version: 2,
    provider,
    displayConfiguration: raw.displayConfiguration,
    homeassistant,
    spruthub,
    // Keep legacy keys for backward compatibility with older plugin builds.
    serverUrl: homeassistant.serverUrl,
    accessToken: homeassistant.accessToken
  }
}

export function isGlobalSettingsComplete(globalSettings) {
  if (!globalSettings) {
    return false
  }
  return globalSettings.provider === 'spruthub'
    ? isSprutHubSettingsComplete(globalSettings.spruthub)
    : isHomeAssistantSettingsComplete(globalSettings.homeassistant)
}

export function isHomeAssistantSettingsComplete(homeassistant) {
  return Boolean(homeassistant?.serverUrl && homeassistant?.accessToken)
}

export function isSprutHubSettingsComplete(spruthub) {
  return Boolean(spruthub?.host)
}

export function buildSprutHubWebsocketUrl(spruthub) {
  const protocol = spruthub?.protocol === 'wss' ? 'wss' : DEFAULT_SPRUTHUB_PROTOCOL
  const parsed = parseSprutHubHostAndPort(spruthub?.host, spruthub?.port)
  const apiPath = normalizeApiPath(spruthub?.apiPath || DEFAULT_SPRUTHUB_API_PATH)
  const baseUrl = `${protocol}://${parsed.host}${parsed.port ? `:${parsed.port}` : ''}${apiPath}`
  const token = spruthub?.accessToken

  if (!token) {
    return baseUrl
  }

  const query = new URLSearchParams({ token }).toString()
  return `${baseUrl}?${query}`
}

export function createGlobalSettingsPayload(input) {
  return normalizeGlobalSettings(input)
}

function parseSprutHubHostAndPort(hostValue, fallbackPort = DEFAULT_SPRUTHUB_PORT) {
  const parsedFallbackPort = parseInteger(fallbackPort, DEFAULT_SPRUTHUB_PORT)
  const hostRaw = (hostValue || '').trim()

  if (!hostRaw) {
    return {
      host: '',
      port: parsedFallbackPort
    }
  }

  // Accept direct URL inputs (e.g. ws://192.168.0.10:80/api)
  if (/^[a-z]+:\/\//i.test(hostRaw)) {
    try {
      const parsed = new URL(hostRaw)
      return {
        host: parsed.hostname,
        port: parseInteger(parsed.port, parsedFallbackPort)
      }
    } catch (e) {
      // Fallback to plain parsing below.
    }
  }

  const hostWithoutPath = hostRaw.split('/')[0]
  const hostParts = hostWithoutPath.split(':')
  if (hostParts.length > 1 && isInteger(hostParts[hostParts.length - 1])) {
    return {
      host: hostParts.slice(0, hostParts.length - 1).join(':'),
      port: parseInteger(hostParts[hostParts.length - 1], parsedFallbackPort)
    }
  }

  return {
    host: hostWithoutPath,
    port: parsedFallbackPort
  }
}

function normalizeApiPath(apiPath) {
  const path = (apiPath || DEFAULT_SPRUTHUB_API_PATH).trim()
  if (!path) {
    return DEFAULT_SPRUTHUB_API_PATH
  }
  return path.startsWith('/') ? path : `/${path}`
}

function parseInteger(value, fallbackValue) {
  if (isInteger(value)) {
    return Number.parseInt(value, 10)
  }
  return fallbackValue
}

function isInteger(value) {
  return typeof value === 'number'
    ? Number.isInteger(value)
    : typeof value === 'string' && /^\d+$/.test(value)
}
