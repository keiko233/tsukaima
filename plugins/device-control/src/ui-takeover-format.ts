import type { DeviceStreamCodec } from "@tsukaima/contracts";
import type { ConsoleStreamMode } from "./ui-console-protocol.ts";

export interface PointerDownRecord {
	readonly button: number;
	readonly clientX: number;
	readonly clientY: number;
	readonly normX: number;
	readonly normY: number;
}

export function formatCodecLabel(codec: DeviceStreamCodec | null): string {
	if (codec === "hevc") return "HEVC";
	if (codec === "jpeg") return "JPEG";
	return "H.264";
}

export function formatStreamModeBadge(
	mode: ConsoleStreamMode,
	codec: DeviceStreamCodec | null,
	t: (key: string) => string,
): string {
	if (mode === "webcodecs") return `${t("console_mode_webcodecs")} ${formatCodecLabel(codec)}`;
	if (mode === "jpeg-stream") return t("console_mode_jpeg_stream");
	return t("console_mode_polling");
}
