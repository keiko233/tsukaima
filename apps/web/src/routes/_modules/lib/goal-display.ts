import { m } from "@/paraglide/messages";

/**
 * Shared localized label for goal event types (P-TK-22).
 * Unknown event types fall back to a neutral word rather than exposing the raw code.
 */
export function goalEventLabel(eventType: string): string {
	switch (eventType) {
		case "created":
			return m.inbox_goal_event_created();
		case "started":
			return m.inbox_goal_event_started();
		case "progress":
			return m.inbox_goal_event_progress();
		case "step":
			return m.inbox_goal_event_step();
		case "waiting":
			return m.inbox_goal_event_waiting();
		case "observation_requested":
			return m.inbox_goal_event_observation_requested();
		case "action_started":
			return m.inbox_goal_event_action_started();
		case "action_finished":
			return m.inbox_goal_event_action_finished();
		case "watcher_triggered":
			return m.inbox_goal_event_watcher_triggered();
		case "human_intervened":
			return m.inbox_goal_event_human_intervened();
		case "steer_received":
			return m.inbox_goal_event_steer_received();
		case "pause_requested":
			return m.inbox_goal_event_pause_requested();
		case "resume_requested":
			return m.inbox_goal_event_resume_requested();
		case "needs_attention":
			return m.inbox_goal_event_needs_attention();
		case "budget_exhausted":
			return m.inbox_goal_event_budget_exhausted();
		case "completed":
			return m.inbox_goal_event_completed();
		case "failed":
			return m.inbox_goal_event_failed();
		case "cancelled":
			return m.inbox_goal_event_cancelled();
		default:
			return m.tasks_v2_goal_event_unknown();
	}
}
