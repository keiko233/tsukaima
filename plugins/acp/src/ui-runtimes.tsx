"use client";

import { Button, StatusIcon, usePluginI18n, usePluginToast } from "@tsukaima/sdk/ui";
import { LogIn } from "lucide-react";
import type { AcpAuthProviderStatus } from "./auth.ts";
import type { AcpCustomPackageStatus, AcpRuntimeBinaryStatus } from "./installer.ts";

function sourceLabel(t: (key: string) => string, source: AcpRuntimeBinaryStatus["source"]): string {
	switch (source) {
		case "managed":
			return t("runtime_source_managed");
		case "system":
			return t("runtime_source_system");
		case "none":
			return t("runtime_source_none");
	}
}

export function RuntimeRow({
	authStatus,
	busy,
	loggingIn,
	onCheck,
	onInstall,
	onLogin,
	onUninstall,
	runtime,
}: {
	readonly authStatus?: AcpAuthProviderStatus;
	readonly busy: boolean;
	readonly loggingIn: boolean;
	readonly onCheck: () => void;
	readonly onInstall: () => void;
	readonly onLogin?: () => void;
	readonly onUninstall: () => void;
	readonly runtime: AcpRuntimeBinaryStatus;
}) {
	const t = usePluginI18n();
	const toast = usePluginToast();
	const installed = runtime.source !== "none";

	return (
		<div className="flex flex-wrap items-start justify-between gap-3 border-t border-border px-4 py-3 first:border-t-0">
			<div className="flex min-w-0 items-start gap-3">
				<span className="mt-1">
					<StatusIcon state={installed ? "on" : "unknown"} size={14} />
				</span>
				<div className="min-w-0 space-y-1">
					<div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
						<span className="font-mono text-base font-medium">{runtime.binaryName}</span>
						<span className="text-xs text-muted-foreground">{runtime.displayName}</span>
					</div>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
						<span>{sourceLabel(t.t, runtime.source)}</span>
						<span className="font-mono">{runtime.version ?? t.t("version_unknown")}</span>
						{authStatus === undefined || authStatus.authenticated === null ? null : (
							<span
								className={
									authStatus.authenticated ? "font-medium text-success" : "text-warning"
								}
							>
								{authStatus.authenticated ? t.t("auth_signed_in") : t.t("auth_signed_out")}
								{authStatus.detail === undefined ? "" : ` · ${authStatus.detail}`}
							</span>
						)}
					</div>
					{runtime.binaryPath === undefined ? null : (
						<div className="font-mono text-xs break-all text-muted-foreground">
							{t.t("binary_path")}: {runtime.binaryPath}
						</div>
					)}
					{runtime.installMethod === "system" && runtime.installHint !== undefined ? (
						<p className="text-xs text-muted-foreground">{runtime.installHint}</p>
					) : null}
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-1.5 touch:gap-2">
				{installed && onLogin !== undefined ? (
					<Button
						disabled={busy || loggingIn}
						leadingIcon={<LogIn />}
						loading={loggingIn}
						size="sm"
						variant="secondary"
						onClick={onLogin}
					>
						{loggingIn ? t.t("auth_logging_in") : t.t("auth_login")}
					</Button>
				) : null}
				{runtime.installMethod === "system" ? (
					<>
						<Button disabled={busy} size="sm" variant="secondary" onClick={onCheck}>
							{t.t("runtime_check")}
						</Button>
						{runtime.installHint === undefined ? null : (
							<Button
								disabled={busy}
								size="sm"
								variant="ghost"
								onClick={() => toast.info(t.t("runtime_install_guide"), runtime.installHint)}
							>
								{t.t("runtime_install_guide")}
							</Button>
						)}
					</>
				) : (
					<>
						<Button
							disabled={busy}
							size="sm"
							variant={installed ? "secondary" : "primary"}
							onClick={onInstall}
						>
							{installed ? t.t("runtime_update") : t.t("runtime_install")}
						</Button>
						{runtime.source === "managed" ? (
							<Button disabled={busy} size="sm" variant="ghost" onClick={onUninstall}>
								{t.t("runtime_uninstall")}
							</Button>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}

export function CustomPackageRow({
	busy,
	onUninstall,
	pkg,
}: {
	readonly busy: boolean;
	readonly onUninstall: () => void;
	readonly pkg: AcpCustomPackageStatus;
}) {
	const t = usePluginI18n();
	return (
		<div className="flex flex-wrap items-start justify-between gap-3 border-t border-border px-4 py-3 first:border-t-0">
			<div className="flex min-w-0 items-start gap-3">
				<span className="mt-1">
					<StatusIcon state={pkg.source === "none" ? "unknown" : "on"} size={14} />
				</span>
				<div className="min-w-0 space-y-1">
					<div className="font-mono text-base font-medium break-all">{pkg.packageName}</div>
					<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
						<span>{sourceLabel(t.t, pkg.source)}</span>
						<span>
							{t.t("package_version_spec")}: <span className="font-mono">{pkg.versionSpec}</span>
						</span>
						<span>
							{t.t("package_binary")}: <span className="font-mono">{pkg.binaryName}</span>
						</span>
						{pkg.version === undefined ? null : <span className="font-mono">{pkg.version}</span>}
					</div>
					{pkg.binaryPath === undefined ? null : (
						<div className="font-mono text-xs break-all text-muted-foreground">
							{pkg.binaryPath}
						</div>
					)}
				</div>
			</div>
			<Button disabled={busy} size="sm" variant="ghost" onClick={onUninstall}>
				{t.t("runtime_uninstall")}
			</Button>
		</div>
	);
}
