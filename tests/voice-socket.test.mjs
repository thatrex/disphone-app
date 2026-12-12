import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

test('voice v8 acknowledges JSON and DAVE frames across a resume', async (t) => {
	const vite = await createServer({
		configFile: false,
		cacheDir: 'node_modules/.vite-voice-test',
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, hmr: false, watch: null },
		resolve: { alias: { $lib: fileURLToPath(new URL('../src/lib', import.meta.url)) } }
	})
	t.after(() => vite.close())
	const { VoiceSocket } = await vite.ssrLoadModule(
		'/src/lib/client-discord-browser/voice-socket.ts'
	)

	// Capture each new connection and advance its heartbeat without waiting on timers.
	const sockets = []
	let heartbeat
	const nativeSocket = global.WebSocket
	t.after(() => {
		global.WebSocket = nativeSocket
		delete global.window
	})
	global.window = { setInterval: (tick) => (heartbeat = tick), setTimeout }
	global.WebSocket = class {
		static OPEN = 1
		readyState = 1
		sent = []
		constructor(url) {
			this.url = url
			sockets.push(this)
		}
		send(data) {
			this.sent.push(typeof data === 'string' ? JSON.parse(data) : data)
		}
		receive(op, d, seq) {
			this.onmessage({ data: JSON.stringify({ op, d, seq }) })
		}
		close(code) {
			this.readyState = 3
			this.onclose({ code })
		}
	}

	const voice = new VoiceSocket({
		address: 'voice.example',
		guild_id: '1',
		channel_id: '2',
		user_id: '3',
		session_id: 'session',
		token: 'test'
	})
	t.after(() => voice.destroy())
	let socket = sockets.shift()
	assert.equal(socket.url, 'wss://voice.example/?v=8')
	assert.equal(socket.binaryType, 'arraybuffer')
	socket.onopen()
	socket.receive(8, { heartbeat_interval: 1000 })
	assert.equal(socket.sent[0].d.max_dave_protocol_version, 1)
	socket.receive(2, {})
	heartbeat()
	assert.equal(socket.sent.at(-1).op, 3)
	assert.equal(socket.sent.at(-1).d.seq_ack, -1)
	socket.receive(11, { user_ids: ['4'] }, 42)
	heartbeat()
	assert.equal(socket.sent.at(-1).d.seq_ack, 42)

	let welcome
	voice.once('packet', (packet) => (welcome = packet))
	socket.onmessage({ data: Uint8Array.of(0xab, 0xcd, 30, 0, 1, 2).buffer })
	assert.deepEqual(welcome, { op: 30, d: Uint8Array.of(0, 1, 2) })
	voice.sendBinary(26, Uint8Array.of(3, 4))
	assert.deepEqual(socket.sent.at(-1), Uint8Array.of(26, 3, 4))
	heartbeat()
	assert.equal(socket.sent.at(-1).d.seq_ack, 0xabcd)

	socket.close(1006)
	assert.equal(voice.state, 'RESUMING')
	socket = sockets.shift()
	socket.onopen()
	socket.receive(8, { heartbeat_interval: 1000 })
	assert.equal(socket.sent.length, 1)
	assert.equal(socket.sent[0].op, 7)
	assert.equal(socket.sent[0].d.seq_ack, 0xabcd)
	socket.receive(9, null)
	assert.equal(voice.state, 'READY')
	socket.receive(22, { transition_id: 1 }, 0)
	heartbeat()
	assert.equal(socket.sent.at(-1).d.seq_ack, 0)
})
