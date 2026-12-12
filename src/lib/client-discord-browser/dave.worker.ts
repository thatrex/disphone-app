/// <reference lib="webworker" />
import createDave from '../../../vendor/libdave/libdave.js'
import { DaveSession, type DaveResponse } from './dave'
import type { VoiceReceivePayload } from './types'

export type DaveInit = { userId: string; channelId: string; ssrc: number; debug: boolean }
export type DaveEvent = DaveResponse | { ready: boolean } | { error: string }

const worker = self as unknown as DedicatedWorkerGlobalScope
const send = (event: DaveEvent) => worker.postMessage(event)
let session: DaveSession | undefined
let debug = false

function fail(error: unknown) {
	session?.close()
	session = undefined
	send({ error: error instanceof Error ? error.message : 'DAVE worker failed' })
}

// Chain control messages while WASM loads, preserving the order of JSON and MLS packets.
let pending = Promise.resolve()
worker.onmessage = ({ data }: MessageEvent<DaveInit | VoiceReceivePayload>) => {
	pending = pending
		.then(async () => {
			if (!('op' in data)) {
				debug = data.debug
				const next = new DaveSession(createDave, data.userId, data.channelId, data.ssrc, send)
				await next.init()
				session = next
				return
			}
			if (!session) return
			const ready = session.ready
			await session.handle(data)
			if (ready !== session.ready) send({ ready: session.ready })
		})
		.catch(fail)
}

worker.onrtctransform = (event) => {
	const { readable, writable, options } = (event as RTCTransformEvent).transformer
	const { userId } = options as { userId?: string }
	let first = true
	let dropped = 0
	const transform = new TransformStream<RTCEncodedAudioFrame, RTCEncodedAudioFrame>({
		transform(frame, controller) {
			if (!session) return
			const data = userId ? session.decrypt(userId, frame.data) : session.encrypt(frame.data)
			if (!data) {
				if (session.ready && ++dropped === 50)
					console.warn('[DAVE] Dropped 50 consecutive audio frames')
				return
			}
			dropped = 0
			if (first && debug && data.byteLength !== frame.data.byteLength) {
				console.debug('[DAVE]', userId ? 'Decrypted incoming audio' : 'Encrypted outgoing audio')
				first = false
			}
			frame.data = data
			controller.enqueue(frame)
		}
	})
	readable
		.pipeThrough(transform)
		.pipeTo(writable)
		.catch((err) => {
			if (err.name !== 'AbortError') fail(err)
		})
}
