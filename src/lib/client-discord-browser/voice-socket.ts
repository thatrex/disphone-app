/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import EventEmitter from 'eventemitter3'
import { type Codecs, SocketState, type VoiceReceivePayload } from './types'
import { VoiceCloseCodes, VoiceOpcodes } from 'discord-api-types/voice'
import { wait } from '$lib/utils/wait'
import { VoiceSocketError, VoiceSocketNotReadyError } from './errors'

const RESUMABLE_CLOSE_CODES = [
	1005, // No status received
	1006, // Abnormal closure
	4000, // Unknown error or local heartbeat timeout
	VoiceCloseCodes.VoiceServerCrashed
]

interface VoiceConnectionData {
	address: string
	guild_id: string
	channel_id: string
	user_id: string
	session_id: string
	token: string
}

export interface VoiceSocket extends EventEmitter {
	on(event: 'packet', listener: (packet: VoiceReceivePayload) => void): this
	on(event: 'state', listener: (state: SocketState) => void): this
	emit(event: 'packet', packet: VoiceReceivePayload): boolean
	emit(event: 'state', state: SocketState): boolean
}

export class VoiceSocket extends EventEmitter {
	private ws!: WebSocket
	private heartbeat_interval?: number
	private missed_heartbeats = 0
	private last_sequence_number = -1
	private resume_attempts = 0
	private resume_timeout?: number

	private _state: SocketState = SocketState.INITIAL

	public get state() {
		return this._state
	}

	private readonly connection_data: VoiceConnectionData
	private readonly debug?: (...args: unknown[]) => void

	constructor(params: VoiceConnectionData & { debug?: boolean }) {
		super()

		this.debug = !params.debug ? undefined : (...args) => console.debug('[Voice Socket]', ...args)
		this.connection_data = params

		this.on('packet', (p) => this.onPacket(p))
		this.on('state', (s) => {
			this._state = s
			this.debug?.(`State Update: ${s}`)
		})

		this.emit('state', SocketState.INITIALISING)
		this.openSocket()
	}

	private openSocket() {
		if (
			this.ws &&
			(this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
		) {
			throw new VoiceSocketError('Socket is already open or connecting.')
		}

		this.ws = new WebSocket(`wss://${this.connection_data.address}/?v=8`)
		// ArrayBuffers are available synchronously, preserving order with JSON transitions.
		this.ws.binaryType = 'arraybuffer'
		this.ws.onmessage = (e) => this.onMessage(e.data)
		this.ws.onopen = () => {
			if (this.state !== SocketState.RESUMING) return

			const { guild_id: server_id, channel_id, session_id, token } = this.connection_data
			this.sendPacket({
				op: VoiceOpcodes.Resume,
				d: { server_id, channel_id, session_id, token, seq_ack: this.last_sequence_number }
			})

			this.resume_timeout = window.setTimeout(() => this.destroy(true), 5000)
		}

		this.ws.onclose = async (e) => {
			clearInterval(this.heartbeat_interval)
			clearTimeout(this.resume_timeout)
			this.debug?.('Closed with code', e.code)
			if (['DONE', 'FAILED'].includes(this.state)) return

			if (
				this.state !== SocketState.INITIALISING &&
				RESUMABLE_CLOSE_CODES.includes(e.code) &&
				this.resume_attempts < 3
			) {
				this.emit('state', SocketState.RESUMING)
				const delay = this.resume_attempts++ * 1000
				if (delay) await wait(delay)
				if (this.state === SocketState.RESUMING) this.openSocket()
				return
			}

			this.destroy(e.code !== 1000 && e.code !== VoiceCloseCodes.Disconnected)
		}
	}

	private onMessage(data: string | ArrayBuffer) {
		let packet: VoiceReceivePayload
		if (typeof data === 'string') {
			try {
				packet = JSON.parse(data)
			} catch {
				this.debug?.('Invalid JSON packet')
				return
			}
			if (typeof packet.seq === 'number') this.last_sequence_number = packet.seq
		} else {
			// Server binary frames have a big-endian uint16 sequence, then one opcode byte.
			if (data.byteLength < 3) return
			const view = new DataView(data)
			this.last_sequence_number = view.getUint16(0)
			const op = view.getUint8(2)
			if (op !== 25 && op !== 27 && op !== 29 && op !== 30) return
			packet = { op, d: new Uint8Array(data, 3) }
		}

		this.debug?.('Received opcode', packet.op)
		this.emit('packet', packet)
	}

	public sendPacket(packet: { op: number; d: unknown }) {
		if (this.ws.readyState !== WebSocket.OPEN) {
			throw new VoiceSocketNotReadyError('Unable to send voice packet.')
		}

		this.debug?.('Sending opcode', packet.op)
		this.ws.send(JSON.stringify(packet))
	}

	public sendBinary(op: number, data: Uint8Array) {
		if (this.ws.readyState !== WebSocket.OPEN) {
			throw new VoiceSocketNotReadyError('Unable to send binary voice packet.')
		}

		// Client frames omit the sequence, unlike server frames.
		const frame = new Uint8Array(1 + data.byteLength)
		frame[0] = op
		frame.set(data, 1)
		this.debug?.('Sending binary opcode', op)
		this.ws.send(frame)
	}

	private onPacket(packet: VoiceReceivePayload) {
		switch (packet.op) {
			case VoiceOpcodes.Hello: {
				this.startHeartbeat(packet.d.heartbeat_interval)
				if (this.state === SocketState.INITIALISING) this.sendIdentification()
				break
			}

			case VoiceOpcodes.Ready:
			case VoiceOpcodes.Resumed: {
				clearTimeout(this.resume_timeout)
				this.resume_attempts = 0
				this.emit('state', SocketState.READY)
				break
			}

			case VoiceOpcodes.HeartbeatAck: {
				this.missed_heartbeats = 0
				break
			}
		}
	}

	private startHeartbeat(interval: number) {
		clearInterval(this.heartbeat_interval)
		this.missed_heartbeats = 0
		this.heartbeat_interval = window.setInterval(() => {
			if (this.ws.readyState !== WebSocket.OPEN) return
			if (this.missed_heartbeats > 2) {
				this.ws.close(4000, 'Heartbeat timeout')
				return
			}
			this.missed_heartbeats++
			this.sendPacket({
				op: VoiceOpcodes.Heartbeat,
				d: { t: Date.now(), seq_ack: this.last_sequence_number }
			})
		}, interval)
	}

	private sendIdentification() {
		const { guild_id: server_id, channel_id, session_id, token, user_id } = this.connection_data
		this.sendPacket({
			op: VoiceOpcodes.Identify,
			d: {
				server_id,
				channel_id,
				user_id,
				session_id,
				token,
				video: false,
				max_dave_protocol_version: 1
			}
		})
	}

	public sendSelectProtocol(sdp: string, codecs: Codecs) {
		this.sendPacket({
			op: VoiceOpcodes.SelectProtocol,
			d: {
				protocol: 'webrtc',
				data: sdp,
				sdp,
				codecs
			}
		})
	}

	public destroy(failed?: boolean) {
		if (['DONE', 'FAILED'].includes(this.state)) return
		clearInterval(this.heartbeat_interval)
		clearTimeout(this.resume_timeout)
		this.emit('state', failed ? SocketState.FAILED : SocketState.DONE)
		this.ws.close(1000)
	}
}
