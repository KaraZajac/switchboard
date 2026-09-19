package org.switchboard.android.vault

import android.content.Context
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.JsonObject
import org.switchboard.android.irc.NetworkId
import org.switchboard.android.irc.ServerConfig
import java.io.File
import java.time.Instant

/**
 * The shared config, on the phone.
 *
 * The envelope is written to disk exactly as it arrived — still sealed. The
 * passphrase is the only thing that opens it, and by default the key it derives
 * lives in memory and nowhere else.
 *
 * That default is safe and, for a standby device, not enough on its own: the
 * system restarts this app whenever it likes, and a phone that has to be asked
 * for a passphrase before it can take over will sit beside a dead desktop doing
 * nothing. So the key can also be kept — wrapped by the Android Keystore, never
 * written down in the clear. See [KeyKeeper] for exactly what that protects.
 *
 * This mirrors `src/main/vault/vault.ts` on the desktop, including the part that
 * matters most: a re-seal keeps the same salt, so a device that is already
 * unlocked can open the next version without asking again.
 */
class VaultStore(context: Context) {

    private val file = File(context.filesDir, "vault.json")
    private val prefs = context.getSharedPreferences("switchboard-vault", Context.MODE_PRIVATE)
    private val keeper = KeyKeeper(context)

    private var key: ByteArray? = null
    private var envelope: VaultEnvelope? = null
    private var payload: VaultPayload? = null

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
        explicitNulls = false
    }

    val exists: Boolean get() = envelope != null
    val isUnlocked: Boolean get() = payload != null
    val version: Int get() = envelope?.version ?: 0
    val updatedBy: String? get() = envelope?.updatedBy
    val fingerprint: String? get() = key?.let { VaultCrypto.keyFingerprint(it) }

    /** Servers the phone can connect to on its own, once unlocked */
    fun servers(): List<ServerConfig> = payload?.servers.orEmpty()

    /** A setting the two devices share, as the desktop last sealed it */
    fun setting(key: String): JsonElement? = payload?.settings?.get(key)

    /**
     * Your profile, as it stands, independent of any one network.
     *
     * A profile belongs to the person, not to a connection: it has to be
     * writable with nothing connected, and with no networks configured at all.
     * Each server keeps its own copy to publish, and takes it from here.
     */
    fun defaultProfile(): Map<String, String> =
        (payload?.settings?.get(PROFILE_KEY) as? JsonObject)
            ?.mapNotNull { (key, value) ->
                (value as? JsonPrimitive)?.contentOrNull?.let { key to it }
            }
            ?.toMap()
            .orEmpty()

    /** Write one key of the profile, and seal it */
    fun setDefaultProfileKey(key: String, value: String): Boolean {
        val profile = defaultProfile().toMutableMap()
        if (value.isEmpty()) profile.remove(key) else profile[key] = value

        return setSharedSetting(
            PROFILE_KEY,
            if (profile.isEmpty()) null else JsonObject(profile.mapValues { JsonPrimitive(it.value) })
        )
    }

    /**
     * Write one shared setting, and seal it.
     *
     * The vault is where a phone on its own keeps things too, not only where
     * they travel from: `settings:set` over the link is answered by the
     * desktop, and an unpaired phone has no desktop to answer it. Anything the
     * person should still have after a restart goes through here.
     */
    fun setSharedSetting(key: String, value: JsonElement?): Boolean {
        val current = payload ?: return false

        val settings = current.settings.toMutableMap()
        if (value == null) settings.remove(key) else settings[key] = value

        return resealPayload(current.copy(settings = settings)) != null
    }

    /** The nicks this account watches on a server, shared from the other device */
    fun watched(serverId: String): List<String> = payload?.monitor?.get(serverId).orEmpty()

    /** The open payload, for a caller that wants to change part of it and reseal */
    fun payloadNow(): VaultPayload? = payload

    /** True when the key is being kept, so a restart does not lock us out */
    val isKeptOpen: Boolean get() = keeper.isKept

    init {
        if (file.exists()) {
            runCatching { envelope = VaultCrypto.decode(file.readText()) }
        }

        // A config written before the flag existed. Recognise the one this
        // phone made for itself: version 1, sealed here, never given a
        // passphrase. Without this, a phone that paired under the old rule
        // keeps the placeholder it should have given up and stays in the state
        // that made the flag necessary.
        if (!prefs.contains(PLACEHOLDER)) {
            val existing = envelope
            prefs.edit().putBoolean(
                PLACEHOLDER,
                existing != null &&
                    existing.version == 1 &&
                    existing.updatedBy == "phone" &&
                    !prefs.getBoolean(HAS_PASSPHRASE, false)
            ).apply()
        }

        // If the user asked us to stay open, this is what makes a standby phone
        // able to take over after the system restarts it in the night.
        // No config yet means a fresh install, not a locked one. Make one, so
        // that adding a server is the first thing someone can do rather than
        // the thing they cannot do.
        if (envelope == null) createLocal()

        val sealed = envelope
        val kept = keeper.recover()
        if (sealed != null && kept != null) {
            runCatching {
                payload = json.decodeFromString(
                    VaultPayload.serializer(),
                    VaultCrypto.open(sealed, kept)
                )
                key = kept
            }.onFailure {
                // The vault was resealed under a different passphrase, or the
                // keystore entry no longer matches. Ask again rather than
                // pretending.
                keeper.forget()
            }
        }
    }

    /**
     * Try a passphrase against the vault we hold.
     *
     * Returns false rather than throwing: a mistyped passphrase is an ordinary
     * thing for a person to do, not an exceptional one.
     */
    /**
     * Whether this config is protected by a passphrase someone chose.
     *
     * A config made on the phone is not: it is sealed with a random key the
     * hardware keystore holds, because a client that demands a passphrase
     * before it will let you type a server address is not a client. The
     * passphrase is what a *second* device needs, and it is asked for then.
     */
    val hasPassphrase: Boolean get() = prefs.getBoolean(HAS_PASSPHRASE, false)

    /**
     * Whether this config is the one made automatically on first launch.
     *
     * A fact about this phone, kept here rather than in the envelope. The
     * envelope's visible fields are authenticated so that neither device can
     * edit them, which makes adding one a format change — and a peer's claim
     * about its own config is not something to weigh anyway. What this decides
     * is only ever whether *we* yield: see [shouldAdoptVault].
     */
    val isPlaceholder: Boolean get() = envelope != null && prefs.getBoolean(PLACEHOLDER, false)

    /**
     * Make a config for this phone, now, with nothing to type.
     *
     * The app used to have no way to make one at all — a config could only
     * arrive from a desktop over a pairing — so a phone on its own could not
     * add a server, save a profile, or do anything else. Everything was gated
     * on `vault.isUnlocked`, and there was no way to reach that state alone.
     *
     * The key is random and lives in the keystore, so this is encrypted at
     * rest and opens itself on every launch. Nobody is asked for anything.
     */
    fun createLocal(): Boolean {
        if (envelope != null) return false

        val generated = ByteArray(32).also { java.security.SecureRandom().nextBytes(it) }
        write(VaultPayload(version = 1), generated, VaultCrypto.generateSalt(), placeholder = true)
        keeper.keep(generated)
        prefs.edit().putBoolean(HAS_PASSPHRASE, false).apply()
        return true
    }

    /**
     * Put a passphrase on this config so another device can share it.
     *
     * Re-seals what is already here under a key derived from the passphrase,
     * with a fresh salt. Nothing is lost: the servers, the profile and the
     * settings carry over, so choosing to share later costs nothing.
     */
    fun setPassphrase(passphrase: String, keepOpen: Boolean = true): Boolean {
        val current = payload ?: return false

        val salt = VaultCrypto.generateSalt()
        val derived = VaultCrypto.deriveKey(passphrase, salt)
        write(current.copy(version = (envelope?.version ?: 0) + 1), derived, salt)
        if (keepOpen) keeper.keep(derived) else keeper.forget()
        prefs.edit().putBoolean(HAS_PASSPHRASE, true).apply()
        return true
    }

    /** Seal a payload under a key and make it the one we hold */
    private fun write(
        next: VaultPayload,
        underKey: ByteArray,
        salt: ByteArray,
        placeholder: Boolean = false
    ) {
        val sealed = VaultCrypto.seal(
            payloadJson = json.encodeToString(VaultPayload.serializer(), next),
            key = underKey,
            salt = salt,
            version = next.version,
            updatedAt = Instant.now().toString(),
            updatedBy = "phone",
            iterations = KDF_ITERATIONS
        )
        envelope = sealed
        payload = next
        key = underKey
        file.writeText(VaultCrypto.encode(sealed))
        prefs.edit().putBoolean(PLACEHOLDER, placeholder).apply()
    }

    fun unlock(passphrase: String, keepOpen: Boolean = false): Boolean {
        val sealed = envelope ?: return false
        return try {
            val derived = VaultCrypto.deriveKeyFor(sealed, passphrase)
            payload = json.decodeFromString(
                VaultPayload.serializer(),
                VaultCrypto.open(sealed, derived)
            )
            key = derived
            if (keepOpen) keeper.keep(derived) else keeper.forget()
            true
        } catch (e: Exception) {
            payload = null
            key = null
            false
        }
    }

    /**
     * Lock it, and stop keeping it open.
     *
     * Locking has to mean locked: leaving a wrapped key behind would have the
     * vault spring open again at the next restart, which is not what anyone
     * pressing Lock is asking for.
     */
    fun lock() {
        key?.fill(0)
        key = null
        payload = null
        keeper.forget()
    }

    /** What the desktop's import did, and why it did it, for the UI to show */
    data class Import(
        val accepted: Boolean,
        val reason: String,
        /**
         * Networks this phone already had, under the id the adopted config
         * knows them by. Both devices generate their own ids, so the same
         * server set up twice is two entries pointing at one place — and what
         * is stored here is keyed by the id that is about to be replaced.
         */
        val reidentified: Map<String, String> = emptyMap()
    )

    /**
     * Take a vault offered by the desktop.
     *
     * Which one to keep is [shouldAdoptVault]'s decision, and it has to be the
     * same decision the desktop makes or the two trade vaults forever.
     */
    fun accept(incoming: VaultEnvelope): Import {
        // Before anything reads a field off it. This came over the link, and
        // the locked path below stores it without ever opening it — so an
        // unusable envelope that got this far would be believed later, by the
        // unlock that derives a key from its `kdf`, and by every version
        // comparison after that. See [VaultCrypto.usable].
        if (!VaultCrypto.usable(incoming)) {
            return Import(false, "Refused a vault that is not in a shape this version can use")
        }

        val yielding = isPlaceholder
        if (!shouldAdoptVault(incoming, envelope, yielding)) {
            return Import(false, "Ignored vault v${incoming.version}; this phone has v$version")
        }

        val currentKey = key
        if (currentKey != null) {
            // Verify it opens before replacing what is on disk. Half-applying a
            // vault is how a user ends up locked out of their own config.
            val opened = try {
                json.decodeFromString(
                    VaultPayload.serializer(),
                    VaultCrypto.open(incoming, currentKey)
                )
            } catch (e: VaultLockedException) {
                // A config made here is sealed with a random key, and a
                // desktop's with a passphrase, so the two never open each
                // other. Refusing left the phone holding an empty config it
                // had no reason to keep and no way to replace. Take theirs and
                // ask for the passphrase — which is what the shared config
                // needs anyway, and what the banner already offers.
                if (!yielding) {
                    return Import(false, "That device is using a different passphrase")
                }
                adopt(incoming, opened = null)
                keeper.forget()
                return Import(true, "Adopted vault v${incoming.version}; unlock to apply it")
            }

            val moves = NetworkId.reidentified(servers(), opened.servers)
            adopt(incoming, opened)
            return Import(true, "Adopted vault v${incoming.version}", moves)
        }

        // Locked: we cannot check it opens, but storing it is still right — the
        // user may unlock later, and refusing would leave the devices apart.
        adopt(incoming, opened = null)
        return Import(true, "Stored vault v${incoming.version}; unlock to apply it")
    }

    /**
     * Make an incoming envelope the one we hold.
     *
     * Whatever else it is, it is not the config this phone made for itself, so
     * the placeholder flag goes with it — otherwise a phone that has adopted a
     * desktop's config would go on yielding to anything at all.
     */
    private fun adopt(incoming: VaultEnvelope, opened: VaultPayload?) {
        envelope = incoming
        payload = opened
        if (opened == null) key = null
        file.writeText(VaultCrypto.encode(incoming))
        // Nothing that is offered is a placeholder, and every config another
        // device shares is sealed with a passphrase somebody chose — so this
        // one can be shared on again.
        prefs.edit()
            .putBoolean(PLACEHOLDER, false)
            .putBoolean(HAS_PASSPHRASE, true)
            .apply()
    }

    /**
     * Seal the current contents under the next version.
     *
     * Keeps the envelope's existing salt, so every device that has already
     * unlocked can open the result without being asked again.
     */
    fun reseal(servers: List<ServerConfig>, deviceName: String = "phone"): VaultEnvelope? {
        val current = payload ?: return null
        return resealPayload(current.copy(servers = servers), deviceName)
    }

    /** Seal a whole payload as the next version of this config */
    fun resealPayload(next: VaultPayload, deviceName: String = "phone"): VaultEnvelope? {
        val currentKey = key ?: return null
        val sealed = envelope ?: return null

        val bumped = next.copy(version = sealed.version + 1)
        val resealed = VaultCrypto.seal(
            payloadJson = json.encodeToString(VaultPayload.serializer(), bumped),
            key = currentKey,
            salt = java.util.Base64.getDecoder().decode(sealed.kdf.salt),
            version = bumped.version,
            updatedAt = Instant.now().toString(),
            updatedBy = deviceName,
            iterations = sealed.kdf.iterations
        )

        envelope = resealed
        payload = bumped
        file.writeText(VaultCrypto.encode(resealed))
        // The salt is unchanged, so the kept key still opens this — but write
        // it again rather than relying on that staying true.
        if (keeper.isKept) keeper.keep(currentKey)
        return resealed
    }

    private companion object {
        const val HAS_PASSPHRASE = "hasPassphrase"
        const val PLACEHOLDER = "placeholder"
        const val PROFILE_KEY = "profile"

        /** Where the ignore list lives, shared so both devices silence the same people */
        const val IGNORES_KEY = "ignores"
    }

    /** The sealed envelope, for handing to another device */
    fun sealedEnvelope(): VaultEnvelope? = envelope

    /**
     * Whether a config described this way could replace ours.
     *
     * What the gate in front of asking for one should use, so that asking and
     * adopting agree. An empty `sealedAt` is a peer that does not send one:
     * the comparison then falls back to versions alone, which is what that
     * peer itself does.
     */
    fun mightAdopt(offeredVersion: Int, sealedAt: String): Boolean {
        val current = envelope ?: return true
        val described = current.copy(version = offeredVersion, updatedAt = sealedAt)
        return shouldAdoptVault(described, current, isPlaceholder)
    }
}

/**
 * What is inside the vault.
 *
 * The same document the desktop seals — `{ version, servers }` — so the phone
 * deserialises exactly what `src/main/vault/vault.ts` wrote.
 */
@Serializable
data class VaultPayload(
    val version: Int = 0,
    val servers: List<ServerConfig> = emptyList(),
    /**
     * Settings both devices should agree on — the theme, and which
     * conversations are muted.
     *
     * An allowlist on the desktop side rather than everything, because not
     * every setting is about the person: a proxy address and a CA path
     * describe the machine they were typed on.
     *
     * Values are whatever JSON the setting holds, so this is a JsonElement
     * rather than a String: `mutes` is an object, `theme` is a string.
     */
    val settings: Map<String, JsonElement> = emptyMap(),
    /**
     * Watched nicks, per server id. MONITOR is per connection, so a device has
     * to be handed the list — there is nothing it can ask the server for.
     */
    val monitor: Map<String, List<String>> = emptyMap()
)

/**
 * Which of two sealed configs is the one to keep.
 *
 * Version first, because that is what stops a rollback: an older vault may
 * carry a password somebody already has, and adopting it would put it back.
 *
 * Then the timestamp, for the case version alone cannot settle — both devices
 * edit while unable to see each other, both seal the next version, and each
 * refuses the other's as "not newer". Without a tiebreak they stay that way
 * until somebody edits again, which is a strange thing to ask of a user who has
 * no idea anything is wrong. The later edit wins.
 *
 * Before any of that: a config nobody chose is not one to defend. This phone
 * makes itself one on first launch, so that adding a server is not gated on
 * owning a desktop — and that placeholder used to win the tiebreak against a
 * desktop's real config, because a phone is always set up after the desktop it
 * pairs to. Pairing succeeded, following worked, and the config silently never
 * arrived; the one thing the vault exists for — this phone being able to take
 * over when the desktop stops — was dead and nothing said so.
 *
 * The flag describes the device asking and never the one offering. The
 * envelope's visible fields are authenticated, so a claim carried there would
 * mean a format change — and a peer's claim about itself is the wrong thing to
 * weigh in any case. A device holding a placeholder simply does not offer it.
 *
 * Kept alongside `src/shared/vaultorder.ts` and held to the same cases.
 */
fun shouldAdoptVault(
    incoming: VaultEnvelope,
    current: VaultEnvelope?,
    currentIsPlaceholder: Boolean = false
): Boolean {
    if (currentIsPlaceholder) return true
    if (current == null) return true
    if (incoming.version > current.version) return true
    if (incoming.version < current.version) return false

    // ISO-8601 in UTC sorts correctly as text, which is what both clients
    // write. A missing timestamp cannot be compared, and guessing is worse than
    // leaving the two devices to settle it with the next real edit.
    val theirs = incoming.updatedAt.takeIf { it.isNotBlank() } ?: return false
    val ours = current.updatedAt.takeIf { it.isNotBlank() } ?: return false

    return theirs > ours
}
