import { describe, expect, test } from "bun:test";
import type { AdbHostStatus, DeviceTargetDescriptor, SshHostStatus } from "@tsukaima/contracts";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type { DeviceControlSnapshot } from "./config.ts";
import {
	buildTargetState,
	deriveOfflineDevices,
	deriveTargetLedgerSteps,
	formatLastSeen,
	formatRelativeTime,
	indexTargets,
} from "./ui-device-data.ts";

function makeTestI18n(locale = "en"): PluginI18n {
	const dict: Record<string, string> = {
		autopilot_active: "Action-policy loop active",
		event_autopilot_status: "Action policy",
		event_human_intervened: "Human takeover",
		event_node_disconnected: "Node disconnected",
		event_watcher_triggered: "Watcher triggered",
		platform_android: "Android",
		platform_linux: "Linux",
		stage_live: "Live",
		state_acting_human: "You have control",
		state_acting_tsukaima: "Tsukaima is acting",
		state_goal_running: "Goal running",
		state_headless: "Headless shell",
		state_online_idle: "Online, idle",
		time_yesterday: "Yesterday",
		last_seen_just_now: "Online just now",
		last_seen_minutes_ago: "Last seen {count}m ago",
		last_seen_hours_ago: "Last seen {count}h ago",
		last_seen_days_ago: "Last seen {count}d ago",
	};
	return {
		formatDate: (v) => String(v),
		formatNumber: (v) => String(v),
		locale,
		locales: [locale],
		t: (key, params) => {
			let str = dict[key] ?? key;
			if (params) {
				for (const [k, v] of Object.entries(params)) {
					str = str.replaceAll(`{${k}}`, String(v));
				}
			}
			return str;
		},
	};
}

const sampleTarget: DeviceTargetDescriptor = {
	capabilities: ["frame.capture", "touch", "keyboard", "system"],
	label: "Test Tablet A",
	platform: "android",
	resolution: { height: 1200, width: 1920 },
	targetId: "android:test-tablet-a",
};

const headlessTarget: DeviceTargetDescriptor = {
	capabilities: ["shell", "system"],
	label: "Test Box B",
	platform: "linux",
	resolution: { height: 1080, width: 1920 },
	targetId: "linux:test-box-b",
};

const baseSnapshot: DeviceControlSnapshot = {
	activeAutopilots: 0,
	allowRemoteShell: true,
	enabled: true,
	events: [],
	hostAdbEnabled: true,
	hostSshEnabled: true,
	httpHealthEndpoint: null,
	ingressScope: "ingress:device-control",
	listenEndpoint: "ws://127.0.0.1:7420/ws/plugins/device-control/node",
	listening: true,
	nodes: [
		{
			connectedAtMs: 1_700_000_000_000,
			lastHeartbeatMs: 1_700_000_005_000,
			nodeId: "node-a",
			nodeName: "Test Node A",
			targets: [sampleTarget, headlessTarget],
			version: "1.0.0",
		},
	],
	watchers: [],
};

describe("device-control UI data helpers", () => {
	test("indexes online targets with their parent node", () => {
		const indexed = indexTargets(baseSnapshot);
		expect(indexed).toHaveLength(2);
		expect(indexed[0]?.target.targetId).toBe("android:test-tablet-a");
		expect(indexed[0]?.node.nodeId).toBe("node-a");
		expect(indexTargets(null)).toEqual([]);
	});

	test("maps target state for idle, autopilot, human takeover, and headless targets", () => {
		const t = makeTestI18n("en");
		const now = 1_700_000_010_000;

		const idle = buildTargetState(sampleTarget, t, false, now);
		expect(idle.statusKey).toBe("on");
		expect(idle.subtitle).toBe("Android, Online, idle");

		const running = buildTargetState(
			{ ...sampleTarget, autopilot: { active: true, goal: "Check status" } },
			t,
			false,
			now,
		);
		expect(running.statusKey).toBe("run");
		expect(running.actingLabel).toBe("Tsukaima is acting");
		expect(running.subtitle).toBe("Android, Goal running");

		const human = buildTargetState(sampleTarget, t, true, now);
		expect(human.statusKey).toBe("wait");
		expect(human.actingLabel).toBe("You have control");

		const yielded = buildTargetState(
			{ ...sampleTarget, humanYieldUntilMs: now + 10_000 },
			t,
			false,
			now,
		);
		expect(yielded.statusKey).toBe("wait");

		const headless = buildTargetState(headlessTarget, t, false, now);
		expect(headless.statusKey).toBe("on");
		expect(headless.stateShort).toBe("Headless shell");
	});

	test("derives offline devices from disconnected ADB endpoints, SSH hosts, and disconnect events", () => {
		const adbStatus: AdbHostStatus = {
			available: true,
			devices: [{ model: "Online", serial: "192.0.2.10:5555", state: "device" }],
			enabled: true,
			keyDir: "/tmp/adb",
			keyPersisted: true,
			mdnsAvailable: false,
			mdnsServices: [],
			savedEndpoints: [
				{ addedAtMs: 1_700_000_000_000, endpoint: "192.0.2.10:5555", label: "Online" },
				{
					addedAtMs: 1_700_000_000_000,
					endpoint: "192.0.2.99:5555",
					label: "Offline Phone",
					lastError: "connection refused",
				},
			],
		};
		const sshStatus: SshHostStatus = {
			allowRemoteShell: true,
			available: true,
			enabled: true,
			hosts: [
				{
					addedAtMs: 1_700_000_000_000,
					androidTargets: [],
					connected: false,
					discoverWaydroid: true,
					endpoint: "203.0.113.10:22",
					hostId: "desk-b",
					hostKeyPolicy: "accept-new",
					label: "Study PC",
					lastError: "timeout",
					saved: true,
					state: "disconnected",
					username: "operator",
				},
			],
			keyDir: "/tmp/ssh",
			keyPersisted: true,
			knownHostsPath: "/tmp/ssh/known_hosts",
		};
		const snapshot: DeviceControlSnapshot = {
			...baseSnapshot,
			events: [
				{
					detail: "socket closed",
					id: "ev-1",
					kind: "node.disconnected",
					nodeId: "node-old",
					occurredAtMs: 1_700_000_000_000,
					targetId: "linux:old-host",
				},
				{
					detail: "already online again",
					id: "ev-2",
					kind: "node.disconnected",
					nodeId: "node-a",
					occurredAtMs: 1_700_000_001_000,
					targetId: "android:test-tablet-a",
				},
				{
					detail: "ssh dropped",
					id: "ev-3",
					kind: "node.disconnected",
					nodeId: "node-ssh",
					occurredAtMs: 1_700_000_002_000,
					targetId: "linux:desk-b",
				},
			],
		};

		const offline = deriveOfflineDevices(snapshot, adbStatus, sshStatus);
		expect(offline.map((d) => d.label)).toEqual(["Offline Phone", "Study PC", "linux:old-host"]);
		expect(offline[0]?.reason).toBe("connection refused");
		expect(offline[1]?.lastSeenMs).toBe(1_700_000_002_000);
		expect(offline[2]?.lastSeenMs).toBe(1_700_000_000_000);
	});

	test("derives real RunLedger steps without inventing fake steps", () => {
		const t = makeTestI18n("en");
		const empty = deriveTargetLedgerSteps(sampleTarget, [], t);
		expect(empty.steps).toEqual([]);
		expect(empty.goalId).toBeUndefined();

		const ledger = deriveTargetLedgerSteps(
			{ ...sampleTarget, autopilot: { active: true, goal: "Check inbox" } },
			[
				{
					detail: "Opened sample screen",
					goalId: "goal-123",
					id: "ev-1",
					kind: "watcher.triggered",
					nodeId: "node-a",
					occurredAtMs: 1_700_000_000_000,
					targetId: sampleTarget.targetId,
				},
				{
					detail: "Other device event",
					id: "ev-2",
					kind: "watcher.triggered",
					nodeId: "node-a",
					occurredAtMs: 1_700_000_001_000,
					targetId: headlessTarget.targetId,
				},
			],
			t,
		);
		expect(ledger.goalId).toBe("goal-123");
		expect(ledger.goalTitle).toBe("Check inbox");
		expect(ledger.steps).toHaveLength(2);
		expect(ledger.steps[0]?.state).toBe("ok");
		expect(ledger.steps[1]?.state).toBe("run");
	});

	test("formats relative times per CP-04", () => {
		const t = makeTestI18n("en");
		const now = new Date(2026, 11, 28, 15, 30).getTime();
		const todayEarlier = new Date(2026, 11, 28, 9, 5).getTime();
		const yesterday = new Date(2026, 11, 27, 20, 0).getTime();
		const older = new Date(2026, 10, 3, 12, 0).getTime();

		expect(formatRelativeTime(todayEarlier, t, now)).toBe("09:05");
		expect(formatRelativeTime(yesterday, t, now)).toBe("Yesterday");
		expect(formatRelativeTime(older, t, now)).toContain("3");
	});

	test("formats offline last seen as relative duration (P-PL-10 / D5)", () => {
		const t = makeTestI18n("en");
		const now = 1_700_000_000_000;
		expect(formatLastSeen(now - 20_000, t, now)).toBe("Online just now");
		expect(formatLastSeen(now - 12 * 60_000, t, now)).toBe("Last seen 12m ago");
		expect(formatLastSeen(now - 6 * 3_600_000, t, now)).toBe("Last seen 6h ago");
		expect(formatLastSeen(now - 3 * 86_400_000, t, now)).toBe("Last seen 3d ago");
	});
});
