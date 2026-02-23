const SPRUT_SERVICE_DEFINITIONS = {
  characteristic: {
    update: {
      name: 'Update characteristic value',
      description: 'Set characteristic value (e.g. light on/off or brightness).',
      fields: {
        value: {
          name: 'Value',
          description:
            'Target value. Examples: true/false, number, text. If omitted for boolean values, current value is toggled.',
          required: false,
          example: true,
          selector: {
            text: null
          }
        },
        control: {
          name: 'Control payload',
          description:
            'Optional raw control object for advanced use. If provided, it overrides the auto-generated value payload.',
          required: false,
          example: '{"value":{"boolValue":true}}',
          selector: {
            text: null
          }
        }
      },
      target: {
        entity: {}
      }
    },
    toggle: {
      name: 'Toggle characteristic',
      description: 'Toggle boolean characteristic value.',
      fields: {},
      target: {
        entity: {}
      }
    }
  }
}

export class SprutHub {
  constructor(websocketUrl, onReady, onError, onClose) {
    this.requests = new Map()
    this.requestIdSequence = 1
    this.eventSubscribers = new Set()
    this.websocketUrl = websocketUrl
    this.onReady = onReady
    this.onError = onError

    this.characteristicByEntityId = new Map()
    this.characteristicByKey = new Map()
    this.entityIdByCharacteristicKey = new Map()
    this.stateByEntityId = new Map()
    this.lastFullSync = null
    this.eventsRegistered = false

    this.websocket = new WebSocket(websocketUrl)
    this.websocket.onopen = () => {
      if (this.onReady) {
        this.onReady()
      }
    }
    this.websocket.onmessage = (evt) => this.handleMessage(evt)
    this.websocket.onerror = () => {
      if (this.onError) {
        this.onError('Failed to connect to ' + websocketUrl)
      }
    }
    this.websocket.onclose = onClose
  }

  close() {
    this.websocket.onclose = null
    if (this.websocket && this.websocket.readyState === WebSocket.OPEN) {
      this.websocket.close()
    }
  }

  handleMessage(messageEvent) {
    let messageData
    try {
      messageData = JSON.parse(messageEvent.data)
    } catch (e) {
      console.log(`Ignoring invalid Sprut.Hub message: ${messageEvent.data}`)
      return
    }

    if (messageData.id !== undefined) {
      if (this.requests.has(messageData.id)) {
        const request = this.requests.get(messageData.id)
        this.requests.delete(messageData.id)
        if (messageData.error) {
          request.reject(messageData.error)
        } else {
          request.resolve(messageData.result)
        }
      }
      return
    }

    const eventMessage = this.extractEventMessage(messageData)
    if (!eventMessage || eventMessage.eventName !== 'characteristic.update') {
      return
    }

    const states = this.normalizeStates(eventMessage.payload)
    states.forEach((state) => {
      this.eventSubscribers.forEach((subscriber) =>
        subscriber({
          data: {
            new_state: state
          }
        })
      )
    })
  }

  getStatesDebounced(callback) {
    if (!this.lastFullSync || Date.now() - this.lastFullSync > 2000) {
      this.lastFullSync = Date.now()
      this.getStates(callback)
    }
  }

  getStates(callback) {
    this.sendCommand('characteristic.search', {})
      .then((result) => {
        const states = this.normalizeStates(result)
        callback(states)
      })
      .catch((error) => {
        if (this.onError) {
          this.onError('Sprut.Hub get states failed: ' + this.stringifyError(error))
        }
      })
  }

  getServices(callback) {
    callback(SPRUT_SERVICE_DEFINITIONS)
  }

  subscribeEvents(callback) {
    this.eventSubscribers.add(callback)

    if (this.eventsRegistered) {
      return
    }

    this.registerCharacteristicUpdateEvents().catch((error) => {
      if (this.onError) {
        this.onError('Sprut.Hub event subscription failed: ' + this.stringifyError(error))
      }
    })
  }

  async registerCharacteristicUpdateEvents() {
    try {
      await this.sendCommand('event.register', { event: 'characteristic.update' })
      this.eventsRegistered = true
      return
    } catch (e) {
      // Try an alternative parameter naming used in some implementations.
    }

    await this.sendCommand('event.register', { name: 'characteristic.update' })
    this.eventsRegistered = true
  }

  callService(service, domain, entity_id = null, serviceData = null, callback = null) {
    if (domain !== 'characteristic') {
      if (this.onError) {
        this.onError(`Unsupported Sprut.Hub service domain: ${domain}`)
      }
      return
    }

    if (!entity_id || !this.characteristicByEntityId.has(entity_id)) {
      if (this.onError) {
        this.onError(`Missing or unknown Sprut.Hub entity: ${entity_id}`)
      }
      return
    }

    const characteristic = this.characteristicByEntityId.get(entity_id)
    const data = serviceData && typeof serviceData === 'object' ? { ...serviceData } : {}

    let requestedValue
    if (Object.prototype.hasOwnProperty.call(data, 'value')) {
      requestedValue = data.value
      delete data.value
    }

    let controlPayload = data.control
    delete data.control

    if (!controlPayload) {
      if (service === 'toggle') {
        requestedValue = !this.isActiveValue(characteristic.value)
      } else if (requestedValue === undefined && characteristic.value !== undefined) {
        // If no explicit value is provided, toggle booleans and keep the previous value for other types.
        requestedValue =
          typeof characteristic.value === 'boolean'
            ? !characteristic.value
            : characteristic.value
      }

      controlPayload = {
        value: this.wrapTypedValue(requestedValue, characteristic.raw)
      }
    }

    const updateParameters = {
      ...data,
      ...this.createCharacteristicIdentifierPayload(characteristic),
      control: controlPayload
    }

    this.sendCommand('characteristic.update', updateParameters)
      .then((result) => {
        if (requestedValue !== undefined) {
          this.updateLocalCharacteristicValue(characteristic, requestedValue)
        }

        if (callback) {
          callback(result)
        }
      })
      .catch((error) => {
        if (this.onError) {
          this.onError('Sprut.Hub service call failed: ' + this.stringifyError(error))
        }
      })
  }

  updateLocalCharacteristicValue(characteristic, nextValue) {
    const updatedCharacteristic = {
      ...characteristic,
      value: nextValue,
      raw: {
        ...(characteristic.raw || {}),
        value: nextValue
      }
    }

    this.characteristicByEntityId.set(characteristic.entityId, updatedCharacteristic)
    if (updatedCharacteristic.key) {
      this.characteristicByKey.set(updatedCharacteristic.key, updatedCharacteristic)
    }

    const state = this.convertCharacteristicToState(updatedCharacteristic.raw)
    if (state) {
      this.stateByEntityId.set(state.entity_id, state)
    }
  }

  createCharacteristicIdentifierPayload(characteristic) {
    const payload = {}

    if (characteristic.ids.aId !== undefined && characteristic.ids.aId !== null) {
      payload.aId = characteristic.ids.aId
    }
    if (characteristic.ids.sId !== undefined && characteristic.ids.sId !== null) {
      payload.sId = characteristic.ids.sId
    }
    if (characteristic.ids.cId !== undefined && characteristic.ids.cId !== null) {
      payload.cId = characteristic.ids.cId
    }
    if (Object.keys(payload).length === 0 && characteristic.ids.id !== undefined) {
      payload.id = characteristic.ids.id
    }

    return payload
  }

  wrapTypedValue(value, characteristic) {
    if (value === undefined || value === null) {
      return { stringValue: '' }
    }

    const expectedType = String(characteristic?.type || characteristic?.format || '').toLowerCase()
    if (typeof value === 'boolean') {
      return { boolValue: value }
    }
    if (typeof value === 'number') {
      if (expectedType.includes('float') || expectedType.includes('double')) {
        return { doubleValue: value }
      }
      return Number.isInteger(value) ? { intValue: value } : { doubleValue: value }
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed === 'true' || trimmed === 'false') {
        return { boolValue: trimmed === 'true' }
      }
      if (/^-?\d+$/.test(trimmed)) {
        return { intValue: Number.parseInt(trimmed, 10) }
      }
      if (/^-?\d+\.\d+$/.test(trimmed)) {
        return { doubleValue: Number.parseFloat(trimmed) }
      }
      return { stringValue: value }
    }
    return { stringValue: JSON.stringify(value) }
  }

  sendCommand(method, params) {
    const commandId = this.nextRequestId()
    const payload = {
      jsonrpc: '2.0',
      id: commandId,
      method
    }

    if (params && Object.keys(params).length > 0) {
      payload.params = params
    }

    return new Promise((resolve, reject) => {
      this.requests.set(commandId, { resolve, reject })

      try {
        this.websocket.send(JSON.stringify(payload))
      } catch (e) {
        this.requests.delete(commandId)
        reject(e)
      }
    })
  }

  nextRequestId() {
    this.requestIdSequence = this.requestIdSequence + 1
    return this.requestIdSequence
  }

  normalizeStates(rawPayload) {
    const collectedCharacteristics = this.collectCharacteristicCandidates(rawPayload)
    const states = []
    const seenEntityIds = new Set()

    collectedCharacteristics.forEach((candidate) => {
      const state = this.convertCharacteristicToState(candidate)
      if (state && !seenEntityIds.has(state.entity_id)) {
        seenEntityIds.add(state.entity_id)
        states.push(state)
      }
    })

    return states
  }

  collectCharacteristicCandidates(rawPayload) {
    const candidates = []
    const visited = new WeakSet()

    const walk = (node) => {
      if (!node || typeof node !== 'object') {
        return
      }
      if (visited.has(node)) {
        return
      }
      visited.add(node)

      if (Array.isArray(node)) {
        node.forEach((item) => walk(item))
        return
      }

      if (this.looksLikeCharacteristic(node)) {
        candidates.push(node)
      }

      Object.values(node).forEach((value) => walk(value))
    }

    walk(rawPayload)
    return candidates
  }

  looksLikeCharacteristic(candidate) {
    const ids = this.extractCharacteristicIds(candidate)
    const hasAnyIdentifier =
      ids.aId !== undefined || ids.sId !== undefined || ids.cId !== undefined || ids.id !== undefined
    if (!hasAnyIdentifier) {
      return false
    }

    const hasValue =
      Object.prototype.hasOwnProperty.call(candidate, 'value') ||
      Object.prototype.hasOwnProperty.call(candidate, 'control') ||
      Object.prototype.hasOwnProperty.call(candidate, 'state')
    const hasMetadata =
      typeof candidate.name === 'string' ||
      typeof candidate.title === 'string' ||
      typeof candidate.type === 'string' ||
      typeof candidate.format === 'string'

    return hasValue || hasMetadata
  }

  convertCharacteristicToState(rawCandidate) {
    const ids = this.extractCharacteristicIds(rawCandidate)
    const characteristicKey = this.resolveCharacteristicKey(ids, rawCandidate)

    if (!characteristicKey) {
      return null
    }

    const existingCharacteristic = this.characteristicByKey.get(characteristicKey)
    const mergedCandidate = {
      ...(existingCharacteristic?.raw || {}),
      ...rawCandidate
    }

    const domain = this.determineDomain(mergedCandidate)
    const readableName = this.determineReadableName(mergedCandidate, characteristicKey)
    const value = this.extractCharacteristicValue(mergedCandidate)
    const unitOfMeasurement = this.determineUnit(mergedCandidate)
    const isWritable = this.isWritable(mergedCandidate)

    let entityId = this.entityIdByCharacteristicKey.get(characteristicKey)
    if (!entityId) {
      entityId = `${domain}.${this.slugify(`${readableName}_${characteristicKey}`)}`
      this.entityIdByCharacteristicKey.set(characteristicKey, entityId)
    }

    const normalizedCharacteristic = {
      entityId,
      key: characteristicKey,
      ids,
      raw: mergedCandidate,
      value
    }

    this.characteristicByEntityId.set(entityId, normalizedCharacteristic)
    this.characteristicByKey.set(characteristicKey, normalizedCharacteristic)

    const state = {
      entity_id: entityId,
      state: this.stringifyStateValue(value),
      attributes: {
        friendly_name: readableName,
        spruthub_characteristic_key: characteristicKey,
        spruthub_writable: isWritable
      },
      last_updated: new Date().toISOString(),
      last_changed: new Date().toISOString()
    }

    if (unitOfMeasurement) {
      state.attributes.unit_of_measurement = unitOfMeasurement
    }
    if (ids.aId !== undefined) {
      state.attributes.spruthub_aId = ids.aId
    }
    if (ids.sId !== undefined) {
      state.attributes.spruthub_sId = ids.sId
    }
    if (ids.cId !== undefined) {
      state.attributes.spruthub_cId = ids.cId
    }
    if (mergedCandidate.type) {
      state.attributes.spruthub_type = String(mergedCandidate.type)
    }

    this.stateByEntityId.set(entityId, state)
    return state
  }

  stringifyStateValue(value) {
    if (value === null || value === undefined) {
      return 'unknown'
    }
    if (typeof value === 'boolean') {
      return value ? 'on' : 'off'
    }
    if (typeof value === 'number') {
      return `${value}`
    }
    if (typeof value === 'string') {
      return value
    }
    try {
      return JSON.stringify(value)
    } catch (e) {
      return `${value}`
    }
  }

  extractCharacteristicIds(candidate) {
    return {
      aId: this.pickFirstDefined(
        candidate.aId,
        candidate.aid,
        candidate.accessoryId,
        candidate.accessory?.aId,
        candidate.accessory?.id,
        candidate.service?.aId,
        candidate.service?.accessoryId
      ),
      sId: this.pickFirstDefined(
        candidate.sId,
        candidate.sid,
        candidate.serviceId,
        candidate.service?.sId,
        candidate.service?.id
      ),
      cId: this.pickFirstDefined(
        candidate.cId,
        candidate.cid,
        candidate.characteristicId,
        candidate.characteristic?.cId,
        candidate.characteristic?.id
      ),
      id: this.pickFirstDefined(candidate.id, candidate.uuid, candidate.characteristic?.uuid)
    }
  }

  resolveCharacteristicKey(ids, candidate) {
    if (ids.aId !== undefined || ids.sId !== undefined || ids.cId !== undefined) {
      return `a:${ids.aId ?? 'x'}_s:${ids.sId ?? 'x'}_c:${ids.cId ?? 'x'}`
    }
    if (ids.id !== undefined) {
      return `id:${ids.id}`
    }

    if (candidate.name || candidate.title) {
      return `name:${this.slugify(candidate.name || candidate.title)}`
    }

    return null
  }

  determineReadableName(candidate, fallback) {
    const roomName = this.pickFirstDefined(
      candidate.room?.name,
      candidate.roomName,
      candidate.location?.name
    )
    const accessoryName = this.pickFirstDefined(
      candidate.accessory?.name,
      candidate.accessoryName,
      candidate.device?.name
    )
    const characteristicName = this.pickFirstDefined(
      candidate.title,
      candidate.name,
      candidate.characteristic?.title,
      candidate.characteristic?.name,
      candidate.type
    )

    const pieces = [roomName, accessoryName, characteristicName]
      .filter((piece) => Boolean(piece))
      .map((piece) => String(piece).trim())
      .filter((piece) => piece.length > 0)

    if (pieces.length > 0) {
      return Array.from(new Set(pieces)).join(' / ')
    }

    return fallback
  }

  determineDomain(candidate) {
    const text = [
      candidate.type,
      candidate.subType,
      candidate.name,
      candidate.title,
      candidate.characteristic?.type,
      candidate.service?.name,
      candidate.accessory?.name
    ]
      .filter((value) => value !== undefined && value !== null)
      .join(' ')
      .toLowerCase()

    if (
      /light|brightness|hue|saturation|dimmer|lamp|color/.test(text) &&
      this.isWritable(candidate)
    ) {
      return 'light'
    }

    if (
      /co2|carbon|humidity|temperature|pressure|voltage|current|power|energy|battery|illuminance|lux|sensor|ppm/.test(
        text
      )
    ) {
      return 'sensor'
    }

    if (this.isWritable(candidate)) {
      return 'switch'
    }

    return 'sensor'
  }

  determineUnit(candidate) {
    return this.pickFirstDefined(
      candidate.unit,
      candidate.unitOfMeasurement,
      candidate.characteristic?.unit,
      candidate.characteristic?.unitOfMeasurement
    )
  }

  extractCharacteristicValue(candidate) {
    if (Object.prototype.hasOwnProperty.call(candidate, 'value')) {
      return this.unwrapTypedValue(candidate.value)
    }
    if (candidate.control && Object.prototype.hasOwnProperty.call(candidate.control, 'value')) {
      return this.unwrapTypedValue(candidate.control.value)
    }
    if (Object.prototype.hasOwnProperty.call(candidate, 'state')) {
      return this.unwrapTypedValue(candidate.state)
    }
    if (candidate.currentValue !== undefined) {
      return this.unwrapTypedValue(candidate.currentValue)
    }
    return undefined
  }

  unwrapTypedValue(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return value
    }

    if (Object.prototype.hasOwnProperty.call(value, 'boolValue')) return value.boolValue
    if (Object.prototype.hasOwnProperty.call(value, 'intValue')) return value.intValue
    if (Object.prototype.hasOwnProperty.call(value, 'doubleValue')) return value.doubleValue
    if (Object.prototype.hasOwnProperty.call(value, 'floatValue')) return value.floatValue
    if (Object.prototype.hasOwnProperty.call(value, 'numberValue')) return value.numberValue
    if (Object.prototype.hasOwnProperty.call(value, 'stringValue')) return value.stringValue
    if (Object.prototype.hasOwnProperty.call(value, 'value')) return this.unwrapTypedValue(value.value)

    return value
  }

  isWritable(candidate) {
    const perms = this.ensureArray(
      candidate.perms ||
        candidate.permissions ||
        candidate.properties ||
        candidate.props ||
        candidate.capabilities
    ).map((permission) => String(permission).toLowerCase())

    if (perms.length > 0) {
      return perms.some(
        (permission) => permission === 'pw' || permission === 'w' || permission.includes('write')
      )
    }

    if (candidate.readOnly !== undefined) {
      return !candidate.readOnly
    }

    return false
  }

  ensureArray(value) {
    if (!value) {
      return []
    }
    return Array.isArray(value) ? value : [value]
  }

  isActiveValue(value) {
    if (typeof value === 'boolean') {
      return value
    }
    if (typeof value === 'string') {
      const normalized = value.toLowerCase().trim()
      return normalized === 'true' || normalized === 'on' || normalized === '1'
    }
    if (typeof value === 'number') {
      return value > 0
    }
    return false
  }

  slugify(value) {
    const slug = String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+/, '')
      .replace(/_+$/, '')
      .slice(0, 120)
    return slug || 'entity'
  }

  extractEventMessage(rawMessage) {
    if (!rawMessage || typeof rawMessage !== 'object') {
      return null
    }

    if (rawMessage.params?.name && rawMessage.params?.value !== undefined) {
      return {
        eventName: rawMessage.params.name,
        payload: rawMessage.params.value
      }
    }

    if (rawMessage.params?.event && rawMessage.params?.data !== undefined) {
      return {
        eventName: rawMessage.params.event,
        payload: rawMessage.params.data
      }
    }

    if (rawMessage.event?.name) {
      return {
        eventName: rawMessage.event.name,
        payload: rawMessage.event.value || rawMessage.event.data
      }
    }

    if (rawMessage.method && rawMessage.method.endsWith('.update')) {
      return {
        eventName: rawMessage.method,
        payload: rawMessage.params
      }
    }

    return null
  }

  pickFirstDefined(...values) {
    for (const value of values) {
      if (value !== undefined && value !== null && value !== '') {
        return value
      }
    }
  }

  stringifyError(error) {
    if (typeof error === 'string') {
      return error
    }
    if (error?.message) {
      return error.message
    }
    try {
      return JSON.stringify(error)
    } catch (e) {
      return `${error}`
    }
  }
}
