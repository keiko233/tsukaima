import type { LocaleMessages } from "@tsukaima/ui";
import * as m from "@/paraglide/messages";

export function buildUiMessages(): LocaleMessages {
	return {
		status: {
			run: m.ui_status_run(),
			wait: m.ui_status_wait(),
			ok: m.ui_status_ok(),
			bad: m.ui_status_bad(),
			pause: m.ui_status_pause(),
			queue: m.ui_status_queue(),
			plan: m.ui_status_plan(),
			off: m.ui_status_off(),
			unknown: m.ui_status_unknown(),
			on: m.ui_status_on(),
		},
		field: {
			required: m.ui_field_required(),
		},
		select: {
			searchPlaceholder: m.ui_select_search_placeholder(),
			searchLabel: m.ui_select_search_label(),
			empty: m.ui_select_empty(),
		},
		chip: {
			remove: m.ui_chip_remove({ name: "{name}" }),
			removeFallback: m.ui_chip_remove_fallback(),
		},
		toolbar: {
			selectedCount: m.ui_toolbar_selected_count({ count: "{count}" }),
			clearSelection: m.ui_toolbar_clear_selection(),
		},
		preferenceRow: {
			resetToDefault: m.ui_preference_reset_to_default(),
		},
		settingsGroup: {
			itemCount: m.ui_settings_group_item_count({ count: "{count}" }),
			modifiedCount: m.ui_settings_group_modified_count({ count: "{count}" }),
		},
		runLedger: {
			stop: m.ui_run_ledger_stop(),
		},
		errorState: {
			retry: m.ui_error_state_retry(),
			details: m.ui_error_state_details(),
		},
		skeleton: {
			loading: m.ui_skeleton_loading(),
		},
		codeBlock: {
			copy: m.ui_code_block_copy(),
			copied: m.ui_code_block_copied(),
		},
	};
}
