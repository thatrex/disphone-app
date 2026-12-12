/* eslint-disable @typescript-eslint/no-unsafe-declaration-merging */
import Client from '$lib/client-discord-browser'
import type { VoiceManager } from '$lib/client-discord-browser/voice-manager'
import {
	ActivityType,
	GatewayDispatchEvents,
	GatewayIntentBits,
	PresenceUpdateStatus,
	type APIVoiceState,
	type GatewayPresenceUpdateData
} from 'discord-api-types/v10'
import EventEmitter from 'eventemitter3'

type VoiceChannel = { guild_id: string; channel_id: string }
type GuildSnapshot = { id: string; voice_states?: APIVoiceState[] }

export type BotButtonClientState = keyof typeof BotButtonClientState
export const BotButtonClientState = {
	INITIAL: 'INITIAL',
	WAITING: 'WAITING',
	CONNECTING: 'CONNECTING',
	CONNECTED: 'CONNECTED',
	DONE: 'DONE',
	FAILED: 'FAILED'
} as const

export type VoiceBotButtonPresence = {
	status: PresenceUpdateStatus
	text?: string
}

interface BotButtonClient extends EventEmitter {
	on(event: 'state', listener: (state: BotButtonClientState) => void): this
	on(event: '', listener: () => void): this
	emit(event: 'state', state: BotButtonClientState): boolean
	emit(event: ''): boolean
}

class BotButtonClient extends EventEmitter {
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

	private bot: Client | undefined
	private voice: VoiceManager | undefined

	private bot_follow_mode = true
	private speaking = false
	private self_mute = false
	private self_deaf = false
	private bot_presence: GatewayPresenceUpdateData = {
		since: 0,
		afk: false,
		status: PresenceUpdateStatus.Invisible,
		activities: []
	}
	private usr_user_id = ''
	private userChannel?: VoiceChannel
	private botChannel?: VoiceChannel

	private _state: BotButtonClientState = 'INITIAL'

	public get state() {
		return this._state
	}

	constructor(ac: AudioContext) {
		super()
		this.ac = ac
		this.dst_i = this.ac.createMediaStreamDestination()
		this.src_i = this.ac.createMediaStreamSource(this.dst_i.stream)
		this.dst_o = this.ac.createMediaStreamDestination()
		this.src_o = this.ac.createMediaStreamSource(this.dst_o.stream)
	}

	private updateState = () => {
		const state_bot = this.bot?.state
		const state_voice = this.voice?.state

		switch (true) {
			case state_voice === 'FAILED' || state_bot === 'FAILED': {
				return this.shutdown(true)
			}
			case state_bot === 'DONE': {
				return this.shutdown()
			}
			case state_voice === 'CONNECTING' || state_voice === 'RECONNECTING': {
				this._state = 'CONNECTING'
				break
			}
			case state_voice === 'CONNECTED': {
				this._state = 'CONNECTED'
				break
			}
			case state_voice === 'DISCONNECTED': {
				this.botChannel = undefined
				this._state = 'WAITING'
				break
			}
			case state_bot === 'READY': {
				this._state = 'WAITING'
				if (this.voice) break
				this.voice = this.bot!.createVoiceManager({
					ac: this.ac,
					audio_settings: { mode: 'sendrecv' }
				})
				this.voice.on('state', this.updateState)
				this.src_i.connect(this.voice.dst)
				this.voice.src.connect(this.dst_o)
				break
			}
		}

		this.emit('state', this.state)
	}

	public async init(params: { token: string; debug?: boolean }) {
		if (this.bot) return
		this._state = 'INITIAL'

		const bot = new Client({
			token: params.token,
			debug: params.debug,
			intents: GatewayIntentBits.Guilds | GatewayIntentBits.GuildVoiceStates,
			properties: {
				os: 'linux',
				browser: 'Discord Android',
				device: 'Discord Android'
			},
			presence: this.bot_presence
		})

		this.bot = bot
		bot.on('state', this.updateState)
		bot.gateway.on('packet', ({ t, d }) => {
			if (bot !== this.bot) return
			switch (t) {
				case GatewayDispatchEvents.Ready:
				case 'READY_SUPPLEMENTAL':
					this.readGuilds(d.guilds ?? [])
					break
				case GatewayDispatchEvents.GuildCreate:
					this.readGuilds([d])
					break
				case GatewayDispatchEvents.VoiceStateUpdate:
					this.onVoiceState(d)
					break
				case GatewayDispatchEvents.Resumed:
					this.move()
					break
			}
		})

		bot.start()
	}

	private matchesUser(state: APIVoiceState) {
		return /^\d+$/.test(this.usr_user_id)
			? state.user_id === this.usr_user_id
			: state.member?.user?.username === this.usr_user_id
	}

	private readGuilds(guilds: GuildSnapshot[]) {
		// The initial voice states may arrive separately from READY and omit guild_id.
		for (const { id, voice_states } of guilds) {
			const state = voice_states?.find((s) => this.matchesUser(s))
			if (!state?.channel_id) continue
			this.userChannel = { guild_id: id, channel_id: state.channel_id }
			this.move()
			break
		}
	}

	private onVoiceState(state: APIVoiceState) {
		const { guild_id, channel_id, user_id } = state
		if (!guild_id) return
		const channel = channel_id ? { guild_id, channel_id } : undefined
		if (user_id === this.bot?.gateway.identity?.id) {
			if (guild_id === this.botChannel?.guild_id) this.botChannel = channel
			return
		}
		if (!this.matchesUser(state)) return
		// A leave for the previous guild can arrive after a join in another.
		if (!channel && guild_id !== this.userChannel?.guild_id) return

		this.userChannel = channel
		this.move()
	}

	public setFollowMode(params: { mode: boolean; user_id: string }) {
		const { mode, user_id } = params
		if (this.usr_user_id !== user_id) this.userChannel = undefined
		this.bot_follow_mode = mode
		this.usr_user_id = user_id
		if (mode) this.move()
	}

	public setPresence(params: VoiceBotButtonPresence) {
		const { status, text } = params
		const activities = !text ? [] : [{ name: 'disphone', state: text, type: ActivityType.Custom }]
		this.bot_presence = { since: 0, afk: false, status, activities }
		if (this.bot?.state !== 'READY') return
		this.bot?.setPresence(this.bot_presence)
	}

	private move() {
		if (!this.voice || this.bot?.state !== 'READY') return
		if (!this.bot_follow_mode && this.botChannel) return
		if (this.botChannel?.channel_id === this.userChannel?.channel_id) return

		if (this.botChannel && this.botChannel.guild_id !== this.userChannel?.guild_id) {
			this.botChannel = undefined
			this.voice.disconnect()
		}
		if (!this.userChannel) return

		this.botChannel = this.userChannel
		this.voice.update({
			...this.botChannel,
			speaking: this.speaking,
			self_deaf: this.self_deaf,
			self_mute: this.self_mute
		})
	}

	public update(params: { speaking?: boolean; self_mute?: boolean; self_deaf?: boolean }) {
		const { speaking, self_deaf, self_mute } = params
		this.speaking = speaking !== undefined ? speaking : this.speaking
		this.self_deaf = self_deaf !== undefined ? self_deaf : this.self_deaf
		this.self_mute = self_mute !== undefined ? self_mute : this.self_mute
		if (!this.botChannel || this.bot?.state !== 'READY') return
		this.voice?.update(params)
	}

	public shutdown(failed = false) {
		const { bot, voice } = this
		if (!bot) return
		bot.off('state', this.updateState)
		voice?.off('state', this.updateState)
		this.voice = undefined
		this.bot = undefined
		if (voice) {
			this.src_i.disconnect(voice.dst)
			voice.src.disconnect(this.dst_o)
			if (this.botChannel && bot.state === 'READY' && voice.state !== 'FAILED') voice.disconnect()
		}
		bot.shutdown()
		this.userChannel = undefined
		this.botChannel = undefined
		this._state = failed ? 'FAILED' : 'DONE'
		this.emit('state', this.state)
	}
}

export { BotButtonClient as Client }
export default BotButtonClient
