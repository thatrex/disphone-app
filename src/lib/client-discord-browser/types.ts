import type { VoiceOpcodes } from 'discord-api-types/voice'

export type SocketState = keyof typeof SocketState
export const SocketState = {
	INITIAL: 'INITIAL',
	INITIALISING: 'INITIALISING',
	READY: 'READY',
	RESUMING: 'RESUMING',
	DONE: 'DONE',
	FAILED: 'FAILED'
} as const

export type AudioSettings = {
	bitrate_kbps: number
	stereo: boolean
	mode: 'sendrecv' | 'sendonly'
}

export type Codecs = {
	name: string
	type: string
	priority: number
	payload_type: number
	rtx_payload_type: number | null
}[]

export type VoiceSendPayload =
	| VoiceIdentify
	| VoiceSelectProtocol
	| VoiceResume
	| VoiceHeartbeat
	| VoiceSpeakingSend
	| VoiceDataPayload<23 | 31, { transition_id: number }>

// The pinned discord-api-types exposes voice v4. These are the additional v8
// client list and DAVE messages, with binary bodies after the sequence/opcode.
export type VoiceBinaryPayload = VoiceDataPayload<25 | 27 | 29 | 30, Uint8Array>

export type VoiceReceivePayload =
	| VoiceReady
	| VoiceSessionDescription
	| VoiceSpeakingReceive
	| VoiceHeartbeatAck
	| VoiceHello
	| VoiceResumed
	| VoiceDataPayload<11, { user_ids: string[] }>
	| VoiceDataPayload<12, { user_id: string; audio_ssrc: number }>
	| VoiceClientDisconnect
	| VoiceDataPayload<21, { transition_id: number; protocol_version: number }>
	| VoiceDataPayload<22, { transition_id: number }>
	| VoiceDataPayload<24, { epoch: number; protocol_version: number }>
	| VoiceBinaryPayload

interface VoiceDataPayload<OP extends number, D> {
	op: OP
	d: D
	seq?: number
}

export type VoiceIdentify = VoiceDataPayload<VoiceOpcodes.Identify, VoiceIdentifyData>
export interface VoiceIdentifyData {
	server_id: string
	channel_id: string
	user_id: string
	session_id: string
	token: string
	video: boolean
	max_dave_protocol_version: number
}

export type VoiceSelectProtocol = VoiceDataPayload<
	VoiceOpcodes.SelectProtocol,
	VoiceSelectProtocolData
>
export interface VoiceSelectProtocolData {
	protocol: string
	data: string
	sdp: string
	codecs: Codecs
}

export type VoiceReady = VoiceDataPayload<VoiceOpcodes.Ready, VoiceReadyData>
export interface VoiceReadyData {
	streams: {
		type: string
		ssrc: number
		rtx_ssrc: number
		rid: string
		quality: number
		active: boolean
	}[]
	ssrc: number
	port: number
	modes: string[]
	ip: string
}

export type VoiceHeartbeat = VoiceDataPayload<
	VoiceOpcodes.Heartbeat,
	{ t: number; seq_ack: number }
>

export type VoiceSessionDescription = VoiceDataPayload<
	VoiceOpcodes.SessionDescription,
	VoiceSessionDescriptionData
>
export interface VoiceSessionDescriptionData {
	dave_protocol_version: number
	video_codec: string
	sdp: string
	media_session_id: string
	audio_codec: string
}

export type VoiceSpeakingSend = VoiceDataPayload<VoiceOpcodes.Speaking, VoiceSpeakingSendData>
export interface VoiceSpeakingSendData {
	speaking: 0 | 1
	delay: number
	ssrc: number
}

export type VoiceSpeakingReceive = VoiceDataPayload<VoiceOpcodes.Speaking, VoiceSpeakingReceiveData>
export interface VoiceSpeakingReceiveData {
	speaking: number
	user_id: string
	ssrc: number
}

export type VoiceHeartbeatAck = VoiceDataPayload<VoiceOpcodes.HeartbeatAck, { t: number }>

export type VoiceResume = VoiceDataPayload<VoiceOpcodes.Resume, VoiceResumeData>
export interface VoiceResumeData {
	server_id: string
	channel_id: string
	session_id: string
	token: string
	seq_ack: number
}

export type VoiceHello = VoiceDataPayload<VoiceOpcodes.Hello, VoiceHelloData>
export interface VoiceHelloData {
	v: number
	heartbeat_interval: number
}

export type VoiceResumed = VoiceDataPayload<VoiceOpcodes.Resumed, null>

export type VoiceClientDisconnect = VoiceDataPayload<
	VoiceOpcodes.ClientDisconnect,
	VoiceClientDisconnectData
>
export interface VoiceClientDisconnectData {
	user_id: string
}
