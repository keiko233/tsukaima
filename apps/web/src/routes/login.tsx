import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { CircleAlert } from "lucide-react";
import { useState } from "react";
import { Button, Field, Input } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { authClient, authSessionQueryKey } from "@/lib/auth";
import { m } from "@/paraglide/messages";

export const Route = createFileRoute("/login")({ component: LoginPage });

interface AuthClientError extends Error {
	readonly code?: string;
	readonly status?: number;
}

function loginErrorMessage(error: unknown): string {
	const failure = error as Partial<AuthClientError> | null;
	if (failure?.status === 429 || failure?.code === "RATE_LIMITED") {
		return m.shell_login_rate_limited();
	}
	if (failure?.status === 401 || failure?.code === "INVALID_USERNAME_OR_PASSWORD") {
		return m.shell_login_invalid_credentials();
	}
	return m.shell_login_failed();
}

function LoginPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const status = useQuery(orpc.auth.status.queryOptions({ retry: false }));
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const login = useMutation({
		mutationFn: async (input: { password: string; username: string }) => {
			const { data, error } = await authClient.signIn.username(input);
			if (error !== null) {
				const failure = new Error(error.message) as Error & {
					code?: string;
					status?: number;
				};
				failure.code = error.code;
				failure.status = error.status;
				throw failure;
			}
			return data;
		},
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: authSessionQueryKey }),
				queryClient.invalidateQueries({ queryKey: orpc.auth.status.queryKey() }),
			]);
			void navigate({ replace: true, to: "/" });
		},
	});

	const configured = status.data?.configured !== false;
	const errorText = login.error === null ? null : loginErrorMessage(login.error);

	return (
		<main className="grid h-dvh place-items-center overflow-y-auto bg-sidebar">
			<div className="flex w-[min(408px,100%)] flex-col gap-6 p-6">
				<div className="flex flex-col gap-3">
					<img
						src="/brand/tsukaima-square.svg"
						alt=""
						className="size-12 rounded-xl"
						width={48}
						height={48}
					/>
					<div className="flex flex-col gap-1">
						<h1 className="text-2xl font-semibold text-ink">{m.shell_login_title()}</h1>
						<p className="text-base text-muted-foreground">{m.shell_login_subtitle()}</p>
					</div>
				</div>

				{configured ? (
					<form
						className="flex flex-col gap-6"
						onSubmit={(event) => {
							event.preventDefault();
							login.mutate({ password, username: username.trim() });
						}}
					>
						<div className="flex flex-col gap-4">
							<Field label={m.shell_login_username()}>
								<Input
									size="lg"
									autoComplete="username"
									autoFocus
									onValueChange={setUsername}
									value={username}
									className="h-11"
								/>
							</Field>
							<Field label={m.shell_login_password()}>
								<Input
									size="lg"
									autoComplete="current-password"
									invalid={errorText !== null}
									onValueChange={setPassword}
									type="password"
									value={password}
									className="h-11"
								/>
							</Field>
							{errorText === null ? null : (
								<p
									role="alert"
									className="inline-flex items-start gap-1.5 text-sm text-destructive"
								>
									<CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
									<span>{errorText}</span>
								</p>
							)}
						</div>

						<Button
							variant="primary"
							size="lg"
							fullWidth
							loading={login.isPending}
							disabled={username.trim() === "" || password === ""}
							type="submit"
							className="h-11"
						>
							{m.shell_login_submit()}
						</Button>
					</form>
				) : (
					<p className="text-base leading-relaxed text-muted-foreground">
						{m.shell_login_not_configured()}
					</p>
				)}

				<p className="text-xs text-muted-foreground">{m.shell_login_footnote()}</p>
			</div>
		</main>
	);
}
