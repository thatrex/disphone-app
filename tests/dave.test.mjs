import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { DaveSession } from '../src/lib/client-discord-browser/dave.ts'
import loadDave from '../vendor/libdave/libdave.js'

const channelId = '1234567890123456789'
const aliceId = '1234123412341234'
const bobId = '5678567856785678'

// Simulate the voice gateway signing an MLS Add for a new group. Adapted from
// Discord's libdave/js/__tests__/wasm/WasmBindings-test.ts (see vendor/libdave/LICENSE).
const concat = (...parts) => Buffer.concat(parts.map((part) => Buffer.from(part)))

function opaque(bytes) {
	const n = bytes.length
	return concat(n < 64 ? [n] : [0x40 | (n >> 8), n & 0xff], bytes)
}

function externalSender() {
	const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
	const { x, y } = publicKey.export({ format: 'jwk' })
	const key = concat([4], Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url'))
	return {
		package: concat(opaque(key), [0, 1], opaque([0, 1, 1, 0])),
		proposeAdd(keyPackage) {
			const group = Buffer.alloc(8)
			group.writeBigUInt64BE(BigInt(channelId))
			const header = [0, 1, 0, 1] // MLS 1.0 public message
			const content = concat(
				opaque(group),
				Buffer.alloc(8), // initial epoch
				[2, 0, 0, 0, 0], // external sender 0
				[0, 2, 0, 1], // empty authenticated data, proposal, Add
				keyPackage
			)
			const signed = concat(
				opaque(Buffer.from('MLS 1.0 FramedContentTBS')),
				opaque(concat(header, content))
			)
			const signature = sign('sha256', signed, privateKey)
			return concat([0], opaque(concat(header, content, opaque(signature))))
		}
	}
}

// Opcode 28 has no length between the public commit and the welcome.
// Only the Add without an update path used by this test needs parsing.
function splitCommitWelcome(payload) {
	const bytes = new Uint8Array(payload)
	let offset = 4 // version and wire format
	function skipOpaque() {
		const width = 1 << (bytes[offset] >> 6)
		let length = bytes[offset++] & 0x3f
		for (let i = 1; i < width; i++) length = length * 256 + bytes[offset++]
		offset += length
	}
	skipOpaque() // group
	offset += 8 // epoch
	assert.equal(bytes[offset++], 1) // member
	offset += 4 // sender index
	skipOpaque() // authenticated data
	assert.equal(bytes[offset++], 3) // commit
	skipOpaque() // proposals
	assert.equal(bytes[offset++], 0) // no path
	skipOpaque() // signature
	skipOpaque() // confirmation tag
	skipOpaque() // membership tag
	return [bytes.slice(0, offset), bytes.slice(offset)]
}

async function loadModule() {
	const binary = new WebAssembly.Module(
		readFileSync(new URL('../vendor/libdave/libdave.wasm', import.meta.url))
	)
	return loadDave({
		printErr: () => {},
		instantiateWasm: (imports, done) => done(new WebAssembly.Instance(binary, imports))
	})
}

test('two peers join a DAVE group and exchange authenticated Opus frames', async (t) => {
	const server = externalSender()

	async function peer(id, remoteId, ssrc) {
		const packets = []
		const session = new DaveSession(loadModule, id, channelId, ssrc, (packet) =>
			packets.push(packet)
		)
		await session.init()
		t.after(() => session.close())
		await session.handle({ op: 11, d: { user_ids: [remoteId] } })
		await session.handle({ op: 4, d: { dave_protocol_version: 1 } })
		await session.handle({ op: 25, d: server.package })
		const keyPackage = packets.shift()
		assert.equal(keyPackage.op, 26)
		return { session, packets, key: keyPackage.d }
	}

	const alice = await peer(aliceId, bobId, 101)
	const bob = await peer(bobId, aliceId, 202)
	const opus = Uint8Array.of(0x78, 0x80, 0x90, 0x40).buffer
	assert.equal(alice.session.encrypt(opus), undefined)

	await alice.session.handle({ op: 27, d: server.proposeAdd(bob.key) })
	const packet = alice.packets.shift()
	assert.equal(packet.op, 28)
	const [commit, welcome] = splitCommitWelcome(packet.d)
	await alice.session.handle({ op: 29, d: concat([0x12, 0x34], commit) })
	await bob.session.handle({ op: 30, d: concat([0x12, 0x34], welcome) })
	for (const { session, packets } of [alice, bob]) {
		assert.deepEqual(packets.shift(), { op: 23, d: { transition_id: 0x1234 } })
		assert.equal(session.encrypt(opus), undefined)
		await session.handle({ op: 22, d: { transition_id: 0x1234 } })
		assert.ok(session.ready)
	}

	const encrypted = alice.session.encrypt(opus)
	assert.ok(encrypted.byteLength > opus.byteLength)
	assert.equal(bob.session.decrypt(aliceId, opus), undefined)
	assert.equal(bob.session.decrypt('9999', encrypted), undefined)
	assert.deepEqual(bob.session.decrypt(aliceId, encrypted), opus)
	assert.equal(bob.session.decrypt(aliceId, encrypted), undefined) // replay
	assert.deepEqual(alice.session.decrypt(bobId, bob.session.encrypt(opus)), opus)

	// When the second member leaves, the sole member must discard the old sending key.
	await alice.session.handle({ op: 13, d: { user_id: bobId } })
	await alice.session.handle({ op: 24, d: { epoch: 1, protocol_version: 1 } })
	assert.equal(alice.packets.shift().op, 26)
	await alice.session.handle({ op: 21, d: { transition_id: 0, protocol_version: 1 } })
	assert.deepEqual(alice.packets, [])
	assert.equal(alice.session.encrypt(opus), undefined)
})

test('invalid welcome requests a fresh key package and never enables clear audio', async (t) => {
	const packets = []
	const session = new DaveSession(loadModule, aliceId, channelId, 101, (packet) =>
		packets.push(packet)
	)
	await session.init()
	t.after(() => session.close())
	await session.handle({ op: 25, d: externalSender().package })
	await session.handle({ op: 4, d: { dave_protocol_version: 1 } })
	const first = packets.shift()
	assert.equal(first.op, 26)
	await session.handle({ op: 30, d: Uint8Array.of(0, 13, 0) })
	assert.deepEqual(packets.shift(), { op: 31, d: { transition_id: 13 } })
	const retry = packets.shift()
	assert.equal(retry.op, 26)
	assert.notDeepEqual(retry.d, first.d)
	await session.handle({ op: 22, d: { transition_id: 13 } })
	assert.equal(session.ready, false)
	assert.equal(session.encrypt(Uint8Array.of(1, 2, 3).buffer), undefined)
})
