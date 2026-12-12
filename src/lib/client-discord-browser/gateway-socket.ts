/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
/* eslint-disable @typescript-eslint/no-explicit-any */
import EventEmitter from 'eventemitter3'
import { SocketState } from './types'
import { GatewaySocketError, GatewaySocketInitError, GatewaySocketNotReadyError } from './errors'
import {
	type GatewayHeartbeat,
	type GatewayIdentify,
	type GatewayReceivePayload,
	type GatewayResume,
	GatewayOpcodes
} from 'discord-api-types/gateway'
import {
	type GatewayDispatchPayload,
	type GatewayIdentifyProperties,
	type GatewayPresenceUpdateData,
	PresenceUpdateStatus,
	GatewayDispatchEvents,
	GatewayCloseCodes,
	type GatewaySendPayload
} from 'discord-api-types/v10'
import { wait } from '$lib/utils/wait'

const RECONNECTABLE_CLOSE_CODES = [
	1005, // No Status Rcvd
	1006, // Abnormal Closure
	GatewayCloseCodes.UnknownError,
	GatewayCloseCodes.UnknownOpcode,
	GatewayCloseCodes.DecodeError,
	GatewayCloseCodes.NotAuthenticated,
	GatewayCloseCodes.AlreadyAuthenticated,
	GatewayCloseCodes.InvalidSeq,
	GatewayCloseCodes.RateLimited,
	GatewayCloseCodes.SessionTimedOut
] as const

export interface GatewaySocket extends EventEmitter {
	on(event: 'packet', listener: (packet: any) => void): this
	on(event: 'state', listener: (state: SocketState) => void): this
	emit(event: 'packet', packet: any): boolean
	emit(event: 'state', state: SocketState): boolean
}

export class GatewaySocket extends EventEmitter {
	private ws!: WebSocket

	private heartbeat_timeout?: number
	private awaiting_heartbeat_ack = false
	private last_sequence_number: number | null = null

	private resume_timeout?: number
	private resume_attempts = 0

	private _state: SocketState = SocketState.INITIAL

	public get state() {
		return this._state
	}

	private connection_data: {
		token: string
		initial_gateway_url: string
		resume_gateway_url?: string
		max_resume_attempts: number
		session_id?: string
		intents: number
		properties: GatewayIdentifyProperties
	} = {
		token: '',
		max_resume_attempts: 3,
		initial_gateway_url: 'gateway.discord.gg',
		intents: 0,
		properties: {
			os: 'linux',
			browser: '',
			device: ''
		}
	}

	private initial_presence: GatewayPresenceUpdateData = {
		since: 0,
		activities: [],
		status: PresenceUpdateStatus.Online,
		afk: false
	}

	private _identity?: {
		id: string
		username: string
		discriminator: string
		user_bot: boolean
	} = undefined

	public get session_id() {
		return this.connection_data.session_id
	}

	public get identity() {
		return this._identity
	}

	private readonly debug?: (...args: any) => void

	constructor(params: {
		token: string
		intents: number
		properties?: GatewayIdentifyProperties
		presence?: GatewayPresenceUpdateData
		max_resume_attempts?: number
		initial_gateway_url?: string
		debug?: boolean
	}) {
		super()
		const {
			token,
			intents,
			properties,
			presence,
			max_resume_attempts,
			initial_gateway_url,
			debug
		} = params

		this.debug = !debug ? undefined : (...args) => console.debug('[Gateway Socket]', ...args)

		this.connection_data.token = token
		this.connection_data.intents = intents
		if (initial_gateway_url) this.connection_data.initial_gateway_url = initial_gateway_url
		if (max_resume_attempts) this.connection_data.max_resume_attempts = max_resume_attempts
		if (properties) this.connection_data.properties = properties
		if (presence) this.initial_presence = presence

		this.on('packet', (p) => this.onPacket(p))
		this.on('state', (s) => {
			this._state = s
			this.debug?.(`State Update: ${s}`)
		})
	}

	public init() {
		if (['INITIALISING', 'READY', 'RESUMING'].includes(this.state)) {
			throw new GatewaySocketInitError('Socket State is either INITIALISING, READY or RESUMING.')
		}

		this.emit('state', SocketState.INITIALISING)
		this.openSocket(`wss://${this.connection_data.initial_gateway_url}/?v=10&encoding=json`)
	}

	private openSocket(address: string) {
		if (
			this.ws &&
			(this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
		) {
			throw new GatewaySocketError('Socket is already open or connecting.')
		}

		this.debug?.('Opening. Address:', address)

		this.ws = new WebSocket(address)
		this.ws.onmessage = (e) => this.onMessage(e)
		this.ws.onopen = () => {
			if (this.state !== SocketState.RESUMING) return

			this.sendPacket({
				op: GatewayOpcodes.Resume,
				d: {
					token: this.connection_data.token,
					seq: this.last_sequence_number!,
					session_id: this.connection_data.session_id!
				}
			} satisfies GatewayResume)

			this.resume_timeout = window.setTimeout(() => this.destroy(true), 5000)
		}

		this.ws.onclose = (e) => {
			clearTimeout(this.heartbeat_timeout)
			clearTimeout(this.resume_timeout)
			this.debug?.('Closed with code', e.code)
			if (['DONE', 'FAILED'].includes(this.state)) return

			if (RECONNECTABLE_CLOSE_CODES.includes(e.code)) {
				this.doResume()
				return
			}

			this.destroy(e.code === GatewayCloseCodes.AuthenticationFailed)
		}
	}

	private onMessage(e: MessageEvent<string>) {
		let packet: GatewayReceivePayload
		try {
			packet = JSON.parse(e.data)
		} catch {
			this.debug?.('Invalid JSON packet')
			return
		}
		this.debug?.('Received opcode', packet.op, packet.t)
		this.emit('packet', packet)
	}

	public sendPacket(packet: GatewaySendPayload) {
		if (this.ws.readyState !== WebSocket.OPEN) {
			throw new GatewaySocketNotReadyError('Unable to send packet.')
		}

		try {
			this.debug?.('Sending opcode', packet.op)
			this.ws.send(JSON.stringify(packet))
		} catch (err) {
			this.debug?.('Error Sending Packet:', err)
		}
	}

	private onPacket(packet: GatewayReceivePayload) {
		switch (packet.op) {
			case GatewayOpcodes.Heartbeat: {
				this.sendHeartbeat()
				break
			}

			case GatewayOpcodes.Hello: {
				this.startHeartbeat(packet.d.heartbeat_interval)
				if (this.state === SocketState.INITIALISING) this.sendIdentification()
				break
			}

			case GatewayOpcodes.HeartbeatAck: {
				this.awaiting_heartbeat_ack = false
				break
			}

			case GatewayOpcodes.InvalidSession: {
				if (packet.d === true) this.ws.close(4000, 'Resume requested')
				else this.destroy()
				break
			}

			case GatewayOpcodes.Reconnect: {
				this.ws.close(4000, 'Reconnect requested')
				break
			}

			case GatewayOpcodes.Dispatch: {
				this.onDispatch(packet)
				break
			}
		}
	}

	private onDispatch(packet: GatewayDispatchPayload) {
		this.last_sequence_number = packet.s
		switch (packet.t) {
			case GatewayDispatchEvents.Ready: {
				const {
					resume_gateway_url,
					session_id,
					user: { id, username, discriminator, bot }
				} = packet.d

				this.connection_data.resume_gateway_url = resume_gateway_url
				this.connection_data.session_id = session_id
				this._identity = { id, username, discriminator, user_bot: !bot }

				this.emit('state', SocketState.READY)
				break
			}
			case GatewayDispatchEvents.Resumed: {
				clearTimeout(this.resume_timeout)
				this.resume_attempts = 0
				this.emit('state', SocketState.READY)
			}
		}
	}

	private sendHeartbeat() {
		this.awaiting_heartbeat_ack = true
		this.sendPacket({
			op: GatewayOpcodes.Heartbeat,
			d: this.last_sequence_number
		} satisfies GatewayHeartbeat)
	}

	private startHeartbeat(interval: number) {
		clearTimeout(this.heartbeat_timeout)
		this.awaiting_heartbeat_ack = false
		const tick = () => {
			if (this.ws.readyState !== WebSocket.OPEN) return
			if (this.awaiting_heartbeat_ack) {
				this.ws.close(4000, 'Heartbeat timeout')
				return
			}
			this.sendHeartbeat()
			this.heartbeat_timeout = window.setTimeout(tick, interval)
		}
		// Only the initial heartbeat is jittered.
		this.heartbeat_timeout = window.setTimeout(tick, interval * Math.random())
	}

	private sendIdentification() {
		this.debug?.('Sending Identification')

		this.sendPacket({
			op: GatewayOpcodes.Identify,
			d: {
				token: this.connection_data.token,
				intents: this.connection_data.intents,
				properties: this.connection_data.properties,
				presence: this.initial_presence
			}
		} satisfies GatewayIdentify)
	}

	private async doResume() {
		const { max_resume_attempts, resume_gateway_url, session_id } = this.connection_data

		if (this.resume_attempts === max_resume_attempts) {
			this.debug?.(`Max resume attempts (${max_resume_attempts}) reached.`)
			this.destroy(true)
			return
		}

		if (this.last_sequence_number === null || !resume_gateway_url || !session_id) {
			this.debug?.('Lacking necessary data to resume.')
			this.destroy(true)
			return
		}

		this.emit('state', SocketState.RESUMING)
		const delay = this.resume_attempts++ * 1000
		if (delay) await wait(delay)
		if (this.state === SocketState.RESUMING) {
			this.openSocket(`${resume_gateway_url}/?v=10&encoding=json`)
		}
	}

	public destroy(failed?: boolean) {
		if (['DONE', 'FAILED'].includes(this.state)) return
		clearTimeout(this.heartbeat_timeout)
		clearTimeout(this.resume_timeout)
		this.emit('state', failed ? SocketState.FAILED : SocketState.DONE)
		this.debug?.('Destroying. Reason:', this.state)
		this.ws.close(1_000)
	}
}
