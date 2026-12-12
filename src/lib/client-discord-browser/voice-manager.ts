/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import { SocketState, type AudioSettings, type VoiceReceivePayload } from './types'
import type { GatewaySocket } from './gateway-socket'
import EventEmitter from 'eventemitter3'
import {
	GatewayDispatchEvents,
	GatewayOpcodes,
	type GatewayReceivePayload
} from 'discord-api-types/v10'
import { VoiceOpcodes } from 'discord-api-types/voice'
import { VoiceSocket } from './voice-socket'
import { VoiceRTC } from './voice-rtc'
import { VoiceManagerConnectionError } from './errors'

export type VoiceManagerState = keyof typeof VoiceManagerState
export const VoiceManagerState = {
	INITIAL: 'INITIAL',
	CONNECTING: 'CONNECTING',
	CONNECTED: 'CONNECTED',
	RECONNECTING: 'RECONNECTING',
	DISCONNECTED: 'DISCONNECTED',
	FAILED: 'FAILED'
} as const

export interface VoiceManager extends EventEmitter {
	on(event: 'state', listener: (state: VoiceManagerState) => void): this
	on(event: '', listener: () => void): this
	emit(event: 'state', state: VoiceManagerState): boolean
	emit(event: ''): boolean
}

export class VoiceManager extends EventEmitter {
	private readonly debug?: (...args: unknown[]) => void

	private readonly ac: AudioContext
	private readonly dst_i: MediaStreamAudioDestinationNode
	private readonly src_i: MediaStreamAudioSourceNode
	private readonly dst_o: MediaStreamAudioDestinationNode
	private readonly src_o: MediaStreamAudioSourceNode

	public get dst() {
		return this.dst_i
	}

	public get src() {
		return this.src_o
	}

	private gateway: GatewaySocket
	private voice?: VoiceSocket
	private rtc?: VoiceRTC

	private guild_id: string | null = null
	private channel_id: string | null = null
	private self_mute = false
	private self_deaf = false

	private audio_settings: AudioSettings
	private speaking = false

	private ssrc?: number

	private session_id?: string
	private server?: { endpoint: string; token: string }
	private reconnect_attempts = 0

	private _state: VoiceManagerState = VoiceManagerState.INITIAL

	public get state() {
		return this._state
	}

	constructor(params: {
		ac: AudioContext
		gateway_socket: GatewaySocket
		audio_settings?: Partial<AudioSettings>
		debug?: boolean
	}) {
		super()
		const { ac, gateway_socket, debug, audio_settings } = params

		this.debug = !debug ? undefined : (...args) => console.debug('[Voice Manager]', ...args)

		this.ac = ac
		this.dst_i = this.ac.createMediaStreamDestination()
		this.src_i = this.ac.createMediaStreamSource(this.dst_i.stream)
		this.dst_o = this.ac.createMediaStreamDestination()
		this.src_o = this.ac.createMediaStreamSource(this.dst_o.stream)

		this.gateway = gateway_socket
		this.gateway.on('packet', (p) => this.onGatewayPacket(p))
		this.gateway.on('state', (state) => {
			if (this.channel_id && (state === 'DONE' || state === 'FAILED'))
				this.reset(state === 'FAILED')
		})

		this.audio_settings = {
			stereo: audio_settings?.stereo ?? false,
			bitrate_kbps: audio_settings?.bitrate_kbps ?? 64,
			mode: audio_settings?.mode ?? 'sendonly'
		}

		this.on('state', (s) => {
			this._state = s
			this.debug?.(`State Update: ${s}`)
		})
	}

	/** Audio settings apply on the next connection. */
	public update(params: {
		guild_id?: string | null
		channel_id?: string | null
		self_mute?: boolean
		self_deaf?: boolean
		speaking?: boolean
		audio_settings?: Partial<AudioSettings>
	}) {
		if (this.gateway.state !== SocketState.READY) {
			throw new VoiceManagerConnectionError('Gateway not ready.')
		}

		const { guild_id, channel_id, audio_settings, speaking, self_deaf, self_mute } = params
		if (audio_settings) this.audio_settings = { ...this.audio_settings, ...audio_settings }
		if (speaking !== undefined) this.speaking = speaking
		if (self_mute !== undefined) this.self_mute = self_mute
		if (self_deaf !== undefined) this.self_deaf = self_deaf

		if (channel_id === null || guild_id === null) return this.disconnect()
		if (channel_id && channel_id !== this.channel_id) {
			this.closeConnection()
			this.channel_id = channel_id
			this.guild_id = guild_id ?? this.guild_id
			this.session_id = undefined
			this.server = undefined
			this.reconnect_attempts = 0
			this.emit('state', VoiceManagerState.CONNECTING)
		} else if (speaking !== undefined) this.sendSpeaking()

		if (channel_id || self_mute !== undefined || self_deaf !== undefined) {
			this.sendVoiceState(this.channel_id)
		}
	}

	private sendVoiceState(channel_id: string | null) {
		if (!this.guild_id || this.gateway.state !== SocketState.READY) return
		this.gateway.sendPacket({
			op: GatewayOpcodes.VoiceStateUpdate,
			d: {
				guild_id: this.guild_id,
				channel_id,
				self_mute: this.self_mute,
				self_deaf: this.self_deaf
			}
		})
	}

	private onGatewayPacket(packet: GatewayReceivePayload) {
		if (!this.channel_id) return
		// Discord may send these two events in either order. The voice session ID
		// belongs to our voice state, and the MLS group ID is the channel snowflake.
		switch (packet.t) {
			case GatewayDispatchEvents.VoiceStateUpdate: {
				const { channel_id, guild_id, user_id, session_id } = packet.d
				if (user_id !== this.gateway.identity?.id || guild_id !== this.guild_id) return
				if (!channel_id) return this.reset()
				if (channel_id !== this.channel_id || session_id === this.session_id) return
				this.session_id = session_id
				break
			}
			case GatewayDispatchEvents.VoiceServerUpdate: {
				const { endpoint, guild_id, token } = packet.d
				if (guild_id !== this.guild_id) return
				this.server = endpoint ? { endpoint, token } : undefined
				if (!endpoint) {
					this.closeConnection()
					this.emit('state', VoiceManagerState.RECONNECTING)
					return
				}
				break
			}
			default:
				return
		}
		this.initConnection()
	}

	private async initConnection() {
		const { server, session_id, guild_id, channel_id } = this
		const user_id = this.gateway.identity?.id
		if (!server || !guild_id || !channel_id || !user_id || !session_id) return
		this.closeConnection()
		let rtc: VoiceRTC | undefined
		try {
			rtc = new VoiceRTC({ ac: this.ac, debug: !!this.debug })
			this.rtc = rtc
			rtc.on('error', (err) => this.fail(err))
			rtc.on('state', () => this.updateState())
			this.src_i.connect(rtc.dst)
			rtc.src.connect(this.dst_o)

			const offer = await rtc.init({
				audio_settings: this.audio_settings,
				userId: user_id,
				channelId: channel_id
			})
			if (rtc !== this.rtc) return
			this.ssrc = offer.ssrc
			const voice = new VoiceSocket({
				user_id,
				session_id,
				guild_id,
				channel_id,
				address: server.endpoint,
				token: server.token,
				debug: !!this.debug
			})
			this.voice = voice
			voice.on('state', () => this.updateState())
			voice.on('packet', (packet) => {
				if (packet.op === VoiceOpcodes.Ready) {
					voice.sendSelectProtocol(offer.select_protocol_sdp, offer.codecs)
				} else this.onVoicePacket(packet)
			})
			rtc.on('packet', (packet) => {
				if (voice.state !== SocketState.READY) return
				if (packet.d instanceof Uint8Array) voice.sendBinary(packet.op, packet.d)
				else voice.sendPacket(packet)
			})
		} catch (err) {
			if (rtc === this.rtc) this.fail(err)
		}
	}

	private updateState() {
		const rtc = this.rtc?.state
		const voice = this.voice?.state
		if (!rtc || !voice) return
		if (voice === 'DONE' || voice === 'FAILED') return this.reset(voice === 'FAILED')
		if (rtc === 'failed') {
			if (this.reconnect_attempts++ >= 2) return this.reset(true)
			this.emit('state', VoiceManagerState.RECONNECTING)
			return this.initConnection()
		}
		if (voice === 'RESUMING' || rtc === 'disconnected') {
			this.emit('state', VoiceManagerState.RECONNECTING)
		} else if (rtc === 'connected') {
			this.reconnect_attempts = 0
			this.emit('state', VoiceManagerState.CONNECTED)
		} else {
			this.emit('state', VoiceManagerState.CONNECTING)
		}
	}

	private onVoicePacket(packet: VoiceReceivePayload) {
		const rtc = this.rtc
		if (!rtc) return
		switch (packet.op) {
			case VoiceOpcodes.SessionDescription:
				rtc.onVoicePacket(packet)
				rtc.setDiscordSDP(packet.d.sdp)
				this.sendSpeaking()
				break
			case VoiceOpcodes.Resumed:
				this.sendSpeaking()
				break
			case VoiceOpcodes.Speaking:
			case VoiceOpcodes.ClientConnect: {
				const { user_id } = packet.d
				const ssrc = packet.op === VoiceOpcodes.Speaking ? packet.d.ssrc : packet.d.audio_ssrc
				if (user_id && user_id !== this.gateway.identity?.id)
					rtc.addUserAudioReceiver(user_id, ssrc)
				break
			}
			case VoiceOpcodes.ClientDisconnect:
				rtc.stopUserAudioReceiver(packet.d.user_id)
				rtc.onVoicePacket(packet)
				break
			default:
				if (packet.op === 11 || packet.op >= 21) rtc.onVoicePacket(packet)
		}
	}

	private sendSpeaking() {
		if (this.voice?.state !== SocketState.READY) return
		this.voice.sendPacket({
			op: VoiceOpcodes.Speaking,
			d: { speaking: this.speaking ? 1 : 0, delay: 0, ssrc: this.ssrc }
		})
	}

	private closeConnection() {
		if (this.rtc) {
			this.rtc.removeAllListeners()
			this.src_i.disconnect(this.rtc.dst)
			this.rtc.src.disconnect(this.dst_o)
			this.rtc.close()
			this.rtc = undefined
		}
		const voice = this.voice
		this.voice = undefined
		voice?.destroy()
		voice?.removeAllListeners()
	}

	private fail(error: unknown) {
		console.error('[Voice Manager] Connection failed', error)
		this.reset(true)
	}

	private reset(failed = false) {
		if (failed) this.sendVoiceState(null)
		this.closeConnection()
		this.guild_id = null
		this.channel_id = null
		this.session_id = undefined
		this.server = undefined
		this.emit('state', failed ? VoiceManagerState.FAILED : VoiceManagerState.DISCONNECTED)
	}

	public disconnect() {
		this.sendVoiceState(null)
		this.reset()
	}
}
