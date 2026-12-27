import type { LocaleMessages } from "@tsukaima/ui";
import * as m from "@/paraglide/messages";
import type { Locale } from "@/paraglide/runtime";

export function buildUiMessages(locale?: Locale): LocaleMessages {
	const opts = locale === undefined ? undefined : { locale };
	return {
		status: {
			run: m.ui_status_run(undefined, opts),
			wait: m.ui_status_wait(undefined, opts),
			ok: m.ui_status_ok(undefined, opts),
			bad: m.ui_status_bad(undefined, opts),
			pause: m.ui_status_pause(undefined, opts),
			queue: m.ui_status_queue(undefined, opts),
			plan: m.ui_status_plan(undefined, opts),
			off: m.ui_status_off(undefined, opts),
			unknown: m.ui_status_unknown(undefined, opts),
			on: m.ui_status_on(undefined, opts),
		},
		field: {
			required: m.ui_field_required(undefined, opts),
		},
		select: {
			searchPlaceholder: m.ui_select_search_placeholder(undefined, opts),
			searchLabel: m.ui_select_search_label(undefined, opts),
			empty: m.ui_select_empty(undefined, opts),
		},
		chip: {
			remove: m.ui_chip_remove({ name: "{name}" }, opts),
			removeFallback: m.ui_chip_remove_fallback(undefined, opts),
		},
		toolbar: {
			selectedCount: m.ui_toolbar_selected_count({ count: "{count}" }, opts),
			clearSelection: m.ui_toolbar_clear_selection(undefined, opts),
		},
		preferenceRow: {
			resetToDefault: m.ui_preference_reset_to_default(undefined, opts),
		},
		settingsGroup: {
			itemCount: m.ui_settings_group_item_count({ count: "{count}" }, opts),
			modifiedCount: m.ui_settings_group_modified_count({ count: "{count}" }, opts),
		},
		runLedger: {
			stop: m.ui_run_ledger_stop(undefined, opts),
		},
		pageHeader: {
			moreActions: m.ui_menu_more_actions(undefined, opts),
		},
		errorState: {
			retry: m.ui_error_state_retry(undefined, opts),
			details: m.ui_error_state_details(undefined, opts),
		},
		skeleton: {
			loading: m.ui_skeleton_loading(undefined, opts),
		},
		codeBlock: {
			copy: m.ui_code_block_copy(undefined, opts),
			copied: m.ui_code_block_copied(undefined, opts),
		},
		dialog: {
			close: m.ui_dialog_close(undefined, opts),
			dragHandle: m.ui_dialog_drag_handle(undefined, opts),
		},
		confirmDialog: {
			cancel: m.ui_confirm_cancel(undefined, opts),
		},
		unsavedChanges: {
			title: m.ui_unsaved_title({ name: "{name}" }, opts),
			body: m.ui_unsaved_body({ count: "{count}" }, opts),
			saveAndLeave: m.ui_unsaved_save_and_leave(undefined, opts),
			dontSave: m.ui_unsaved_dont_save(undefined, opts),
			stayHere: m.ui_unsaved_stay_here(undefined, opts),
			saveFailed: m.ui_unsaved_save_failed(undefined, opts),
		},
		drawer: {
			close: m.ui_drawer_close(undefined, opts),
			dragHandle: m.ui_drawer_drag_handle(undefined, opts),
		},
		menu: {
			moreActions: m.ui_menu_more_actions(undefined, opts),
			close: m.ui_menu_close(undefined, opts),
			dragHandle: m.ui_menu_drag_handle(undefined, opts),
		},
		toast: {
			undo: m.ui_toast_undo(undefined, opts),
			dismiss: m.ui_toast_dismiss(undefined, opts),
			regionLabel: m.ui_toast_region_label(undefined, opts),
		},
		saveBar: {
			unsaved: m.ui_save_bar_unsaved({ count: "{count}" }, opts),
			invalid: m.ui_save_bar_invalid({ count: "{count}" }, opts),
			save: m.ui_save_bar_save(undefined, opts),
			discard: m.ui_save_bar_discard(undefined, opts),
		},
		commandPalette: {
			title: m.ui_palette_title(undefined, opts),
			placeholder: m.ui_palette_placeholder(undefined, opts),
			filterAll: m.ui_palette_filter_all(undefined, opts),
			filterChats: m.ui_palette_filter_chats(undefined, opts),
			filterTasks: m.ui_palette_filter_tasks(undefined, opts),
			filterSettings: m.ui_palette_filter_settings(undefined, opts),
			filterCommands: m.ui_palette_filter_commands(undefined, opts),
			groupChats: m.ui_palette_group_chats(undefined, opts),
			groupTasks: m.ui_palette_group_tasks(undefined, opts),
			groupSettings: m.ui_palette_group_settings(undefined, opts),
			groupLibrary: m.ui_palette_group_library(undefined, opts),
			groupContacts: m.ui_palette_group_contacts(undefined, opts),
			groupCommands: m.ui_palette_group_commands(undefined, opts),
			empty: m.ui_palette_empty({ query: "{query}" }, opts),
			resultCount: m.ui_palette_result_count({ count: "{count}" }, opts),
			loading: m.ui_palette_loading(undefined, opts),
			hintSelect: m.ui_palette_hint_select(undefined, opts),
			hintActions: m.ui_palette_hint_actions(undefined, opts),
			actionsBack: m.ui_palette_actions_back(undefined, opts),
			close: m.ui_palette_close(undefined, opts),
		},
	};
}
