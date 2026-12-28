import { describe, expect, test } from "bun:test";
import {
	decodeDeviceConsoleBinaryFrame,
	decodeFastInputPayload,
	decodeTskbFrame,
	DEVICE_CAPABILITIES,
	DeviceBinaryFrameKind,
	deviceConsoleClientMessageSchema,
	deviceConsoleServerMessageSchema,
	deviceHostEnvelopeSchema,
	deviceNodeEnvelopeSchema,
	deviceObserveBinaryMetaSchema,
	devicePreviewBinaryMetaSchema,
	deviceStreamKeyframeCommandSchema,
	deviceStreamStartCommandSchema,
	deviceStreamStopCommandSchema,
	deviceVideoChunkMetaSchema,
	encodeDeviceConsoleBinaryFrame,
	encodeFastInputPayload,
	encodeTskbFrame,
	FAST_INPUT_PAYLOAD_BYTES,
	FastInputAction,
	isTskbFrame,
	packFastInputFlags,
	packImageFlags,
	packTskbFlags,
	packVideoFlags,
	TSKB_HEADER_BYTES,
	TSKB_MAGIC,
	TSKB_MAX_META_BYTES,
	TSKB_VERSION,
	unpackFastInputFlags,
	unpackImageFlags,
	unpackStreamSlot,
	unpackVideoFlags,
} from "./index.ts";

describe("device-control binary transport (TSKB v1)", () => {
	test("roundtrips all four frame kinds with and without metadata", () => {
		const videoMeta = deviceVideoChunkMetaSchema.parse({
			codec: "h264",
			codecString: "avc1.42E01F",
			height: 1080,
			streamId: "stream-1",
			targetId: "linux:desktop-0",
			width: 1920,
		});
		const videoPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1f]);
		const videoPacket = encodeTskbFrame({
			flags: packVideoFlags(3, "h264", true),
			kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
			meta: videoMeta,
			payload: videoPayload,
			seq: 42,
			timestampUs: 1_765_000_000_123_456,
		});

		expect(isTskbFrame(videoPacket)).toBe(true);
		expect(isTskbFrame(videoPacket.buffer)).toBe(true);
		const decodedVideo = decodeTskbFrame(videoPacket);
		expect(decodedVideo).not.toBeNull();
		expect(decodedVideo?.version).toBe(TSKB_VERSION);
		expect(decodedVideo?.kind).toBe(DeviceBinaryFrameKind.VIDEO_CHUNK);
		expect(decodedVideo?.seq).toBe(42);
		expect(decodedVideo?.timestampUs).toBe(1_765_000_000_123_456);
		expect(unpackVideoFlags(decodedVideo?.flags ?? 0)).toEqual({
			codec: "h264",
			keyframe: true,
			streamSlot: 3,
		});
		expect(decodedVideo?.payload).toEqual(videoPayload);
		const parsedVideoMeta = deviceVideoChunkMetaSchema.parse(
			JSON.parse(new TextDecoder().decode(decodedVideo?.metaBytes)),
		);
		expect(parsedVideoMeta).toEqual(videoMeta);

		// Delta video chunk without metadata
		const deltaPacket = encodeTskbFrame({
			flags: packVideoFlags(3, "hevc", false),
			kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
			payload: new Uint8Array([0x00, 0x00, 0x01, 0x02]),
			seq: 43,
			timestampUs: 1_765_000_000_156_789,
		});
		const decodedDelta = decodeTskbFrame(deltaPacket.buffer);
		expect(decodedDelta?.metaBytes.byteLength).toBe(0);
		expect(unpackVideoFlags(decodedDelta?.flags ?? 0)).toEqual({
			codec: "hevc",
			keyframe: false,
			streamSlot: 3,
		});

		// OBSERVE_BINARY with metadata
		const observeMeta = deviceObserveBinaryMetaSchema.parse({
			activeApp: { appId: "org.mozilla.firefox", title: "Docs" },
			captureBackend: "pipewire-portal",
			capturedAtMs: 1_765_000_000_000,
			inputBackend: "libei",
			requestId: "req-obs-7",
			resolution: { height: 1080, width: 1920 },
			somAnnotated: false,
			targetId: "linux:desktop-0",
			uiTreeSkippedReason: "AT-SPI2 desktop accessibility is disabled",
		});
		const observePacket = encodeTskbFrame({
			flags: packImageFlags(0, "image/png"),
			kind: DeviceBinaryFrameKind.OBSERVE_BINARY,
			meta: observeMeta,
			payload: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
			seq: 1,
			timestampUs: 1_765_000_000_000_000,
		});
		const decodedObserve = decodeTskbFrame(observePacket);
		expect(decodedObserve?.kind).toBe(DeviceBinaryFrameKind.OBSERVE_BINARY);
		expect(unpackImageFlags(decodedObserve?.flags ?? 0)).toEqual({
			mimeType: "image/png",
			streamSlot: 0,
		});
		expect(
			deviceObserveBinaryMetaSchema.parse(
				JSON.parse(new TextDecoder().decode(decodedObserve?.metaBytes)),
			),
		).toEqual(observeMeta);

		// FAST_INPUT without metadata
		const fastInputBytes = encodeFastInputPayload({
			code: 1,
			deltaX: 0,
			deltaY: -120,
			modifiers: 0x03,
			xTenths: 5005,
			yTenths: 2500,
		});
		const fastInputPacket = encodeTskbFrame({
			flags: packFastInputFlags(12, FastInputAction.wheel),
			kind: DeviceBinaryFrameKind.FAST_INPUT,
			payload: fastInputBytes,
			seq: 99,
			timestampUs: 999_000,
		});
		const decodedInput = decodeTskbFrame(fastInputPacket);
		expect(decodedInput?.kind).toBe(DeviceBinaryFrameKind.FAST_INPUT);
		expect(decodedInput?.metaBytes.byteLength).toBe(0);
		expect(unpackFastInputFlags(decodedInput?.flags ?? 0)).toEqual({
			action: FastInputAction.wheel,
			streamSlot: 12,
		});
		expect(decodeFastInputPayload(decodedInput?.payload ?? new Uint8Array())).toEqual({
			code: 1,
			deltaX: 0,
			deltaY: -120,
			modifiers: 0x03,
			xTenths: 5005,
			yTenths: 2500,
		});

		// PREVIEW_IMAGE with raw Uint8Array meta
		const previewMeta = devicePreviewBinaryMetaSchema.parse({
			height: 720,
			streamId: "stream-jpeg-1",
			targetId: "linux:desktop-0",
			width: 1280,
		});
		const previewPacket = encodeTskbFrame({
			flags: packImageFlags(255, "image/jpeg"),
			kind: DeviceBinaryFrameKind.PREVIEW_IMAGE,
			meta: new TextEncoder().encode(JSON.stringify(previewMeta)),
			payload: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
			seq: 7,
			timestampUs: 123_456,
		});
		const decodedPreview = decodeTskbFrame(previewPacket);
		expect(decodedPreview?.kind).toBe(DeviceBinaryFrameKind.PREVIEW_IMAGE);
		expect(unpackImageFlags(decodedPreview?.flags ?? 0)).toEqual({
			mimeType: "image/jpeg",
			streamSlot: 255,
		});
		expect(
			devicePreviewBinaryMetaSchema.parse(
				JSON.parse(new TextDecoder().decode(decodedPreview?.metaBytes)),
			),
		).toEqual(previewMeta);
	});

	test("coexists cleanly in O(1) with legacy encodeDeviceConsoleBinaryFrame", () => {
		const legacyPacket = encodeDeviceConsoleBinaryFrame(
			{
				autopilotActive: false,
				capturedAtMs: 1_765_000_000_000,
				height: 720,
				mimeType: "image/jpeg",
				nativeResolution: { height: 1080, width: 1920 },
				seq: 1,
				somAnnotated: false,
				targetId: "linux:desktop-0",
				uiNodeCount: 0,
				width: 1280,
			},
			new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
		);

		expect(isTskbFrame(legacyPacket)).toBe(false);
		expect(decodeTskbFrame(legacyPacket)).toBeNull();
		expect(decodeDeviceConsoleBinaryFrame(legacyPacket)).not.toBeNull();

		const tskbPacket = encodeTskbFrame({
			flags: packVideoFlags(1, "h264", true),
			kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
			payload: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65]),
			seq: 1,
			timestampUs: 1_000,
		});

		expect(isTskbFrame(tskbPacket)).toBe(true);
		expect(decodeDeviceConsoleBinaryFrame(tskbPacket)).toBeNull();
	});

	test("packs and unpacks all flag bitfields accurately", () => {
		expect(unpackStreamSlot(packTskbFlags(0, 0xff))).toBe(0);
		expect(unpackStreamSlot(packTskbFlags(173, 0x05))).toBe(173);
		expect(unpackStreamSlot(packTskbFlags(255, 0x00))).toBe(255);

		for (const codec of ["h264", "hevc", "jpeg"] as const) {
			for (const keyframe of [false, true]) {
				const packed = packVideoFlags(42, codec, keyframe);
				expect(unpackVideoFlags(packed)).toEqual({
					codec,
					keyframe,
					streamSlot: 42,
				});
			}
		}

		for (const mimeType of ["image/png", "image/jpeg", "image/webp"] as const) {
			const packed = packImageFlags(9, mimeType);
			expect(unpackImageFlags(packed)).toEqual({
				mimeType,
				streamSlot: 9,
			});
		}

		for (const action of [
			FastInputAction.pointer_move,
			FastInputAction.pointer_down,
			FastInputAction.pointer_up,
			FastInputAction.wheel,
			FastInputAction.key_down,
			FastInputAction.key_up,
		]) {
			const packed = packFastInputFlags(18, action);
			expect(unpackFastInputFlags(packed)).toEqual({
				action,
				streamSlot: 18,
			});
		}
	});

	test("encodes and decodes FastInputPayload with clamping and signed deltas", () => {
		const clamped = encodeFastInputPayload({
			code: 70_000,
			deltaX: -240,
			deltaY: 360,
			modifiers: -5,
			xTenths: 12_345,
			yTenths: -50,
		});
		expect(clamped.byteLength).toBe(FAST_INPUT_PAYLOAD_BYTES);
		expect(decodeFastInputPayload(clamped)).toEqual({
			code: 65_535,
			deltaX: -240,
			deltaY: 360,
			modifiers: 0,
			xTenths: 10_000,
			yTenths: 0,
		});

		expect(decodeFastInputPayload(new Uint8Array(15))).toBeNull();
		expect(decodeFastInputPayload(new Uint8Array(17))).toBeNull();

		// Wire value above 10_000 for xTenths is rejected on decode
		const badCoord = new Uint8Array(FAST_INPUT_PAYLOAD_BYTES);
		new DataView(badCoord.buffer).setUint16(0, 10_001, false);
		expect(decodeFastInputPayload(badCoord)).toBeNull();
	});

	test("rejects malformed, truncated, unknown-kind, and oversized TSKB packets", () => {
		expect(isTskbFrame(new Uint8Array([0x54, 0x53, 0x4b]))).toBe(false);
		expect(decodeTskbFrame(new Uint8Array(TSKB_HEADER_BYTES - 1))).toBeNull();

		const valid = encodeTskbFrame({
			kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
			payload: new Uint8Array([1, 2, 3]),
			seq: 1,
			timestampUs: 10,
		});

		// Bad magic
		const badMagic = valid.slice();
		badMagic[0] = 0x00;
		expect(decodeTskbFrame(badMagic)).toBeNull();

		// Unsupported version
		const badVersion = valid.slice();
		badVersion[4] = 2;
		expect(decodeTskbFrame(badVersion)).toBeNull();

		// Unknown frame kind
		const badKind = valid.slice();
		badKind[5] = 0x7f;
		expect(decodeTskbFrame(badKind)).toBeNull();

		// Truncated metaLen exceeding packet size
		const truncatedMeta = new Uint8Array(TSKB_HEADER_BYTES + 4);
		const view = new DataView(truncatedMeta.buffer);
		view.setUint32(0, TSKB_MAGIC, false);
		view.setUint8(4, TSKB_VERSION);
		view.setUint8(5, DeviceBinaryFrameKind.VIDEO_CHUNK);
		view.setUint32(20, 64, false);
		expect(decodeTskbFrame(truncatedMeta)).toBeNull();

		// Oversized metaLen > TSKB_MAX_META_BYTES rejected on decode
		const oversizedMeta = new Uint8Array(TSKB_HEADER_BYTES + TSKB_MAX_META_BYTES + 1);
		const oversizedView = new DataView(oversizedMeta.buffer);
		oversizedView.setUint32(0, TSKB_MAGIC, false);
		oversizedView.setUint8(4, TSKB_VERSION);
		oversizedView.setUint8(5, DeviceBinaryFrameKind.OBSERVE_BINARY);
		oversizedView.setUint32(20, TSKB_MAX_META_BYTES + 1, false);
		expect(decodeTskbFrame(oversizedMeta)).toBeNull();

		// Oversized meta rejected on encode
		expect(() =>
			encodeTskbFrame({
				kind: DeviceBinaryFrameKind.OBSERVE_BINARY,
				meta: new Uint8Array(TSKB_MAX_META_BYTES + 1),
				payload: new Uint8Array(0),
				seq: 1,
				timestampUs: 0,
			}),
		).toThrow(RangeError);
	});

	test("validates protocol v2 capability negotiation, stream commands, and console stream messages", () => {
		expect(DEVICE_CAPABILITIES).toContain("video.stream");
		expect(DEVICE_CAPABILITIES).toContain("fast_path.som");
		expect(DEVICE_CAPABILITIES).toContain("fast_path.fence_v1");

		const hello = deviceNodeEnvelopeSchema.parse({
			agentBootNonce: "0123456789abcdef",
			binaryFrames: true,
			extensions: ["tskb_ext_fence_v1"],
			nodeId: "linux-agent-1",
			nodeName: "Workstation",
			protocolVersion: 2,
			targets: [
				{
					capabilities: [
						"frame.capture",
						"video.stream",
						"pointer",
						"keyboard",
						"a11y",
						"fast_path.som",
						"fast_path.fence_v1",
					],
					label: "Wayland Desktop",
					platform: "linux",
					resolution: { height: 1080, width: 1920 },
					targetId: "linux:wayland-0",
				},
			],
			type: "node.hello",
			version: "0.60.0",
			videoCodecs: ["h264", "hevc", "jpeg"],
		});
		expect(hello.type).toBe("node.hello");

		const welcome = deviceHostEnvelopeSchema.parse({
			acceptedAtMs: 1_765_000_000_000,
			binaryFrames: true,
			heartbeatIntervalMs: 10_000,
			nodeId: "linux-agent-1",
			protocolVersion: 2,
			type: "host.welcome",
		});
		expect(welcome.type).toBe("host.welcome");

		const startCmd = deviceStreamStartCommandSchema.parse({
			bitrateKbps: 4_000,
			codec: "h264",
			command: "stream.start",
			fps: 60,
			keyframeIntervalSec: 2,
			maxWidth: 1920,
			streamId: "stream-1",
			streamSlot: 1,
			targetId: "linux:wayland-0",
		});
		expect(
			deviceHostEnvelopeSchema.parse({
				payload: startCmd,
				requestId: "req-stream-start",
				type: "host.command",
			}).type,
		).toBe("host.command");

		const keyframeCmd = deviceStreamKeyframeCommandSchema.parse({
			command: "stream.keyframe",
			streamId: "stream-1",
		});
		const stopCmd = deviceStreamStopCommandSchema.parse({
			command: "stream.stop",
			streamId: "stream-1",
			targetId: "linux:wayland-0",
		});
		expect(
			deviceHostEnvelopeSchema.parse({
				payload: keyframeCmd,
				requestId: "req-stream-kf",
				type: "host.command",
			}).type,
		).toBe("host.command");
		expect(
			deviceHostEnvelopeSchema.parse({
				payload: stopCmd,
				requestId: "req-stream-stop",
				type: "host.command",
			}).type,
		).toBe("host.command");

		const subMsg = deviceConsoleClientMessageSchema.parse({
			fps: 60,
			maxWidth: 1920,
			preferStream: "h264",
			som: true,
			targetId: "linux:wayland-0",
			type: "console.subscribe",
		});
		expect(subMsg.type).toBe("console.subscribe");

		expect(
			deviceConsoleClientMessageSchema.parse({
				type: "console.request_keyframe",
			}).type,
		).toBe("console.request_keyframe");

		const streamMsg = deviceConsoleServerMessageSchema.parse({
			active: true,
			codec: "h264",
			fps: 60,
			mode: "webcodecs",
			streamId: "stream-1",
			streamSlot: 1,
			targetId: "linux:wayland-0",
			type: "console.stream",
		});
		expect(streamMsg.type).toBe("console.stream");
	});
});
