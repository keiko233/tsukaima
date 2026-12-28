import { useQuery } from "@tanstack/react-query";
import { Navigate, Outlet, createRootRoute, useRouterState } from "@tanstack/react-router";
import { ErrorState, Spinner } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { authSessionQueryOptions } from "@/lib/auth";
import { useEventStream } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { AppFrame } from "./_modules/shell/app-frame";
import { decideRootAuthGate } from "./_modules/shell/root-auth-gate";
import { UnsavedChangesBlocker } from "./_modules/shell/unsaved-changes-blocker";

/**
 * Auth gate for the whole WebUI. Better Auth's `getSession` is the authority; the oRPC status
 * query only supplies the "no administrator configured yet" guidance. `/login` itself is rendered
 * bare, and an authenticated visitor on `/login` is bounced back to the app.
 */
export function RootLayout() {
	const session = useQuery(authSessionQueryOptions());
	const status = useQuery(orpc.auth.status.queryOptions({ retry: false }));
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const authenticated = session.data !== null && session.data !== undefined;
	useEventStream(authenticated);

	const decision = decideRootAuthGate({
		authenticated,
		pathname,
		sessionError: session.isError,
		sessionPending: session.isPending,
		statusPending: status.isPending,
	});

	if (decision === "loading") {
		return (
			<div className="grid h-dvh place-items-center bg-background">
				<Spinner size={16} label={m.shell_loading()} />
			</div>
		);
	}

	if (decision === "error") {
		const description =
			session.error instanceof Error && session.error.message.trim().length > 0
				? session.error.message
				: m.shell_session_check_failed_body();
		return (
			<div className="grid h-dvh place-items-center bg-background px-6">
				<ErrorState
					variant="block"
					title={m.shell_session_check_failed()}
					description={description}
					onRetry={() => {
						void session.refetch();
						if (!status.isSuccess) void status.refetch();
					}}
				/>
			</div>
		);
	}

	if (decision === "redirect-login") return <Navigate replace to="/login" />;
	if (decision === "redirect-home") return <Navigate replace to="/" />;

	return decision === "login" ? (
		<>
			<UnsavedChangesBlocker />
			<Outlet />
		</>
	) : (
		<>
			<UnsavedChangesBlocker />
			<AppFrame>
				<Outlet />
			</AppFrame>
		</>
	);
}

export const Route = createRootRoute({ component: RootLayout });
