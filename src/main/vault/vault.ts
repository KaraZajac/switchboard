import { randomBytes } from 'crypto'
import {
  forgetVaultKey,
  keychainAvailable,
  recallVaultKey,
  rememberVaultKey,
  vaultKeyRemembered
} from './key'
import { getSetting, setSetting } from '../storage/models/settings'
import { SHARED_SETTINGS } from '@shared/settings'
import { shouldAdoptVault } from '@shared/vaultorder'
import { reidentified } from '@shared/netid'
import { serversChanged, settingChanged, monitorChanged } from '../ipc/notify'
import {
  getAllServers,
  reidentifyServer,
  removeServer,
  upsertServer
} from '../storage/models/server'
import { addToMonitorList, clearMonitorList, getMonitorList } from '../storage/models/monitor'
import type { ServerConfig } from '@shared/types/server'
import {
  deriveKey,
  deriveKeyFor,
  usableEnvelope,
  generateSalt,
  keyFingerprint,
  openVault,
  sealVault,
  VaultLockedError,
  type VaultEnvelope
} from './crypto'

/**
 * The shared vault: the config both devices work from.
 *
 * Server list, nicks, SASL credentials — everything a device needs to *be* the
 * connection — sealed with a passphrase the user types on each device. The
 * passphrase itself never travels; only the sealed envelope does, which is why
 * it is safe to hand to a phone over any link, or to keep in a backup.
 *
 * The desktop's local database stays the working copy. The vault is what syncs.
 */

const VAULT_KEY = 'vault'
const DEVICE_NAME_KEY = 'vaultDeviceName'

export interface VaultPayload {
  version: number
  servers: ServerConfig[]
  /**
   * Settings both devices should agree on.
   *
   * An allowlist rather than everything, because not every setting is about
   * the person: a proxy address and a CA path describe the machine they were
   * typed on, and copying those to a phone would be wrong rather than helpful.
   */
  settings?: Record<string, unknown>
  /** Watched nicks, per server. MONITOR is per connection, so each device has
   * to be told the list rather than being able to ask for it. */
  monitor?: Record<string, string[]>
}

/**
 * Settings that belong to the person rather than the machine.
 *
 * Defined in `@shared/settings` and re-exported here, because the same list
 * answers two questions: what the vault carries between devices, and what a
 * paired device is allowed to read or write. Re-exported rather than moved
 * outright so that everything already asking the vault still gets an answer.
 */
export { SHARED_SETTINGS }

export interface VaultStatus {
  /** A vault exists on this device */
  exists: boolean
  /** The passphrase has been entered this session */
  unlocked: boolean
  version: number
  updatedAt: string | null
  updatedBy: string | null
  /** Short hash of the key, for checking two devices share a passphrase */
  fingerprint: string | null
  /** The key is kept in the keychain, so a restart opens it without asking */
  remembered: boolean
  /** Whether this machine has a keychain to keep it in at all */
  canRemember: boolean
}

// The key lives in memory, and — when the user asked for it — wrapped by the
// keychain beside the database key, so a restart does not silently stop the
// two devices sharing anything. See `./key`.
// The old note, kept because the reasoning still applies to the passphrase
// itself: locking the app is a restart away, and a key on
// disk would defeat the point of asking for a passphrase.
let sessionKey: Buffer | null = null

/**
 * Told whenever the shared config changes, so it can be offered onward.
 *
 * A set rather than one slot. It was one while the remote link was the only
 * thing that cared; a headless instance also wants to know, so it can try the
 * passphrase it was given against a config that has just arrived — and
 * registering a second listener silently replaced the first, which stopped
 * paired devices being offered anything at all.
 */
const changeListeners = new Set<(version: number) => void>()

function announce(version: number): void {
  for (const listener of changeListeners) listener(version)
}

export function onVaultChanged(listener: (version: number) => void): () => void {
  changeListeners.add(listener)
  return () => changeListeners.delete(listener)
}

function readEnvelope(): VaultEnvelope | null {
  return getSetting<VaultEnvelope>(VAULT_KEY)
}

function writeEnvelope(envelope: VaultEnvelope): void {
  setSetting(VAULT_KEY, envelope)
}

function deviceName(): string {
  const existing = getSetting<string>(DEVICE_NAME_KEY)
  if (existing) return existing
  // Also from the system's random source. This one is not a secret — it is a
  // label on a config — but it travels to paired devices, and an observable
  // output of the same generator that produces the pairing code is exactly
  // what makes that generator worth attacking.
  const name = `desktop-${randomBytes(4).toString('hex')}`
  setSetting(DEVICE_NAME_KEY, name)
  return name
}

export function vaultStatus(): VaultStatus {
  const envelope = readEnvelope()

  // Unlocked means there is a vault and it is open. A held key with no
  // envelope behind it is not a vault, and reporting it as one hides the
  // create form — leaving the user unable to make the thing the app is
  // telling them they need.
  const open = envelope !== null && sessionKey !== null

  return {
    exists: envelope !== null,
    unlocked: open,
    version: envelope?.version ?? 0,
    updatedAt: envelope?.updatedAt ?? null,
    updatedBy: envelope?.updatedBy ?? null,
    fingerprint: open && sessionKey ? keyFingerprint(sessionKey) : null,
    remembered: vaultKeyRemembered(),
    canRemember: keychainAvailable()
  }
}

/** Create the vault for the first time from whatever is configured locally. */
export function createVault(passphrase: string, keepOpen = true): VaultStatus {
  if (readEnvelope()) throw new Error('A vault already exists on this device')

  const salt = generateSalt()
  sessionKey = deriveKey(passphrase, salt)
  const envelope = seal(sessionKey, salt, 1)
  writeEnvelope(envelope)
  if (keepOpen) rememberVaultKey(sessionKey)
  announce(envelope.version)
  return vaultStatus()
}

/** Open the existing vault and adopt its contents locally. */
export function unlockVault(passphrase: string, keepOpen = true): VaultStatus {
  const envelope = readEnvelope()
  if (!envelope) throw new Error('There is no vault on this device yet')

  const key = deriveKeyFor(envelope, passphrase)
  const payload = openVault<VaultPayload>(envelope, key) // throws if wrong
  sessionKey = key
  if (keepOpen) rememberVaultKey(key)

  applyPayload(payload)
  return vaultStatus()
}

/**
 * Open it again on launch with the key the keychain kept.
 *
 * Deliberately without applying the payload. On this device the database is
 * the working copy and the envelope is sealed from it, so re-applying an
 * envelope that predates a change made here would undo it. Anything the phone
 * changed meanwhile arrives the usual way: it advertises a higher version in
 * its heartbeat and this device asks for it.
 */
export function restoreVault(): VaultStatus {
  if (sessionKey) return vaultStatus()
  if (!readEnvelope()) return vaultStatus()

  const key = recallVaultKey()
  if (!key) return vaultStatus()

  sessionKey = key
  console.info('Shared config unlocked from the keychain')
  return vaultStatus()
}

export function lockVault(): VaultStatus {
  sessionKey = null
  // Locking on purpose means locked after a restart too, or the button does
  // not do what it says
  forgetVaultKey()
  return vaultStatus()
}

/**
 * Re-seal the vault from the current config, bumping its version.
 *
 * Called after anything that changes what a device would need in order to take
 * over the connection. A locked vault is left alone rather than silently
 * dropping the change — the caller can see it in the status.
 */
export function resealVault(): VaultStatus {
  const envelope = readEnvelope()
  if (!envelope || !sessionKey) return vaultStatus()

  const next = seal(sessionKey, Buffer.from(envelope.kdf.salt, 'base64'), envelope.version + 1)
  writeEnvelope(next)
  announce(next.version)
  return vaultStatus()
}

/** The sealed envelope, for handing to another device. */
export function exportVault(): VaultEnvelope | null {
  return readEnvelope()
}

/**
 * Take a vault offered by another device.
 *
 * Older versions are ignored, so a device that has been offline for a while
 * cannot roll everyone else back. An equal version is also ignored: the two
 * are already in step.
 */
export function importVault(envelope: VaultEnvelope): {
  accepted: boolean
  reason: string
  status: VaultStatus
} {
  // Before anything reads a field off it. This one came over the link from
  // another device, and the locked path below stores it without ever opening
  // it — so an unusable envelope that got this far would be believed later,
  // by the unlock that derives a key from its `kdf`, and by every version
  // comparison after that. See `usableEnvelope`.
  if (!usableEnvelope(envelope)) {
    return {
      accepted: false,
      reason: 'Refused a vault that is not in a shape this version can use',
      status: vaultStatus()
    }
  }

  const current = readEnvelope()

  if (!shouldAdoptVault(envelope, current)) {
    return {
      accepted: false,
      reason: `Ignored vault v${envelope.version}; this device has v${current?.version}`,
      status: vaultStatus()
    }
  }

  // Without the key we cannot verify it opens, but we can still store it: the
  // user may unlock later, and refusing would leave the devices out of step.
  if (sessionKey) {
    try {
      const payload = openVault<VaultPayload>(envelope, sessionKey)
      writeEnvelope(envelope)
      applyPayload(payload)
      /*
       * Tell everyone else too.
       *
       * With two devices the sender already had it, so this looked like noise.
       * With three it is the only way the third one hears: a config that
       * arrives from the desktop and stops here leaves the phone on
       * yesterday's networks with nothing to tell it otherwise. The sender
       * gets an offer it already matches, and ignores it.
       */
      announce(envelope.version)
      return { accepted: true, reason: `Adopted vault v${envelope.version}`, status: vaultStatus() }
    } catch (err) {
      if (err instanceof VaultLockedError) {
        /*
         * Not necessarily a different passphrase.
         *
         * The key comes from the passphrase *and* a salt made when the vault
         * was made, so two configs created separately under the same
         * passphrase cannot open each other either — which is the usual way to
         * arrive here, because both devices made one before they met.
         *
         * There is a way out and it is worth naming: locking this config drops
         * the key we are failing with, the next offer is then stored rather
         * than refused, and unlocking derives the key from the envelope that
         * arrived. So the passphrase somebody already knows does work; it just
         * has to be typed after the swap rather than before.
         */
        return {
          accepted: false,
          reason:
            'This config was made separately from theirs, so neither opens the other. ' +
            'Lock this one and unlock it again to take theirs.',
          status: vaultStatus()
        }
      }
      throw err
    }
  }

  writeEnvelope(envelope)
  announce(envelope.version)
  return {
    accepted: true,
    reason: `Stored vault v${envelope.version}; unlock to apply it`,
    status: vaultStatus()
  }
}

// ── internals ────────────────────────────────────────────────────────

function seal(key: Buffer, salt: Buffer, version: number): VaultEnvelope {
  const payload: VaultPayload = {
    version,
    servers: getAllServers(),
    settings: sharedSettings(),
    monitor: watchedNicks()
  }
  return sealVault(payload, key, salt, {
    version,
    updatedAt: new Date().toISOString(),
    updatedBy: deviceName()
  })
}

/**
 * Make the local config match the vault.
 *
 * Servers are matched on id, so a device that has been offline picks up edits
 * rather than ending up with duplicates, and a server deleted elsewhere goes
 * away here too.
 */
/** The shared settings as they stand, for sealing into the vault */
function sharedSettings(): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of SHARED_SETTINGS) {
    const value = getSetting(key)
    if (value !== null && value !== undefined) out[key] = value
  }
  return out
}

/** The watched nicks of every server, for sealing into the vault */
function watchedNicks(): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const server of getAllServers()) {
    const nicks = getMonitorList(server.id)
    if (nicks.length > 0) out[server.id] = nicks
  }
  return out
}

function applyPayload(payload: VaultPayload): void {
  const mine = getAllServers()
  const local = new Map(mine.map((server) => [server.id, server]))

  /*
   * Match on what a network *is* before trusting the id it arrived under.
   *
   * Both devices generate their own ids, so the same server added twice is
   * two entries agreeing on nothing but where they point. Without this the
   * whole incoming list looked new, every local row was removed, and removal
   * cascades — the history of a network you already had went with it.
   */
  const moves = reidentified(mine, payload.servers)

  for (const server of payload.servers) {
    upsertServer(server)
    local.delete(server.id)
  }

  // After the new rows exist, so the children have a parent to point at
  for (const [from, to] of Object.entries(moves)) {
    reidentifyServer(from, to)
    local.delete(from)
  }

  for (const id of local.keys()) {
    removeServer(id)
  }

  // Written through the models rather than the IPC handlers on purpose: those
  // reseal, and a device applying what it was just handed would seal a new
  // version and offer it back, and the two would pass versions between them
  // for as long as both were running.
  for (const key of SHARED_SETTINGS) {
    const value = payload.settings?.[key]
    if (value === undefined) continue
    setSetting(key, value)
    settingChanged(key)
  }

  if (payload.monitor) {
    for (const [serverId, nicks] of Object.entries(payload.monitor)) {
      clearMonitorList(serverId)
      if (nicks.length > 0) addToMonitorList(serverId, nicks)
      monitorChanged(serverId)
    }
  }

  // The whole list has just been replaced by another device's. The window is
  // still showing the one it read at startup.
  serversChanged()
}
