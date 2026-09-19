import {
  createCipheriv,
  createDecipheriv,
  createHash,
  pbkdf2Sync,
  randomBytes,
  timingSafeEqual
} from 'crypto'

/**
 * The crypto behind the shared vault.
 *
 * Deliberately built from primitives that exist natively on both sides —
 * PBKDF2-HMAC-SHA256 and AES-256-GCM are in Node's `crypto` and in Android's
 * `javax.crypto`. Argon2id would be a stronger KDF, but it would mean a native
 * dependency on the desktop and a bundled implementation on the phone, and a
 * vault only one device can open is worse than a slightly cheaper KDF.
 *
 * The envelope's metadata (version, timestamp, author) travels in the clear so
 * two devices can compare vaults without unlocking them — so it is fed to
 * AES-GCM as additional authenticated data, and a peer that rewrites the
 * version to force a rollback fails to open rather than succeeding quietly.
 */

export const VAULT_FORMAT = 1
export const KDF_NAME = 'pbkdf2-sha256'

/** OWASP's 2023 floor for PBKDF2-HMAC-SHA256; ~250ms on a laptop, ~1s on a phone */
export const KDF_ITERATIONS = 600_000

export interface VaultMeta {
  /** Monotonic content version, so the newer vault wins a sync */
  version: number
  updatedAt: string
  /** Which device sealed it, for the UI and for conflict messages */
  updatedBy: string
}

export interface VaultEnvelope extends VaultMeta {
  format: number
  kdf: { name: string; iterations: number; salt: string }
  iv: string
  ciphertext: string
  tag: string
}

export class VaultLockedError extends Error {
  constructor(message = 'The vault could not be opened with that passphrase') {
    super(message)
    this.name = 'VaultLockedError'
  }
}

/**
 * What we are willing to run PBKDF2 for.
 *
 * The count is not ours: it travels in the envelope, because a vault sealed by
 * an older build has to stay openable by a newer one. That makes it a number
 * a *peer* chooses, and `pbkdf2Sync` blocks the event loop for as long as it
 * takes — the whole app, every IRC connection, the window. At the measured
 * 0.4µs an iteration, 2^31 is fourteen minutes of frozen desktop and
 * `Number.MAX_SAFE_INTEGER` is about a century.
 *
 * The ceiling is four seconds' work, which no real build will ever ask for.
 *
 * There is deliberately no floor. A low count is not an attack: an envelope
 * sealed with one still does not open without the passphrase, and nobody can
 * weaken *your* vault by sending you a cheap one of theirs. What a floor would
 * do is refuse a vault sealed by some older or smaller build — which is the
 * one thing the count travelling in the envelope exists to prevent.
 */
export const KDF_MAX_ITERATIONS = 10_000_000

/** Bytes, as AES-256-GCM and this format define them */
const SALT_BYTES = 16
const IV_BYTES = 12
const TAG_BYTES = 16

/**
 * Past anything a counter incremented once per edit reaches, and far short of
 * the values that are obviously not counters at all.
 */
const MAX_VERSION = 2_000_000_000

/** Longer than any name or timestamp, short enough not to be a payload */
const META_MAX = 256

function base64OfLength(value: unknown, bytes: number): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return false
  const buffer = Buffer.from(value, 'base64')
  return buffer.length === bytes && buffer.toString('base64') === value
}

/**
 * Whether this envelope is one we will act on at all.
 *
 * Every field here arrives from somewhere else: off this disk, or over the
 * link from a paired device. A device that is paired is trusted with your
 * messages, which is not the same as being trusted to hand the app a number
 * that stops it running.
 *
 * Two fields did exactly that. An unbounded `kdf.iterations` froze the next
 * unlock for as long as the sender liked. And an unbounded `version` — the
 * field that decides which of two vaults is newer — let one envelope with
 * `version: 9007199254740991` win every comparison it would ever be in, so no
 * real config change from any device was adopted again. Both landed while the
 * vault was locked, because that path stores an envelope without opening it.
 */
export function usableEnvelope(envelope: unknown): envelope is VaultEnvelope {
  if (typeof envelope !== 'object' || envelope === null) return false
  const e = envelope as Record<string, unknown>

  if (e.format !== VAULT_FORMAT) return false

  const kdf = e.kdf as Record<string, unknown> | undefined
  if (typeof kdf !== 'object' || kdf === null) return false
  if (kdf.name !== KDF_NAME) return false
  if (
    typeof kdf.iterations !== 'number' ||
    !Number.isSafeInteger(kdf.iterations) ||
    kdf.iterations < 1 ||
    kdf.iterations > KDF_MAX_ITERATIONS
  ) {
    return false
  }
  if (!base64OfLength(kdf.salt, SALT_BYTES)) return false

  if (!base64OfLength(e.iv, IV_BYTES)) return false
  if (!base64OfLength(e.tag, TAG_BYTES)) return false
  if (typeof e.ciphertext !== 'string' || e.ciphertext.length === 0) return false

  /*
   * The ordering fields. A version that is not a plain counter cannot be
   * compared with one, and `updatedAt` is compared as text.
   *
   * The ceiling bounds absurdity, not malice: this counter goes up by one per
   * edit, so a number past two billion is not one this app wrote, while a
   * peer that wanted to win comparisons could still claim a plausible
   * 1,000,000 and get away with it. What that costs is in `importVault` —
   * a stored envelope that does not open blocks the ones that would.
   */
  if (
    typeof e.version !== 'number' ||
    !Number.isSafeInteger(e.version) ||
    e.version < 0 ||
    e.version > MAX_VERSION
  ) {
    return false
  }
  if (typeof e.updatedAt !== 'string' || e.updatedAt.length > META_MAX) return false
  if (Number.isNaN(Date.parse(e.updatedAt))) return false
  if (typeof e.updatedBy !== 'string' || e.updatedBy.length > META_MAX) return false

  return true
}

export function generateSalt(): Buffer {
  return randomBytes(16)
}

export function deriveKey(passphrase: string, salt: Buffer, iterations = KDF_ITERATIONS): Buffer {
  if (passphrase.length === 0) throw new Error('A vault passphrase cannot be empty')
  return pbkdf2Sync(passphrase.normalize('NFKC'), salt, iterations, 32, 'sha256')
}

/** The bytes bound into the ciphertext so the visible metadata cannot be edited */
function associatedData(meta: VaultMeta, format: number): Buffer {
  return Buffer.from(`${format}:${meta.version}:${meta.updatedAt}:${meta.updatedBy}`, 'utf8')
}

export function sealVault(
  payload: unknown,
  key: Buffer,
  salt: Buffer,
  meta: VaultMeta,
  iterations = KDF_ITERATIONS
): VaultEnvelope {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(associatedData(meta, VAULT_FORMAT))

  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), 'utf8')),
    cipher.final()
  ])

  return {
    format: VAULT_FORMAT,
    kdf: { name: KDF_NAME, iterations, salt: salt.toString('base64') },
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ...meta
  }
}

export function openVault<T>(envelope: VaultEnvelope, key: Buffer): T {
  if (envelope.format !== VAULT_FORMAT) {
    throw new VaultLockedError(`Unsupported vault format ${envelope.format}`)
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'))
    decipher.setAAD(associatedData(envelope, envelope.format))
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'))

    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
      decipher.final()
    ])

    return JSON.parse(plaintext.toString('utf8')) as T
  } catch {
    // A wrong passphrase and a tampered envelope both land here, and telling
    // them apart is not something to hand back to a caller.
    throw new VaultLockedError()
  }
}

/** Derive the key for an existing envelope, using the salt it carries */
export function deriveKeyFor(envelope: VaultEnvelope, passphrase: string): Buffer {
  // Belt as well as braces: the import path refuses a bad envelope before it
  // reaches the disk, and this refuses one that reached the disk anyway.
  if (!usableEnvelope(envelope)) throw new VaultLockedError('This vault file is not usable')
  return deriveKey(passphrase, Buffer.from(envelope.kdf.salt, 'base64'), envelope.kdf.iterations)
}

/**
 * A short fingerprint of the vault key.
 *
 * Two devices can compare these to see whether they share a passphrase without
 * either of them sending it, which is what the pairing UI shows.
 */
export function keyFingerprint(key: Buffer): string {
  return createHash('sha256')
    .update(Buffer.concat([Buffer.from('switchboard-vault-fingerprint'), key]))
    .digest('hex')
    .slice(0, 12)
}

/** Constant-time compare for fingerprints coming off the wire */
export function fingerprintsMatch(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
