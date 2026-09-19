import { EventEmitter } from 'events'
import type { CertificateProblem } from '@shared/certificate'
import { echoLocally } from './features/echo'
import type { MaskEntry } from '@shared/masklists'
import { lineBudget, splitToFit } from './features/linelen'
import { groupTargets, targetMax } from '@shared/isupport'
import type { IRCMessage } from '@shared/types/irc'
import type { ServerConfig } from '@shared/types/server'
import type { ChannelUser } from '@shared/types/channel'
import { IRCConnection } from './connection'
import type { BouncerNetwork } from '@shared/bouncer'
import { ConnectionState } from './state'
import { dispatchMessage, registerAllHandlers } from './handlers/index'
import { checkBatchMembership } from './features/batch'

// Register all handlers once at module load
registerAllHandlers()

/**
 * Events emitted by IRCClient to the application layer.
 */
export interface ClientEvents {
  // Connection lifecycle
  registered: (data: { nick: string; message: string }) => void
  disconnected: (reason: string) => void
  reconnecting: (delayMs: number) => void
  certificate: (problem: CertificateProblem) => void
  connectionError: (error: Error) => void

  // Channel events
  join: (data: { channel: string; user: ChannelUser; isMe: boolean }) => void
  part: (data: { channel: string; nick: string; reason: string | null; isMe: boolean }) => void
  kick: (data: {
    channel: string
    nick: string
    by: string
    reason: string | null
    isMe: boolean
  }) => void
  topic: (data: { channel: string; topic: string; setBy: string | null }) => void
  names: (data: { channel: string; users: ChannelUser[] }) => void
  mode: (data: { channel: string; mode: string; params: string[]; setBy: string | null }) => void
  invite: (data: { channel: string; by: string; target: string; isMe: boolean }) => void
  /** Somebody typed `/dcc send`, and a file picker has to happen in the window */
  dccOfferWanted: (data: { nick: string }) => void
  /** Somebody offered us a file, or something else DCC can carry */
  dcc: (data: { nick: string; body: string }) => void
  /** One of the channel's mask lists, whole */
  masklist: (data: { channel: string; mode: string; entries: MaskEntry[]; done: boolean }) => void

  // Message events
  privmsg: (data: {
    channel: string
    nick: string
    content: string
    type: 'privmsg' | 'action'
    isPrivate: boolean
    isEcho: boolean
    msgid?: string
    time: string
    account?: string
    replyTo?: string
    label?: string
    userHost: string | null
    tags: Record<string, string | true>
  }) => void
  notice: (data: {
    channel: string
    nick: string
    content: string
    /**
     * `system` for a line this client wrote about itself rather than one
     * somebody sent — a CTCP answer read back, say. It reaches the window as
     * what it is instead of as a notice from a person with no name.
     */
    type: 'notice' | 'system'
    isPrivate: boolean
    msgid?: string
    time: string
    tags: Record<string, string | true>
  }) => void
  tagmsg: (data: { channel: string; nick: string; tags: Record<string, string | true> }) => void

  // User events
  nick: (data: { oldNick: string; newNick: string }) => void
  quit: (data: { nick: string; reason: string | null }) => void
  typing: (data: { channel: string; nick: string; status: 'active' | 'paused' | 'done' }) => void
  react: (data: { channel: string; nick: string; emoji: string; msgid: string }) => void
  away: (data: { nick: string; message: string | null }) => void
  account: (data: { nick: string; account: string | null }) => void

  // Metadata
  metadata: (data: { target: string; key: string; value: string }) => void
  setname: (data: { nick: string; realname: string }) => void

  // Server events
  motd: (lines: string[]) => void
  isupport: (tokens: Record<string, string | true>) => void
  nickInUse: (data: { nick: string; message: string }) => void
  capNegotiated: (caps: string[]) => void

  // Standard replies
  error: (data: { code: string; command: string; message: string }) => void
  warn: (data: { code: string; command: string; message: string }) => void
  note: (data: { code: string; command: string; message: string }) => void

  // Monitor (friend list)
  monitorOnline: (data: { nick: string; user: string | null; host: string | null }) => void
  monitorOffline: (data: { nick: string }) => void
  monitorList: (data: { nicks: string[] }) => void
  monitorListEnd: (data: Record<string, never>) => void

  // Search results
  searchResults: (data: { messages: IRCMessage[] }) => void

  // WHOIS
  whois: (data: Record<string, string>) => void

  // Channel list (LIST)
  channelList: (channels: { name: string; userCount: number; topic: string }[]) => void

  /** What a bouncer says it holds behind itself — see `@shared/bouncer` */
  bouncerNetworks: (data: { networks: BouncerNetwork[] }) => void

  // Raw (for debug view)
  raw: (direction: 'in' | 'out', line: string) => void
}

export type TypedEventEmitter = EventEmitter & {
  on<K extends keyof ClientEvents>(event: K, listener: ClientEvents[K]): EventEmitter
  off<K extends keyof ClientEvents>(event: K, listener: ClientEvents[K]): EventEmitter
  emit<K extends keyof ClientEvents>(event: K, ...args: Parameters<ClientEvents[K]>): boolean
}

/**
 * High-level IRC client that wraps connection, state, and protocol handling.
 *
 * Usage:
 *   const client = new IRCClient(serverConfig)
 *   client.events.on('privmsg', (data) => { ... })
 *   client.connect()
 */
/**
 * How often to ask for our real nick back while we are on a fallback.
 *
 * Slow enough that a server will not read it as flooding, quick enough that a
 * handover between two devices resolves while the user is still watching.
 */
export const NICK_RECOVERY_INTERVAL_MS = 20_000

/**
 * Why we are in a channel.
 *
 * A `JOIN` for ourselves says where we now are and nothing about how we got
 * there, and the three ways are not the same thing at all:
 *
 *  - `user` — somebody asked for it: `/join`, a channel clicked in the list,
 *    an `irc://` link, `/cycle`. A decision, and the only one worth writing
 *    into the config that both devices read.
 *  - `dial` — this connection carrying out a list it already had: the
 *    auto-join at registration, a rejoin after a kick, a server's
 *    `draft/auto-join` hint. Not news; the list is where it came from.
 *  - `server` — nobody here asked at all. The server put us there.
 */
export type JoinReason = 'user' | 'dial' | 'server'

export class IRCClient {
  readonly config: ServerConfig
  readonly connection: IRCConnection
  readonly state: ConnectionState
  readonly events: TypedEventEmitter

  /** Set while we are on a fallback nick and still want our real one back */
  private nickRecovery: ReturnType<typeof setInterval> | null = null

  /** What we have sent a `JOIN` for and not yet seen come back — see [JoinReason] */
  private readonly asked = new Map<string, JoinReason>()

  constructor(config: ServerConfig) {
    this.config = config
    this.connection = new IRCConnection(config)
    this.state = new ConnectionState()
    this.events = new EventEmitter() as TypedEventEmitter
    this.catchErrors()

    this.state.desiredNick = config.nick
    this.state.username = config.username || config.nick
    this.state.realname = config.realname || config.nick

    // What came back from CAP negotiation, for the connection to consult when
    // it is about to end it — see `BOUNCER BIND` in `sendRaw`
    this.connection.negotiated = () => this.state.capabilities

    this.setupConnectionListeners()
  }

  // ── Public API ───────────────────────────────────────────────────

  /**
   * Connect to the server.
   */
  connect(): void {
    this.state.reset()
    this.state.registrationState = 'connecting'
    this.connection.connect()
  }

  /**
   * Disconnect from the server.
   */
  disconnect(reason?: string): void {
    this.connection.disconnect(reason)
  }

  /**
   * We are about to ask to be somewhere, and why — see [JoinReason].
   *
   * Every path that sends a `JOIN` says which kind it is. A path that forgets
   * to is read as the server having put us there, which is the safe way round:
   * the cost is a channel somebody joined not being added to their auto-join
   * list, against a config that grows by itself and cannot be pruned.
   */
  noteJoinRequest(channel: string, why: JoinReason): void {
    this.asked.set(this.state.casemap(channel), why)
  }

  /**
   * Why we are in this channel, asked once.
   *
   * `server` for a channel we never asked about: UnrealIRCd's `set::auto-join`,
   * services rejoining you where your account usually is, an operator's
   * `SAJOIN`, or a `+L` forward from a channel that was full.
   */
  takeJoinReason(channel: string): JoinReason {
    const key = this.state.casemap(channel)
    const why = this.asked.get(key)
    this.asked.delete(key)
    return why ?? 'server'
  }

  /**
   * Join a channel.
   *
   * The public one, which is to say the one every deliberate join goes
   * through: the composer's `/join` and the channel list.
   *
   * `why` is `user` because that is what those two are, and a `user` join is
   * written into the shared config and sealed into the vault — it reaches
   * every paired device and outlives the session. An `irc://` link passes
   * `dial` instead: anything can put one in front of somebody (a web page, a
   * message, a document), and a link that is one tap from rewriting the
   * channel list on all of your devices is too much for a link to be worth.
   * It still takes you there; it just does not decide for you.
   */
  join(channel: string, key?: string, why: JoinReason = 'user'): void {
    this.noteJoinRequest(channel, why)
    if (key) {
      this.connection.send('JOIN', channel, key)
    } else {
      this.connection.send('JOIN', channel)
    }
  }

  /**
   * Leave a channel.
   */
  part(channel: string, reason?: string): void {
    if (reason) {
      this.connection.send('PART', channel, reason)
    } else {
      this.connection.send('PART', channel)
    }
  }

  /**
   * Send a message to a channel or user.
   */
  say(target: string, message: string): void {
    // `TARGMAX=PRIVMSG:1` and a message to two people comes back `407 :Too
    // many recipients`, delivered to neither — so a list goes as the several
    // commands the server will actually accept.
    for (const group of groupTargets(target, targetMax(this.state.isupport, 'PRIVMSG'))) {
      for (const piece of splitToFit(message, lineBudget(this.state, 'PRIVMSG', group))) {
        this.connection.send('PRIVMSG', group, piece)
      }
      echoLocally(this, group, message, 'privmsg')
    }
  }

  /**
   * Send a NOTICE to a channel or user.
   */
  notice(target: string, message: string): void {
    for (const group of groupTargets(target, targetMax(this.state.isupport, 'NOTICE'))) {
      for (const piece of splitToFit(message, lineBudget(this.state, 'NOTICE', group))) {
        this.connection.send('NOTICE', group, piece)
      }
      echoLocally(this, group, message, 'notice')
    }
  }

  /**
   * Send a CTCP ACTION (/me).
   */
  action(target: string, text: string): void {
    // The CTCP wrapper costs bytes too, and a /me long enough to be refused is
    // refused just as completely as anything else.
    const budget = lineBudget(this.state, 'PRIVMSG', target) - '\x01ACTION \x01'.length
    for (const piece of splitToFit(text, budget)) {
      this.connection.send('PRIVMSG', target, `\x01ACTION ${piece}\x01`)
    }
    echoLocally(this, target, text, 'action')
  }

  /**
   * Change our nickname.
   */
  setNick(nick: string): void {
    this.state.desiredNick = nick
    this.state.pendingNick = nick
    this.connection.send('NICK', nick)
  }

  /**
   * Set or change the topic of a channel.
   */
  setTopic(channel: string, topic: string): void {
    this.connection.send('TOPIC', channel, topic)
  }

  /**
   * Kick a user from a channel.
   */
  kick(channel: string, nick: string, reason?: string): void {
    if (reason) {
      this.connection.send('KICK', channel, nick, reason)
    } else {
      this.connection.send('KICK', channel, nick)
    }
  }

  /**
   * Set a mode on a channel or user.
   */
  mode(target: string, mode: string, ...params: string[]): void {
    this.connection.send('MODE', target, mode, ...params)
  }

  /**
   * Send a WHOIS query.
   */
  whois(nick: string): void {
    this.connection.send('WHOIS', nick)
  }

  /**
   * Destroy the client — disconnect and clean up everything.
   */
  destroy(): void {
    this.stopNickRecovery()
    this.connection.destroy()
    this.events.removeAllListeners()
    this.catchErrors()
  }

  /**
   * Make sure something is always listening for `error`.
   *
   * Node treats `error` as special: emitting one with no listener does not
   * return false, it throws — and this emitter is the one every handler
   * reports a refusal on, from inside the socket's read loop, where a throw
   * takes the whole main process with it.
   *
   * The window is real rather than theoretical. `destroy` removes every
   * listener, including the manager's, and a line already in flight when a
   * network is dropped or handed to another device still runs its handlers.
   * Found by feeding every numeric a server could send through the dispatcher
   * with nothing attached.
   *
   * A floor, not a handler: whatever is actually interested attaches its own.
   */
  private catchErrors(): void {
    this.events.on('error', () => {})
  }

  /**
   * Keep asking for the nick we actually wanted.
   *
   * Landing on `kara_` is normal and temporary: the old session is in a ping
   * timeout, a netsplit is healing, or the other device has not finished
   * handing over. What is not acceptable is staying there — the fallback nick
   * follows the user around all evening and is not the name anyone knows them
   * by. So we ask again, quietly, until we get it.
   */
  startNickRecovery(): void {
    if (this.nickRecovery) return
    if (this.state.casemap(this.state.nick) === this.state.casemap(this.state.desiredNick)) return

    this.nickRecovery = setInterval(() => {
      if (this.state.registrationState !== 'connected') return
      if (this.state.casemap(this.state.nick) === this.state.casemap(this.state.desiredNick)) {
        this.stopNickRecovery()
        return
      }
      // A plain NICK: if it is still taken the server answers 433 and we are
      // no worse off than before.
      this.state.pendingNick = this.state.desiredNick
      this.connection.send('NICK', this.state.desiredNick)
    }, NICK_RECOVERY_INTERVAL_MS)
  }

  stopNickRecovery(): void {
    if (this.nickRecovery) clearInterval(this.nickRecovery)
    this.nickRecovery = null
  }

  // ── Internal setup ───────────────────────────────────────────────

  private setupConnectionListeners(): void {
    // Forward raw lines to the events emitter
    this.connection.on('raw', (direction, line) => {
      this.events.emit('raw', direction, line)
    })

    // When the socket connects, begin IRC registration
    this.connection.on('connected', () => {
      this.state.registrationState = 'registering'
      this.beginRegistration()
    })

    // Route parsed messages through the handler system
    this.connection.on('message', (msg: IRCMessage) => {
      // A message inside a batch we handle ourselves is collected, not acted
      // on: replayed history must not drive live state.
      if (checkBatchMembership(this, msg)) return
      dispatchMessage(this, msg)
    })

    this.connection.on('reconnecting', (delayMs) => this.events.emit('reconnecting', delayMs))
    this.connection.on('certificate', (problem) => this.events.emit('certificate', problem))

    this.connection.on('disconnected', (reason) => {
      this.state.registrationState = 'disconnected'
      this.events.emit('disconnected', reason)
    })

    this.connection.on('error', (err) => {
      this.events.emit('connectionError', err)
    })
  }

  /**
   * Begin IRC connection registration.
   *
   * Order:
   * 1. CAP LS 302 (request capability listing)
   * 2. PASS (if server password configured)
   * 3. NICK
   * 4. USER
   *
   * CAP negotiation runs concurrently — we send CAP LS then
   * continue with NICK/USER. The server holds registration
   * until we send CAP END.
   */
  private beginRegistration(): void {
    // Start capability negotiation
    this.connection.send('CAP', 'LS', '302')
    this.state.capNegotiating = true

    // Server password
    //
    // A password that is stored and cannot be read back is not one. Sending
    // nothing is right — the network will refuse the connection and say so,
    // which is honest — but the reason has to reach the user, or the fix
    // (type it again) is invisible.
    if (this.config.unreadableSecrets?.includes('password')) {
      this.events.emit('error', {
        code: 'SECRET',
        command: 'PASS',
        message:
          'The saved password for this network could not be read — it was encrypted ' +
          'by a keyring this computer no longer has. Enter it again in the network settings.'
      })
    } else if (this.config.password) {
      this.connection.send('PASS', this.config.password)
    }

    // NICK and USER
    this.connection.send('NICK', this.state.desiredNick)
    this.state.nick = this.state.desiredNick
    this.connection.send('USER', this.state.username, '0', '*', this.state.realname)
  }
}
