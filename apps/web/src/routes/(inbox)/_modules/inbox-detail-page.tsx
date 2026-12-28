"use client";

import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Button, EmptyState, ErrorState, Skeleton } from "@tsukaima/ui";
import { CircleCheck } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { m } from "@/paraglide/messages";
import { useInboxFeed, useNowTick } from "./inbox-data";
import { InboxDetailGoal } from "./inbox-detail-goal";
import { InboxDetailHandled } from "./inbox-detail-handled";
import { InboxDetailMemory } from "./inbox-detail-memory";
import { InboxDetailRequest } from "./inbox-detail-request";
import { InboxDetailShell } from "./inbox-detail-shared";
import { InboxDetailTask } from "./inbox-detail-task";
import { InboxDetailUpgrade } from "./inbox-detail-upgrade";
import { InboxDetailVoice } from "./inbox-detail-voice";
import {
	afterAnswerItemId,
	filterInboxItems,
	hasOpenOverlay,
	isEditableTarget,
	nextOpenItemId,
	parseInboxKindSearch,
	partitionInboxItems,
} from "./inbox-helpers";

const AUTO_ADVANCE_GUARD_MS = 500;

export function InboxDetailPage({ itemId }: { readonly itemId: string }) {
	const navigate = useNavigate();
	const rawKind = useRouterState({
		select: (state) => (state.location.search as { kind?: unknown }).kind,
	});
	const kindFilter = parseInboxKindSearch(rawKind);
	const inbox = useInboxFeed();
	const nowMs = useNowTick(15_000);
	const handlersRef = useRef<{ readonly onAllow?: () => void; readonly onDeny?: () => void }>({});
	const advanceFocusRef = useRef<string | undefined>(undefined);
	const autoAdvancedAtRef = useRef<number>(0);
	const currentItemIdRef = useRef(itemId);
	const prevItemIdRef = useRef(itemId);
	const userNavigatedToRef = useRef<string | undefined>(undefined);
	const orderedOpenRef = useRef<readonly (typeof allItems)[number][]>([]);
	const kindFilterRef = useRef(kindFilter);
	currentItemIdRef.current = itemId;
	kindFilterRef.current = kindFilter;

	const allItems = inbox.data?.items ?? [];
	const handled = inbox.data?.handled ?? [];
	const filtered = filterInboxItems(allItems, kindFilter);
	const { blocking, later } = partitionInboxItems(filtered);
	const orderedOpen = [...blocking, ...later];
	orderedOpenRef.current = orderedOpen;

	const activeItem = allItems.find((entry) => entry.id === itemId);
	const activeHandled = activeItem ? undefined : handled.find((entry) => entry.id === itemId);

	const prevOpenIdsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		if (prevItemIdRef.current !== itemId) {
			const prevId = prevItemIdRef.current;
			const wasAutoChange =
				userNavigatedToRef.current !== itemId &&
				prevOpenIdsRef.current.has(prevId) &&
				!allItems.some((entry) => entry.id === prevId);
			userNavigatedToRef.current = undefined;
			if (wasAutoChange) {
				// Auto-advance (answer, expiry, or external removal): guard A/D for 500 ms.
				autoAdvancedAtRef.current = Date.now();
			}
			prevItemIdRef.current = itemId;
		}
		prevOpenIdsRef.current = new Set(allItems.map((entry) => entry.id));
	}, [allItems, itemId]);

	const registerHandlers = useCallback(
		(handlers: { readonly onAllow?: () => void; readonly onDeny?: () => void }) => {
			handlersRef.current = handlers;
		},
		[],
	);

	const moveToNext = useCallback(
		(fromList: readonly (typeof allItems)[number][], currentId: string, focusHeading: boolean) => {
			const nextId = nextOpenItemId(fromList, currentId);
			if (nextId === null || nextId === currentId) return;
			const search = kindFilter === "all" ? {} : { kind: kindFilter };
			userNavigatedToRef.current = nextId;
			if (focusHeading) advanceFocusRef.current = nextId;
			void navigate({
				to: "/inbox/$itemId",
				params: { itemId: nextId },
				search,
				replace: true,
			});
		},
		[kindFilter, navigate],
	);

	const handleAnswered = useCallback(
		(answeredId?: string) => {
			const targetId = answeredId ?? currentItemIdRef.current;
			// P-IN-07: if the operator already moved to another item, move nothing.
			if (currentItemIdRef.current !== targetId) return;
			const nextId = afterAnswerItemId(orderedOpenRef.current, targetId);
			const activeKind = kindFilterRef.current;
			const search = activeKind === "all" ? {} : { kind: activeKind };
			autoAdvancedAtRef.current = Date.now();
			if (nextId !== null) {
				advanceFocusRef.current = nextId;
				void navigate({
					to: "/inbox/$itemId",
					params: { itemId: nextId },
					search,
					replace: true,
				});
			} else {
				void navigate({
					to: "/inbox",
					search,
					replace: true,
				});
			}
		},
		[navigate],
	);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.repeat) return;
			if (event.ctrlKey || event.metaKey || event.altKey) return;
			if (isEditableTarget(event.target) || hasOpenOverlay()) return;
			const key = event.key.toLowerCase();
			if (key === "j") {
				if (orderedOpen.length === 0) return;
				event.preventDefault();
				moveToNext(orderedOpen, itemId, true);
				return;
			}
			if (Date.now() - autoAdvancedAtRef.current < AUTO_ADVANCE_GUARD_MS) return;
			if (key === "a" && handlersRef.current.onAllow) {
				event.preventDefault();
				handlersRef.current.onAllow();
				return;
			}
			if (key === "d" && handlersRef.current.onDeny) {
				event.preventDefault();
				handlersRef.current.onDeny();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [itemId, moveToNext, orderedOpen]);

	const focusHeadingToken = advanceFocusRef.current === itemId ? itemId : undefined;

	useEffect(() => {
		if (advanceFocusRef.current === itemId) {
			advanceFocusRef.current = undefined;
		}
	}, [itemId]);

	if (inbox.isPending) {
		return (
			<InboxDetailShell title={m.inbox_title()} kindFilter={kindFilter}>
				<Skeleton variant="text" count={6} />
			</InboxDetailShell>
		);
	}

	if (inbox.isError) {
		return (
			<InboxDetailShell title={m.inbox_title()} kindFilter={kindFilter}>
				<ErrorState
					variant="block"
					title={m.inbox_error_title()}
					description={inbox.error.message}
					onRetry={() => void inbox.refetch()}
				/>
			</InboxDetailShell>
		);
	}

	if (activeItem) {
		const commonProps = {
			kindFilter,
			nowMs,
			onAnswered: handleAnswered,
			registerHandlers,
			...(focusHeadingToken === undefined ? {} : { focusHeadingToken }),
		};
		switch (activeItem.source) {
			case "task":
				return <InboxDetailTask key={activeItem.id} item={activeItem} {...commonProps} />;
			case "voice":
				return <InboxDetailVoice key={activeItem.id} item={activeItem} {...commonProps} />;
			case "goal":
				return <InboxDetailGoal key={activeItem.id} item={activeItem} {...commonProps} />;
			case "request":
				return <InboxDetailRequest key={activeItem.id} item={activeItem} {...commonProps} />;
			case "memory":
				return <InboxDetailMemory key={activeItem.id} item={activeItem} {...commonProps} />;
			case "upgrade":
				return <InboxDetailUpgrade key={activeItem.id} item={activeItem} {...commonProps} />;
		}
	}

	if (activeHandled) {
		return (
			<InboxDetailHandled
				key={activeHandled.id}
				entry={activeHandled}
				kindFilter={kindFilter}
				{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
			/>
		);
	}

	return (
		<InboxDetailShell title={m.inbox_title()} kindFilter={kindFilter}>
			<EmptyState
				className="py-12"
				icon={<CircleCheck aria-hidden="true" />}
				title={m.inbox_item_vanished()}
				description={m.inbox_item_vanished_description()}
				action={
					<Button
						variant="secondary"
						size="sm"
						render={<Link to="/inbox" search={kindFilter === "all" ? {} : { kind: kindFilter }} />}
					>
						{m.inbox_action_back()}
					</Button>
				}
			/>
		</InboxDetailShell>
	);
}
