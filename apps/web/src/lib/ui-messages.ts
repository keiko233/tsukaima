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
		dialog: {
			close: m.ui_dialog_close(),
			dragHandle: m.ui_dialog_drag_handle(),
		},
		confirmDialog: {
			cancel: m.ui_confirm_cancel(),
		},
		unsavedChanges: {
			title: m.ui_unsaved_title({ name: "{name}" }),
			body: m.ui_unsaved_body({ count: "{count}" }),
			saveAndLeave: m.ui_unsaved_save_and_leave(),
			dontSave: m.ui_unsaved_dont_save(),
			stayHere: m.ui_unsaved_stay_here(),
			saveFailed: m.ui_unsaved_save_failed(),
		},
		drawer: {
			close: m.ui_drawer_close(),
			dragHandle: m.ui_drawer_drag_handle(),
		},
		menu: {
			moreActions: m.ui_menu_more_actions(),
			close: m.ui_menu_close(),
			dragHandle: m.ui_menu_drag_handle(),
		},
		toast: {
			undo: m.ui_toast_undo(),
			dismiss: m.ui_toast_dismiss(),
			regionLabel: m.ui_toast_region_label(),
		},
		saveBar: {
			unsaved: m.ui_save_bar_unsaved({ count: "{count}" }),
			invalid: m.ui_save_bar_invalid({ count: "{count}" }),
			save: m.ui_save_bar_save(),
			discard: m.ui_save_bar_discard(),
		},
		commandPalette: {
			title: m.ui_palette_title(),
			placeholder: m.ui_palette_placeholder(),
			filterAll: m.ui_palette_filter_all(),
			filterChats: m.ui_palette_filter_chats(),
			filterTasks: m.ui_palette_filter_tasks(),
			filterSettings: m.ui_palette_filter_settings(),
			filterCommands: m.ui_palette_filter_commands(),
			groupChats: m.ui_palette_group_chats(),
			groupTasks: m.ui_palette_group_tasks(),
			groupSettings: m.ui_palette_group_settings(),
			groupLibrary: m.ui_palette_group_library(),
			groupCommands: m.ui_palette_group_commands(),
			empty: m.ui_palette_empty({ query: "{query}" }),
			resultCount: m.ui_palette_result_count({ count: "{count}" }),
			loading: m.ui_palette_loading(),
			hintSelect: m.ui_palette_hint_select(),
			hintActions: m.ui_palette_hint_actions(),
			actionsBack: m.ui_palette_actions_back(),
		},
	};
}
