import type { Decryptor, Encryptor, MainModule, Session } from '../../../vendor/libdave/libdave'
import type { VoiceReceivePayload } from './types'

export type DaveResponse =
	| { op: 26 | 28; d: Uint8Array }
	| { op: 23 | 31; d: { transition_id: number } }

type Transition = { version: number; key: ReturnType<Session['GetKeyRatchet']> }

/** One MLS group per voice connection. All calls run serially in the audio worker. */
export class DaveSession {
	private readonly load: () => Promise<MainModule>
	private dave!: MainModule
	private externalSender?: Uint8Array
	private readonly selfId: string
	private readonly channelId: bigint
	private readonly ssrc: number
	private readonly send: (packet: DaveResponse) => void
	private session!: Session
	private encryptor!: Encryptor
	private readonly decryptors = new Map<string, Decryptor>()
	private readonly transitions = new Map<number, Transition>()
	private receiveVersion?: number
	public ready = false

	constructor(
		load: () => Promise<MainModule>,
		selfId: string,
		channelId: string,
		ssrc: number,
		send: (packet: DaveResponse) => void
	) {
		this.load = load
		this.selfId = selfId
		this.channelId = BigInt(channelId)
		this.ssrc = ssrc
		this.send = send
	}

	public async init() {
		const dave = await this.load()
		this.dave = dave
		// Previous-epoch packets are expected when joining. The worker reports
		// sustained frame errors and the Session callback reports MLS errors.
		dave.SetLogSeverity(dave.LoggingSeverity.LS_NONE)
		this.session = new dave.Session('', '', (source: string) =>
			console.warn('[DAVE] MLS error', source)
		)
		this.encryptor = new dave.Encryptor()
		this.encryptor.AssignSsrcToCodec(this.ssrc, dave.Codec.Opus)
	}

	public async handle({ op, d }: VoiceReceivePayload) {
		switch (op) {
			case 4: // Session description
				if (d.dave_protocol_version === 0) this.prepare(0, 0)
				else this.initGroup(d.dave_protocol_version)
				break
			case 11: // Only the authenticated client list may authorize MLS participants.
				this.addUsers(d.user_ids)
				break
			case 13:
				this.session.RemoveRecognizedUser(d.user_id)
				this.decryptors.get(d.user_id)?.delete()
				this.decryptors.delete(d.user_id)
				break
			case 21:
				this.prepare(d.transition_id, d.protocol_version)
				break
			case 22:
				this.execute(d.transition_id)
				break
			case 24:
				if (Number(d.epoch) === 1) this.initGroup(d.protocol_version)
				break
			case 25:
				this.externalSender = d
				this.session.SetExternalSender(d)
				break
			case 27: {
				const commit = this.session.ProcessProposals(d)
				if (commit) this.send({ op: 28, d: new Uint8Array(commit) })
				break
			}
			case 29:
			case 30: {
				// The binary gateway header has already been stripped, leaving a big-endian ID.
				const id = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint16(0)
				const message = d.subarray(2)
				const version = this.session.GetProtocolVersion()
				let joined
				try {
					if (op === 29) {
						const commit = this.session.ProcessCommit(message)
						if (commit.ignored) return
						joined = commit.rosterUpdate
					} else {
						joined = this.session.ProcessWelcome(message)
					}
				} catch (err) {
					if (!(err instanceof WebAssembly.RuntimeError)) throw err
					// A malformed MLS message can abort the WASM runtime instead of
					// returning a failure. Never call into the aborted instance again.
					this.ready = false
					const user_ids = [...this.decryptors.keys()]
					this.decryptors.clear()
					this.receiveVersion = undefined
					await this.init()
					if (this.externalSender) this.session.SetExternalSender(this.externalSender)
					this.addUsers(user_ids)
				}
				if (joined) this.prepare(id, this.session.GetProtocolVersion())
				else {
					this.ready = false
					this.encryptor.SetKeyRatchet(null)
					this.send({ op: 31, d: { transition_id: id } })
					this.initGroup(version)
				}
				break
			}
		}
	}

	private addUsers(ids: string[]) {
		for (const id of ids) {
			if (id === this.selfId || this.decryptors.has(id)) continue
			this.session.AddRecognizedUser(id)
			const decryptor = new this.dave.Decryptor()
			this.decryptors.set(id, decryptor)
			if (this.receiveVersion !== undefined)
				this.prepareReceiver(id, decryptor, this.receiveVersion)
		}
	}

	private initGroup(version: number) {
		if (version !== 1) throw new Error('Unsupported DAVE version')
		this.transitions.clear()
		this.session.Init(version, this.channelId, this.selfId, null)
		const key = this.session.GetMarshalledKeyPackage()
		if (!key.byteLength) throw new Error('Failed to create MLS key package')
		this.send({ op: 26, d: new Uint8Array(key) })
	}

	private prepareReceiver(id: string, decryptor: Decryptor, version: number) {
		decryptor.TransitionToPassthroughMode(version === 0)
		decryptor.TransitionToKeyRatchet(version === 0 ? null : this.session.GetKeyRatchet(id))
	}

	// Receivers accept the next epoch immediately. Keep sending on the old epoch
	// until the gateway tells everyone to switch, except for initialization (ID 0).
	private prepare(id: number, version: number) {
		if (version !== 0 && version !== 1) throw new Error('Unsupported DAVE transition')
		this.receiveVersion = version
		for (const [userId, decryptor] of this.decryptors)
			this.prepareReceiver(userId, decryptor, version)
		const key = version === 0 ? null : this.session.GetKeyRatchet(this.selfId)
		this.transitions.set(id, { version, key })
		if (id === this.dave.kInitTransitionId) this.execute(id)
		else this.send({ op: 23, d: { transition_id: id } })
	}

	private execute(id: number) {
		const transition = this.transitions.get(id)
		if (!transition) return
		this.transitions.delete(id)
		const { version, key } = transition
		if (version === 0) this.session.Reset()
		this.encryptor.SetPassthroughMode(version === 0)
		this.encryptor.SetKeyRatchet(key)
		this.ready = version === 0 || !!key
	}

	public encrypt(data: ArrayBuffer) {
		if (this.ready) return this.transform(data)
	}

	public decrypt(userId: string, data: ArrayBuffer) {
		const decryptor = this.decryptors.get(userId)
		if (decryptor) return this.transform(data, decryptor)
	}

	// libdave's WASM bindings operate in place. Copy the result before releasing
	// the allocation, and never forward a frame that failed authentication.
	private transform(data: ArrayBuffer, decryptor?: Decryptor) {
		const { dave, encryptor } = this
		const audio = dave.MediaType.Audio
		const size = data.byteLength
		if (!size) return
		const capacity = decryptor
			? Math.max(size, decryptor.GetMaxPlaintextByteSize(audio, size))
			: encryptor.GetMaxCiphertextByteSize(audio, size)
		const ptr = dave._malloc(capacity)
		if (!ptr) throw new Error('DAVE audio buffer allocation failed')
		try {
			dave.HEAPU8.set(new Uint8Array(data), ptr)
			const written = decryptor
				? decryptor.Decrypt(audio, ptr, size, capacity)
				: encryptor.Encrypt(audio, this.ssrc, ptr, size, capacity)
			if (written > 0) return dave.HEAPU8.slice(ptr, ptr + written).buffer
		} finally {
			dave._free(ptr)
		}
	}

	public close() {
		this.ready = false
		this.encryptor.delete()
		for (const decryptor of this.decryptors.values()) decryptor.delete()
		this.decryptors.clear()
		this.transitions.clear()
		this.session.delete()
	}
}
