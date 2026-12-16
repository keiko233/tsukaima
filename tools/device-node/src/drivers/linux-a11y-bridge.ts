import {
	normalizedBoundsCenter,
	normalizedToPixel,
	pixelBoundsToNormalized,
	type DeviceA11yAction,
	type DeviceResolution,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import type { ExecCommandOptions, ExecCommandResult } from "./types.ts";

export type ScopedLinuxExec = (
	command: readonly string[],
	options?: ExecCommandOptions,
) => Promise<ExecCommandResult>;
import { decodeUtf8, type AccessibilityActionStep } from "./types.ts";

export interface RawLinuxAtSpiEntry {
	readonly actions?: readonly string[];
	readonly checkable?: boolean;
	readonly checked?: boolean;
	readonly depth?: number;
	readonly desc?: string;
	readonly editable?: boolean;
	readonly enabled?: boolean;
	readonly focused?: boolean;
	readonly h: number;
	readonly interactive: boolean;
	readonly label: string;
	readonly password?: boolean;
	readonly resourceId?: string;
	readonly role: string;
	readonly scrollable?: boolean;
	readonly selected?: boolean;
	readonly value?: string;
	readonly w: number;
	readonly x: number;
	readonly y: number;
}

export const ATSPI_TREE_PROBE_SCRIPT = `
import json, sys
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
    max_nodes = int(sys.argv[1]) if len(sys.argv) > 1 else 80
    desktop = Atspi.get_desktop(0)
    out = []
    INTERACTIVE_ROLES = {
        "push button", "toggle button", "check box", "radio button",
        "text", "entry", "password text", "combo box", "menu item",
        "check menu item", "radio menu item", "page tab", "link",
        "slider", "spin button", "scroll bar", "list item", "tree item"
    }
    SCROLL_ROLES = {"scroll pane", "viewport", "list", "tree", "table"}

    def collect_actions(node):
        names = []
        try:
            act = node.get_action_iface()
            if act:
                for idx in range(min(act.get_n_actions(), 8)):
                    nm = (act.get_action_name(idx) or "").strip().lower()
                    if nm:
                        names.append(nm)
        except Exception:
            pass
        return names

    def read_text_val(node):
        try:
            txt = node.get_text_iface()
            if txt:
                cnt = txt.get_character_count()
                if cnt > 0:
                    return (txt.get_text(0, min(cnt, 512)) or "").strip()
        except Exception:
            pass
        return ""

    def walk(node, depth=0, app_name=""):
        if not node or len(out) >= max_nodes or depth > 10:
            return
        try:
            role = (node.get_role_name() or "widget").strip().lower()
            name = (node.get_name() or "").strip()
            cur_app = app_name or (name if depth == 0 else "")
            state = node.get_state_set()
            showing = state.contains(Atspi.StateType.SHOWING)
            if showing:
                comp = node.get_component_iface()
                if comp:
                    ext = comp.get_extents(Atspi.CoordType.SCREEN)
                    raw_actions = collect_actions(node)
                    editable = state.contains(Atspi.StateType.EDITABLE) or role in ("entry", "password text")
                    checkable = state.contains(Atspi.StateType.CHECKABLE) or role in ("check box", "radio button", "toggle button", "check menu item")
                    checked = state.contains(Atspi.StateType.CHECKED)
                    focused = state.contains(Atspi.StateType.FOCUSED)
                    selected = state.contains(Atspi.StateType.SELECTED)
                    enabled = state.contains(Atspi.StateType.ENABLED)
                    scrollable = role in SCROLL_ROLES
                    interactive = (role in INTERACTIVE_ROLES) or editable or checkable or scrollable or (len(raw_actions) > 0)
                    if ext.width > 0 and ext.height > 0 and (interactive or name):
                        desc = (node.get_description() or "").strip()
                        val = read_text_val(node) if editable else ""
                        aid = ""
                        try:
                            aid = (node.get_accessible_id() or "").strip()
                        except Exception:
                            pass
                        out.append({
                            "role": role.replace(" ", "_"),
                            "label": name,
                            "desc": desc,
                            "value": val,
                            "resourceId": aid or cur_app,
                            "interactive": interactive,
                            "enabled": enabled,
                            "focused": focused,
                            "checked": checked,
                            "checkable": checkable,
                            "selected": selected,
                            "editable": editable,
                            "scrollable": scrollable,
                            "password": role == "password text",
                            "actions": raw_actions,
                            "depth": depth,
                            "x": ext.x,
                            "y": ext.y,
                            "w": ext.width,
                            "h": ext.height,
                        })
            for i in range(min(node.get_child_count(), 48)):
                walk(node.get_child_at_index(i), depth + 1, cur_app)
        except Exception:
            pass

    for i in range(desktop.get_child_count()):
        walk(desktop.get_child_at_index(i), 0, "")
    print(json.dumps(out))
except Exception:
    print("[]")
`.trim();

/**
 * Execute an AT-SPI2 accessibility action directly via `Atspi.Action`, `Atspi.EditableText`,
 * or `Atspi.Component.grab_focus` without moving or seizing the user's physical mouse cursor.
 * Exits 0 and prints `{"ok":true,...}` when handled natively; exits 3 when the widget lacks
 * the requested AT-SPI interface so the caller can gracefully fall back to synthetic input.
 */
export const ATSPI_EXEC_ACTION_SCRIPT = `
import json, sys
try:
    import gi
    gi.require_version('Atspi', '2.0')
    from gi.repository import Atspi
    req = json.loads(sys.argv[1])
    target_cx = float(req.get("cx", -1))
    target_cy = float(req.get("cy", -1))
    want_role = (req.get("role") or "").strip().lower()
    want_label = (req.get("label") or "").strip().lower()
    action_kind = req.get("action") or "click"
    text_arg = req.get("text") or ""

    desktop = Atspi.get_desktop(0)
    best = None
    best_score = -1e9

    def score_node(node, depth):
        global best, best_score
        if not node or depth > 10:
            return
        try:
            state = node.get_state_set()
            if state.contains(Atspi.StateType.SHOWING):
                comp = node.get_component_iface()
                if comp:
                    ext = comp.get_extents(Atspi.CoordType.SCREEN)
                    if ext.width > 0 and ext.height > 0:
                        role = (node.get_role_name() or "widget").strip().lower().replace(" ", "_")
                        name = (node.get_name() or "").strip()
                        cx = ext.x + ext.width / 2.0
                        cy = ext.y + ext.height / 2.0
                        dist = abs(cx - target_cx) + abs(cy - target_cy)
                        sc = -dist
                        if want_role and role == want_role:
                            sc += 150.0
                        if want_label and want_label in name.lower():
                            sc += 250.0
                        if sc > best_score and dist < 240:
                            best_score = sc
                            best = node
            for i in range(min(node.get_child_count(), 48)):
                score_node(node.get_child_at_index(i), depth + 1)
        except Exception:
            pass

    for i in range(desktop.get_child_count()):
        score_node(desktop.get_child_at_index(i), 0)

    if best is None:
        sys.exit(3)

    if action_kind == "focus":
        comp = best.get_component_iface()
        if comp and comp.grab_focus():
            print(json.dumps({"ok": True, "via": "atspi.grab_focus"}))
            sys.exit(0)
        sys.exit(3)

    if action_kind in ("set_text", "clear_text"):
        comp = best.get_component_iface()
        if comp:
            try:
                comp.grab_focus()
            except Exception:
                pass
        ed = best.get_editable_text_iface()
        new_val = "" if action_kind == "clear_text" else text_arg
        if ed and ed.set_text_contents(new_val):
            print(json.dumps({"ok": True, "via": "atspi.editable_text"}))
            sys.exit(0)
        sys.exit(3)

    act = best.get_action_iface()
    if act and act.get_n_actions() > 0:
        preferred = {
            "click": ("click", "press", "activate", "jump", "toggle"),
            "select": ("select", "activate", "click", "press"),
            "expand": ("expand or contract", "expand", "open", "activate", "click"),
            "collapse": ("expand or contract", "collapse", "close", "activate", "click"),
            "long_click": ("menu", "showmenu", "press", "click"),
        }.get(action_kind, ())
        chosen = -1
        names = [(act.get_action_name(i) or "").strip().lower() for i in range(act.get_n_actions())]
        for cand in preferred:
            for idx, nm in enumerate(names):
                if cand == nm or cand in nm:
                    chosen = idx
                    break
            if chosen >= 0:
                break
        if chosen < 0 and action_kind in ("click", "select", "expand", "collapse"):
            chosen = 0
        if chosen >= 0 and act.do_action(chosen):
            print(json.dumps({"ok": True, "via": f"atspi.action:{names[chosen]}"}))
            sys.exit(0)
    sys.exit(3)
except SystemExit:
    raise
except Exception:
    sys.exit(3)
`.trim();

function mapAtSpiActions(entry: RawLinuxAtSpiEntry): readonly DeviceA11yAction[] {
	if (entry.enabled === false) return [];
	const set = new Set<DeviceA11yAction>();
	const rawNames = entry.actions ?? [];
	for (const raw of rawNames) {
		const lower = raw.toLowerCase();
		if (
			lower.includes("click") ||
			lower.includes("press") ||
			lower.includes("activate") ||
			lower.includes("toggle") ||
			lower.includes("jump")
		) {
			set.add("click");
		}
		if (lower.includes("expand")) set.add("expand");
		if (lower.includes("collapse") || lower.includes("contract")) set.add("collapse");
		if (lower.includes("menu")) set.add("long_click");
	}
	if (entry.interactive && set.size === 0) {
		set.add("click");
	}
	set.add("focus");
	if (entry.editable) {
		set.add("set_text");
		set.add("clear_text");
	}
	if (entry.scrollable) {
		set.add("scroll_forward");
		set.add("scroll_backward");
	}
	return [...set];
}

export function normalizeLinuxAtSpiEntries(
	raw: readonly RawLinuxAtSpiEntry[],
	resolution: DeviceResolution,
	maxNodes: number,
): DeviceUiNode[] {
	return raw.slice(0, maxNodes).map((item, index) => {
		const actions = mapAtSpiActions(item);
		const label = item.label.trim();
		const desc = item.desc?.trim() ?? "";
		const val = item.value?.trim() ?? "";
		const rid = item.resourceId?.trim() ?? "";
		return {
			...(actions.length > 0 ? { actions: [...actions] } : {}),
			bounds: pixelBoundsToNormalized(
				{ x1: item.x, x2: item.x + item.w, y1: item.y, y2: item.y + item.h },
				resolution,
			),
			...(item.checkable ? { checkable: true } : {}),
			...(item.checkable || item.checked ? { checked: Boolean(item.checked) } : {}),
			...(desc.length > 0 && desc !== label ? { contentDescription: desc.slice(0, 512) } : {}),
			...(typeof item.depth === "number" ? { depth: item.depth } : {}),
			...(item.editable ? { editable: true } : {}),
			enabled: item.enabled !== false,
			...(item.focused ? { focused: true } : {}),
			interactive: item.interactive,
			...(label.length > 0 ? { label: label.slice(0, 512) } : {}),
			...(item.password ? { password: true } : {}),
			ref: `#${index + 1}`,
			...(rid.length > 0 ? { resourceId: rid.slice(0, 256) } : {}),
			role: item.role.slice(0, 128),
			...(item.scrollable ? { scrollable: true } : {}),
			...(item.selected ? { selected: true } : {}),
			...(val.length > 0 ? { value: val.slice(0, 512) } : {}),
		};
	});
}

export async function tryExecuteLinuxAtSpiAction(input: {
	readonly exec: ScopedLinuxExec;
	readonly node: DeviceUiNode;
	readonly resolution: DeviceResolution;
	readonly step: AccessibilityActionStep;
}): Promise<boolean> {
	const { exec, node, resolution, step } = input;
	if (step.action === "scroll_forward" || step.action === "scroll_backward") {
		return false;
	}
	const centerNorm = normalizedBoundsCenter(node.bounds);
	const pt = normalizedToPixel(centerNorm, resolution);
	const payload = JSON.stringify({
		action: step.action,
		cx: pt.x,
		cy: pt.y,
		label: node.label ?? "",
		role: node.role,
		...(step.text === undefined ? {} : { text: step.text }),
	});
	const res = await exec(["python3", "-c", ATSPI_EXEC_ACTION_SCRIPT, payload], {
		timeoutMs: 2_500,
	});
	if (res.exitCode !== 0) return false;
	return (
		decodeUtf8(res.stdout).includes('"ok": true') || decodeUtf8(res.stdout).includes('"ok":true')
	);
}
