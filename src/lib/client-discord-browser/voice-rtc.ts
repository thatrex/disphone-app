import EventEmitter from 'eventemitter3'
import { SDP } from './sdp'
import { VoiceRTCConnectionError, VoiceRTCOfferError } from './errors'
import type { AudioSettings, VoiceReceivePayload } from './types'
import type { DaveEvent, DaveInit } from './dave.worker'
import type { DaveResponse } from './dave'
import { startMediaFlow } from '$lib/utils'

type Receiver = {
	user_id: string
	ssrc: number
	transceiver: RTCRtpTransceiver
	source: MediaStreamAudioSourceNode
}

export class VoiceRTC extends EventEmitter<{
	state: (state: RTCPeerConnectionState) => void
	packet: (packet: DaveResponse) => void
	error: (error: unknown) => void
}> {
	private readonly ac: AudioContext
	public readonly dst: MediaStreamAudioDestinationNode
	private readonly dst_o: MediaStreamAudioDestinationNode
	public readonly src: MediaStreamAudioSourceNode

	private readonly pc: RTCPeerConnection
	private readonly worker: Worker
	private mediaReady = false
	private audio_settings?: AudioSettings
	private discord_sdp?: string
	private processing = false
	private dirty = false
	private readonly users = new Map<string, number>()
	private readonly receivers = new Map<string, Receiver>()
	private readonly debug?: (...args: unknown[]) => void

	get state(): RTCPeerConnectionState {
		// Keep the dialer in "connecting" until both WebRTC and the sender key are ready.
		if (this.pc.connectionState === 'connected' && !this.mediaReady) return 'connecting'
		return this.pc.connectionState
	}

	constructor(params: { ac: AudioContext; debug?: boolean }) {
		super()
		if (typeof RTCRtpScriptTransform === 'undefined') {
			throw new VoiceRTCConnectionError(
				'Discord voice needs a browser with WebRTC encoded transforms.'
			)
		}
		this.debug = !params.debug ? undefined : (...args) => console.debug('[Voice RTC]', ...args)
		this.ac = params.ac
		this.dst = this.ac.createMediaStreamDestination()
		this.dst_o = this.ac.createMediaStreamDestination()
		this.src = this.ac.createMediaStreamSource(this.dst_o.stream)

		this.pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' })
		this.pc.onconnectionstatechange = () => this.emit('state', this.state)
		this.worker = new Worker(new URL('./dave.worker.ts', import.meta.url), { type: 'module' })
		this.worker.onerror = (e) => this.emit('error', e.message)
		this.worker.onmessage = ({ data }: MessageEvent<DaveEvent>) => {
			if ('error' in data) this.emit('error', data.error)
			else if ('ready' in data) {
				this.mediaReady = data.ready
				this.debug?.('DAVE media ready', data.ready)
				this.emit('state', this.state)
			} else this.emit('packet', data)
		}
	}

	public onVoicePacket(packet: VoiceReceivePayload) {
		this.worker.postMessage(packet)
	}

	private buildSelectProtocolSDP(sdp: string) {
		const lines = sdp
			.split(/\r?\n/)
			.filter((line) => /^a=(fingerprint:|ice-|extmap[:-]|rtpmap:\d+ opus\/)/i.test(line))
		return [...new Set(lines)].join('\n')
	}

	private async createOffer() {
		const offer = await this.pc.createOffer()
		if (!offer.sdp) throw new VoiceRTCOfferError('SDP was not created.')
		return offer.sdp
	}

	public setDiscordSDP(sdp: string) {
		this.discord_sdp = sdp
		this.processReceivers()
	}

	public async init(params: { audio_settings: AudioSettings; userId: string; channelId: string }) {
		this.audio_settings = params.audio_settings
		const [track] = this.dst.stream.getAudioTracks()
		const transceiver = this.pc.addTransceiver(track, { direction: 'sendonly' })
		transceiver.sender.transform = new RTCRtpScriptTransform(this.worker, {})

		const sdp = await this.createOffer()
		await this.pc.setLocalDescription({ type: 'offer', sdp })
		const payload_type = Number(sdp.match(/a=rtpmap:(\d+) opus/i)?.[1])
		const ssrc = Number(sdp.match(/a=ssrc:(\d+) cname/)?.[1])
		if (!ssrc || !payload_type) throw new VoiceRTCOfferError('Missing Opus or audio SSRC')
		this.worker.postMessage({
			userId: params.userId,
			channelId: params.channelId,
			ssrc,
			debug: !!this.debug
		} satisfies DaveInit)

		return {
			ssrc,
			select_protocol_sdp: this.buildSelectProtocolSDP(sdp),
			codecs: [
				{ name: 'opus', type: 'audio', priority: 1000, payload_type, rtx_payload_type: null }
			]
		}
	}

	public addUserAudioReceiver(user_id: string, ssrc: number) {
		if (this.audio_settings?.mode === 'sendonly' || !ssrc || this.users.get(user_id) === ssrc)
			return
		this.users.set(user_id, ssrc)
		this.processReceivers()
	}

	public stopUserAudioReceiver(user_id: string) {
		if (this.users.delete(user_id)) this.processReceivers()
	}

	// A user can rejoin or change SSRC while the previous offer is in flight.
	// Reconcile against the latest list after each serialized negotiation.
	private async processReceivers() {
		this.dirty = true
		if (this.processing || !this.discord_sdp) return
		this.processing = true
		try {
			while (this.dirty && this.pc.signalingState !== 'closed') {
				this.dirty = false
				for (const [id, receiver] of this.receivers) {
					if (this.users.get(id) === receiver.ssrc) continue
					receiver.source.disconnect()
					receiver.transceiver.stop()
					this.receivers.delete(id)
				}
				for (const [user_id, ssrc] of this.users) {
					if (this.receivers.has(user_id)) continue
					const transceiver = this.pc.addTransceiver('audio', { direction: 'recvonly' })
					transceiver.receiver.transform = new RTCRtpScriptTransform(this.worker, {
						userId: user_id
					})
					const stream = new MediaStream([transceiver.receiver.track])
					startMediaFlow(stream)
					const source = this.ac.createMediaStreamSource(stream)
					source.connect(this.dst_o)
					this.receivers.set(user_id, { user_id, ssrc, transceiver, source })
				}
				await this.updatePeerConnection(this.discord_sdp)
			}
		} catch (err) {
			if (this.pc.signalingState !== 'closed') this.emit('error', err)
		} finally {
			this.processing = false
		}
	}

	private async updatePeerConnection(discord_sdp: string) {
		const offer_sdp = await this.createOffer()
		await this.pc.setLocalDescription({ type: 'offer', sdp: offer_sdp })

		const fields = new SDP(discord_sdp).parsed
		const required = (chr: string, prefix: string) => {
			const field = fields.find(([key, value]) => key === chr && value.startsWith(prefix))
			if (!field) throw new VoiceRTCConnectionError(`Discord SDP missing ${chr}=${prefix}`)
			return field[1]
		}
		const in_ip4 = required('c', 'IN ')
		const ice_ufrag = required('a', 'ice-ufrag:')
		const ice_pwd = required('a', 'ice-pwd:')
		const fingerprint = required('a', 'fingerprint:')
		const candidate = required('a', 'candidate:')
		const rtcp_num = discord_sdp.match(/a=rtcp:(\d+)/)?.[1] ?? candidate.split(/\s+/)[5]
		const payload_type = offer_sdp.match(/a=rtpmap:(\d+) opus/i)?.[1]
		const remote_sdp = new SDP()
		for (const [i, s] of offer_sdp.split('m=').entries()) {
			const section = new SDP(i === 0 ? s : `m=${s}`)
			const parsed_section = new SDP()

			if (i === 0) {
				for (const [chr, val] of section.parsed) {
					if (val.startsWith('fingerprint')) {
						parsed_section.add(chr, fingerprint)
						continue
					}

					parsed_section.add(chr, val)
				}

				remote_sdp.concat(parsed_section.parsed)
				continue
			}

			const inactive_section = section.stringified.includes('inactive')
			if (inactive_section) {
				remote_sdp.concat(section.parsed)
				continue
			}

			const mid = section.stringified.match(/a=mid:(\S+)/)?.[1]
			const receiver = [...this.receivers.values()].find((r) => r.transceiver.mid === mid)

			for (const [chr, val] of section.parsed) {
				if (i === 1 && val.startsWith(`fmtp:${payload_type}`)) {
					const bitrate = (this.audio_settings?.bitrate_kbps ?? 64) * 1_000
					const stereo = this.audio_settings?.stereo ? 1 : 0
					const v = `fmtp:${payload_type} minptime=10;useinbandfec=1;usedtx=1;stereo=${stereo};maxaveragebitrate=${bitrate}`
					parsed_section.add(chr, v)
					continue
				}

				if (val.startsWith('setup:actpass')) {
					parsed_section.add(chr, 'setup:passive')
					continue
				}

				if (chr === 'm') {
					parsed_section.add(chr, `audio ${rtcp_num} UDP/TLS/RTP/SAVPF ${payload_type}`)
					continue
				}

				if (chr === 'c') {
					parsed_section.add(chr, in_ip4)
					continue
				}

				if (val.startsWith('fingerprint')) {
					parsed_section.add(chr, fingerprint)
					continue
				}

				if (val.startsWith('ice-ufrag')) {
					parsed_section.add(chr, ice_ufrag)
					continue
				}

				if (val.startsWith('ice-pwd')) {
					parsed_section.add(chr, ice_pwd)
					continue
				}

				if (val.startsWith('sendonly')) {
					parsed_section.add(chr, 'recvonly')
					continue
				}

				if (val.startsWith('recvonly')) {
					parsed_section.add(chr, 'sendonly')
					continue
				}

				if (val.startsWith('candidate')) continue
				if (val.startsWith('end-of-candidates')) continue
				if (val.startsWith('ssrc')) continue
				if (val.startsWith('msid')) continue
				if (val.startsWith('rtcp:')) continue
				if (val.startsWith('rtpmap:') && !val.startsWith(`rtpmap:${payload_type}`)) continue
				if (val.startsWith('fmtp:') && !val.startsWith(`fmtp:${payload_type}`)) continue
				if (val.startsWith('rtcp-fb:') && !val.startsWith(`rtcp-fb:${payload_type}`)) continue

				parsed_section.add(chr, val)
			}

			parsed_section.add('a', `rtcp:${rtcp_num}`)
			parsed_section.add('a', candidate)

			if (receiver) {
				const { user_id, ssrc } = receiver
				parsed_section.add('a', `msid:${user_id}-${ssrc} a${user_id}-${ssrc}`)
				parsed_section.add('a', `ssrc:${ssrc} cname:${user_id}-${ssrc}`)
			}

			remote_sdp.concat(parsed_section.parsed)
		}

		await this.pc.setRemoteDescription({ type: 'answer', sdp: remote_sdp.stringified })
	}

	/** Stop all transceivers and closes connection. */
	public close() {
		if (this.pc.connectionState === 'closed') return
		this.worker.terminate()
		for (const receiver of this.receivers.values()) receiver.source.disconnect()
		for (const transceiver of this.pc.getTransceivers()) transceiver.stop()
		this.pc.close()
	}
}
