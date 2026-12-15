//! Key name and ASCII character mapping to Linux evdev keycodes and X11 keysyms.

/// A single keystroke required to type a character or press a named key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Keystroke {
    /// Linux input-event-codes.h evdev keycode (e.g. `KEY_A = 30`, `KEY_ENTER = 28`).
    pub evdev_code: u16,
    /// X11 keysym (e.g. `0x0061` for `'a'`, `0xFF0D` for Return).
    pub x11_keysym: u32,
    /// Whether Left Shift (`KEY_LEFTSHIFT = 42`) must be held while pressing `evdev_code`.
    pub shift: bool,
}

/// Common Linux evdev modifier & control keycodes (`<linux/input-event-codes.h>`).
pub mod evdev_codes {
    pub const KEY_ESC: u16 = 1;
    pub const KEY_1: u16 = 2;
    pub const KEY_2: u16 = 3;
    pub const KEY_3: u16 = 4;
    pub const KEY_4: u16 = 5;
    pub const KEY_5: u16 = 6;
    pub const KEY_6: u16 = 7;
    pub const KEY_7: u16 = 8;
    pub const KEY_8: u16 = 9;
    pub const KEY_9: u16 = 10;
    pub const KEY_0: u16 = 11;
    pub const KEY_MINUS: u16 = 12;
    pub const KEY_EQUAL: u16 = 13;
    pub const KEY_BACKSPACE: u16 = 14;
    pub const KEY_TAB: u16 = 15;
    pub const KEY_Q: u16 = 16;
    pub const KEY_W: u16 = 17;
    pub const KEY_E: u16 = 18;
    pub const KEY_R: u16 = 19;
    pub const KEY_T: u16 = 20;
    pub const KEY_Y: u16 = 21;
    pub const KEY_U: u16 = 22;
    pub const KEY_I: u16 = 23;
    pub const KEY_O: u16 = 24;
    pub const KEY_P: u16 = 25;
    pub const KEY_LEFTBRACE: u16 = 26;
    pub const KEY_RIGHTBRACE: u16 = 27;
    pub const KEY_ENTER: u16 = 28;
    pub const KEY_LEFTCTRL: u16 = 29;
    pub const KEY_A: u16 = 30;
    pub const KEY_S: u16 = 31;
    pub const KEY_D: u16 = 32;
    pub const KEY_F: u16 = 33;
    pub const KEY_G: u16 = 34;
    pub const KEY_H: u16 = 35;
    pub const KEY_J: u16 = 36;
    pub const KEY_K: u16 = 37;
    pub const KEY_L: u16 = 38;
    pub const KEY_SEMICOLON: u16 = 39;
    pub const KEY_APOSTROPHE: u16 = 40;
    pub const KEY_GRAVE: u16 = 41;
    pub const KEY_LEFTSHIFT: u16 = 42;
    pub const KEY_BACKSLASH: u16 = 43;
    pub const KEY_Z: u16 = 44;
    pub const KEY_X: u16 = 45;
    pub const KEY_C: u16 = 46;
    pub const KEY_V: u16 = 47;
    pub const KEY_B: u16 = 48;
    pub const KEY_N: u16 = 49;
    pub const KEY_M: u16 = 50;
    pub const KEY_COMMA: u16 = 51;
    pub const KEY_DOT: u16 = 52;
    pub const KEY_SLASH: u16 = 53;
    pub const KEY_RIGHTSHIFT: u16 = 54;
    pub const KEY_LEFTALT: u16 = 56;
    pub const KEY_SPACE: u16 = 57;
    pub const KEY_CAPSLOCK: u16 = 58;
    pub const KEY_F1: u16 = 59;
    pub const KEY_F2: u16 = 60;
    pub const KEY_F3: u16 = 61;
    pub const KEY_F4: u16 = 62;
    pub const KEY_F5: u16 = 63;
    pub const KEY_F6: u16 = 64;
    pub const KEY_F7: u16 = 65;
    pub const KEY_F8: u16 = 66;
    pub const KEY_F9: u16 = 67;
    pub const KEY_F10: u16 = 68;
    pub const KEY_NUMLOCK: u16 = 69;
    pub const KEY_SCROLLLOCK: u16 = 70;
    pub const KEY_F11: u16 = 87;
    pub const KEY_F12: u16 = 88;
    pub const KEY_RIGHTCTRL: u16 = 97;
    pub const KEY_SYSRQ: u16 = 99;
    pub const KEY_RIGHTALT: u16 = 100;
    pub const KEY_HOME: u16 = 102;
    pub const KEY_UP: u16 = 103;
    pub const KEY_PAGEUP: u16 = 104;
    pub const KEY_LEFT: u16 = 105;
    pub const KEY_RIGHT: u16 = 106;
    pub const KEY_END: u16 = 107;
    pub const KEY_DOWN: u16 = 108;
    pub const KEY_PAGEDOWN: u16 = 109;
    pub const KEY_INSERT: u16 = 110;
    pub const KEY_DELETE: u16 = 111;
    pub const KEY_PAUSE: u16 = 119;
    pub const KEY_LEFTMETA: u16 = 125;
    pub const KEY_RIGHTMETA: u16 = 126;
    pub const KEY_COMPOSE: u16 = 127;

    // Mouse buttons
    pub const BTN_LEFT: u16 = 0x110;
    pub const BTN_RIGHT: u16 = 0x111;
    pub const BTN_MIDDLE: u16 = 0x112;
    pub const BTN_SIDE: u16 = 0x113;
    pub const BTN_EXTRA: u16 = 0x114;

    pub const COMMON_MODIFIERS: [u16; 8] = [
        KEY_LEFTSHIFT,
        KEY_RIGHTSHIFT,
        KEY_LEFTCTRL,
        KEY_RIGHTCTRL,
        KEY_LEFTALT,
        KEY_RIGHTALT,
        KEY_LEFTMETA,
        KEY_RIGHTMETA,
    ];
}

/// Standard X11 keysym constants (`<X11/keysymdef.h>`).
pub mod x11_keysyms {
    pub const XK_BACKSPACE: u32 = 0xFF08;
    pub const XK_TAB: u32 = 0xFF09;
    pub const XK_RETURN: u32 = 0xFF0D;
    pub const XK_PAUSE: u32 = 0xFF13;
    pub const XK_SCROLL_LOCK: u32 = 0xFF14;
    pub const XK_ESCAPE: u32 = 0xFF1B;
    pub const XK_DELETE: u32 = 0xFFFF;
    pub const XK_HOME: u32 = 0xFF50;
    pub const XK_LEFT: u32 = 0xFF51;
    pub const XK_UP: u32 = 0xFF52;
    pub const XK_RIGHT: u32 = 0xFF53;
    pub const XK_DOWN: u32 = 0xFF54;
    pub const XK_PAGE_UP: u32 = 0xFF55;
    pub const XK_PAGE_DOWN: u32 = 0xFF56;
    pub const XK_END: u32 = 0xFF57;
    pub const XK_PRINT: u32 = 0xFF61;
    pub const XK_INSERT: u32 = 0xFF63;
    pub const XK_MENU: u32 = 0xFF67;
    pub const XK_NUM_LOCK: u32 = 0xFF7F;
    pub const XK_F1: u32 = 0xFFBE;
    pub const XK_F2: u32 = 0xFFBF;
    pub const XK_F3: u32 = 0xFFC0;
    pub const XK_F4: u32 = 0xFFC1;
    pub const XK_F5: u32 = 0xFFC2;
    pub const XK_F6: u32 = 0xFFC3;
    pub const XK_F7: u32 = 0xFFC4;
    pub const XK_F8: u32 = 0xFFC5;
    pub const XK_F9: u32 = 0xFFC6;
    pub const XK_F10: u32 = 0xFFC7;
    pub const XK_F11: u32 = 0xFFC8;
    pub const XK_F12: u32 = 0xFFC9;
    pub const XK_SHIFT_L: u32 = 0xFFE1;
    pub const XK_SHIFT_R: u32 = 0xFFE2;
    pub const XK_CONTROL_L: u32 = 0xFFE3;
    pub const XK_CONTROL_R: u32 = 0xFFE4;
    pub const XK_CAPS_LOCK: u32 = 0xFFE5;
    pub const XK_ALT_L: u32 = 0xFFE9;
    pub const XK_ALT_R: u32 = 0xFFEA;
    pub const XK_SUPER_L: u32 = 0xFFEB;
    pub const XK_SUPER_R: u32 = 0xFFEC;
}

/// Maps a logical mouse button number (1=left, 2=middle, 3=right, 4=side, 5=extra)
/// to its Linux evdev button code.
pub fn mouse_button_to_evdev(button: u16) -> u16 {
    match button {
        1 => evdev_codes::BTN_LEFT,
        2 => evdev_codes::BTN_MIDDLE,
        3 => evdev_codes::BTN_RIGHT,
        4 => evdev_codes::BTN_SIDE,
        5 => evdev_codes::BTN_EXTRA,
        _ => evdev_codes::BTN_LEFT,
    }
}

/// Maps a named key (case-insensitive, e.g. `"enter"`, `"ctrl"`, `"arrowup"`, `"f1"`, `"a"`, `"/"`)
/// to its `(evdev_code, x11_keysym)` pair.
pub fn lookup_key_name(name: &str) -> Option<Keystroke> {
    let normalized = name.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return None;
    }

    // Single-character names (letters, digits, punctuation)
    if normalized.chars().count() == 1 {
        let ch = normalized.chars().next().unwrap();
        if let Some(ks) = char_to_keystroke(ch) {
            return Some(ks);
        }
    }

    use evdev_codes::*;
    use x11_keysyms::*;

    let (evdev_code, x11_keysym) = match normalized.as_str() {
        "enter" | "return" | "ret" | "cr" => (KEY_ENTER, XK_RETURN),
        "esc" | "escape" => (KEY_ESC, XK_ESCAPE),
        "tab" => (KEY_TAB, XK_TAB),
        "backspace" | "bs" | "bksp" => (KEY_BACKSPACE, XK_BACKSPACE),
        "space" | "spacebar" => (KEY_SPACE, 0x0020),
        "delete" | "del" => (KEY_DELETE, XK_DELETE),
        "insert" | "ins" => (KEY_INSERT, XK_INSERT),
        "home" => (KEY_HOME, XK_HOME),
        "end" => (KEY_END, XK_END),
        "pageup" | "pgup" | "page_up" => (KEY_PAGEUP, XK_PAGE_UP),
        "pagedown" | "pgdn" | "page_down" => (KEY_PAGEDOWN, XK_PAGE_DOWN),
        "arrowup" | "up" | "arrow_up" => (KEY_UP, XK_UP),
        "arrowdown" | "down" | "arrow_down" => (KEY_DOWN, XK_DOWN),
        "arrowleft" | "left" | "arrow_left" => (KEY_LEFT, XK_LEFT),
        "arrowright" | "right" | "arrow_right" => (KEY_RIGHT, XK_RIGHT),
        "ctrl" | "control" | "lctrl" | "leftctrl" | "controlleft" | "control_l" => {
            (KEY_LEFTCTRL, XK_CONTROL_L)
        }
        "rctrl" | "rightctrl" | "controlright" | "control_r" => (KEY_RIGHTCTRL, XK_CONTROL_R),
        "alt" | "lalt" | "leftalt" | "altleft" | "alt_l" => (KEY_LEFTALT, XK_ALT_L),
        "ralt" | "rightalt" | "altright" | "altgr" | "alt_r" => (KEY_RIGHTALT, XK_ALT_R),
        "shift" | "lshift" | "leftshift" | "shiftleft" | "shift_l" => {
            (KEY_LEFTSHIFT, XK_SHIFT_L)
        }
        "rshift" | "rightshift" | "shiftright" | "shift_r" => (KEY_RIGHTSHIFT, XK_SHIFT_R),
        "super" | "meta" | "win" | "cmd" | "command" | "lsuper" | "leftmeta" | "metaleft"
        | "super_l" => (KEY_LEFTMETA, XK_SUPER_L),
        "rsuper" | "rightmeta" | "metaright" | "super_r" => (KEY_RIGHTMETA, XK_SUPER_R),
        "capslock" | "caps_lock" | "caps" => (KEY_CAPSLOCK, XK_CAPS_LOCK),
        "numlock" | "num_lock" => (KEY_NUMLOCK, XK_NUM_LOCK),
        "scrolllock" | "scroll_lock" => (KEY_SCROLLLOCK, XK_SCROLL_LOCK),
        "printscreen" | "print" | "prtsc" | "sysrq" => (KEY_SYSRQ, XK_PRINT),
        "pause" | "break" => (KEY_PAUSE, XK_PAUSE),
        "menu" | "contextmenu" | "compose" => (KEY_COMPOSE, XK_MENU),
        "f1" => (KEY_F1, XK_F1),
        "f2" => (KEY_F2, XK_F2),
        "f3" => (KEY_F3, XK_F3),
        "f4" => (KEY_F4, XK_F4),
        "f5" => (KEY_F5, XK_F5),
        "f6" => (KEY_F6, XK_F6),
        "f7" => (KEY_F7, XK_F7),
        "f8" => (KEY_F8, XK_F8),
        "f9" => (KEY_F9, XK_F9),
        "f10" => (KEY_F10, XK_F10),
        "f11" => (KEY_F11, XK_F11),
        "f12" => (KEY_F12, XK_F12),
        "minus" | "hyphen" => (KEY_MINUS, b'-' as u32),
        "equal" | "equals" => (KEY_EQUAL, b'=' as u32),
        "bracketleft" | "lbracket" | "leftbracket" => (KEY_LEFTBRACE, b'[' as u32),
        "bracketright" | "rbracket" | "rightbracket" => (KEY_RIGHTBRACE, b']' as u32),
        "backslash" => (KEY_BACKSLASH, b'\\' as u32),
        "semicolon" => (KEY_SEMICOLON, b';' as u32),
        "apostrophe" | "quote" => (KEY_APOSTROPHE, b'\'' as u32),
        "grave" | "backquote" | "backtick" => (KEY_GRAVE, b'`' as u32),
        "comma" => (KEY_COMMA, b',' as u32),
        "period" | "dot" => (KEY_DOT, b'.' as u32),
        "slash" => (KEY_SLASH, b'/' as u32),
        _ => return None,
    };

    Some(Keystroke {
        evdev_code,
        x11_keysym,
        shift: false,
    })
}

/// Convenience helper returning just the Linux evdev keycode for a key name.
pub fn key_name_to_evdev(name: &str) -> Option<u16> {
    lookup_key_name(name).map(|k| k.evdev_code)
}

/// Convenience helper returning just the X11 keysym for a key name.
pub fn key_name_to_x11_keysym(name: &str) -> Option<u32> {
    lookup_key_name(name).map(|k| k.x11_keysym)
}

/// Maps an ASCII character (US QWERTY layout) to its `Keystroke` (evdev code, X11 keysym, shift flag).
pub fn char_to_keystroke(ch: char) -> Option<Keystroke> {
    use evdev_codes::*;
    use x11_keysyms::*;

    let (evdev_code, shift) = match ch {
        'a' => (KEY_A, false),
        'b' => (KEY_B, false),
        'c' => (KEY_C, false),
        'd' => (KEY_D, false),
        'e' => (KEY_E, false),
        'f' => (KEY_F, false),
        'g' => (KEY_G, false),
        'h' => (KEY_H, false),
        'i' => (KEY_I, false),
        'j' => (KEY_J, false),
        'k' => (KEY_K, false),
        'l' => (KEY_L, false),
        'm' => (KEY_M, false),
        'n' => (KEY_N, false),
        'o' => (KEY_O, false),
        'p' => (KEY_P, false),
        'q' => (KEY_Q, false),
        'r' => (KEY_R, false),
        's' => (KEY_S, false),
        't' => (KEY_T, false),
        'u' => (KEY_U, false),
        'v' => (KEY_V, false),
        'w' => (KEY_W, false),
        'x' => (KEY_X, false),
        'y' => (KEY_Y, false),
        'z' => (KEY_Z, false),
        'A' => (KEY_A, true),
        'B' => (KEY_B, true),
        'C' => (KEY_C, true),
        'D' => (KEY_D, true),
        'E' => (KEY_E, true),
        'F' => (KEY_F, true),
        'G' => (KEY_G, true),
        'H' => (KEY_H, true),
        'I' => (KEY_I, true),
        'J' => (KEY_J, true),
        'K' => (KEY_K, true),
        'L' => (KEY_L, true),
        'M' => (KEY_M, true),
        'N' => (KEY_N, true),
        'O' => (KEY_O, true),
        'P' => (KEY_P, true),
        'Q' => (KEY_Q, true),
        'R' => (KEY_R, true),
        'S' => (KEY_S, true),
        'T' => (KEY_T, true),
        'U' => (KEY_U, true),
        'V' => (KEY_V, true),
        'W' => (KEY_W, true),
        'X' => (KEY_X, true),
        'Y' => (KEY_Y, true),
        'Z' => (KEY_Z, true),
        '1' => (KEY_1, false),
        '2' => (KEY_2, false),
        '3' => (KEY_3, false),
        '4' => (KEY_4, false),
        '5' => (KEY_5, false),
        '6' => (KEY_6, false),
        '7' => (KEY_7, false),
        '8' => (KEY_8, false),
        '9' => (KEY_9, false),
        '0' => (KEY_0, false),
        '!' => (KEY_1, true),
        '@' => (KEY_2, true),
        '#' => (KEY_3, true),
        '$' => (KEY_4, true),
        '%' => (KEY_5, true),
        '^' => (KEY_6, true),
        '&' => (KEY_7, true),
        '*' => (KEY_8, true),
        '(' => (KEY_9, true),
        ')' => (KEY_0, true),
        '-' => (KEY_MINUS, false),
        '_' => (KEY_MINUS, true),
        '=' => (KEY_EQUAL, false),
        '+' => (KEY_EQUAL, true),
        '[' => (KEY_LEFTBRACE, false),
        '{' => (KEY_LEFTBRACE, true),
        ']' => (KEY_RIGHTBRACE, false),
        '}' => (KEY_RIGHTBRACE, true),
        '\\' => (KEY_BACKSLASH, false),
        '|' => (KEY_BACKSLASH, true),
        ';' => (KEY_SEMICOLON, false),
        ':' => (KEY_SEMICOLON, true),
        '\'' => (KEY_APOSTROPHE, false),
        '"' => (KEY_APOSTROPHE, true),
        '`' => (KEY_GRAVE, false),
        '~' => (KEY_GRAVE, true),
        ',' => (KEY_COMMA, false),
        '<' => (KEY_COMMA, true),
        '.' => (KEY_DOT, false),
        '>' => (KEY_DOT, true),
        '/' => (KEY_SLASH, false),
        '?' => (KEY_SLASH, true),
        ' ' => (KEY_SPACE, false),
        '\n' | '\r' => {
            return Some(Keystroke {
                evdev_code: KEY_ENTER,
                x11_keysym: XK_RETURN,
                shift: false,
            });
        }
        '\t' => {
            return Some(Keystroke {
                evdev_code: KEY_TAB,
                x11_keysym: XK_TAB,
                shift: false,
            });
        }
        _ => return None,
    };

    Some(Keystroke {
        evdev_code,
        x11_keysym: ch as u32,
        shift,
    })
}

/// Converts a UTF-8 string into a sequence of ASCII `Keystroke`s, skipping unmappable chars.
pub fn text_to_keystrokes(text: &str) -> Vec<Keystroke> {
    text.chars().filter_map(char_to_keystroke).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_keys_resolve_to_evdev_and_x11() {
        assert_eq!(key_name_to_evdev("enter"), Some(evdev_codes::KEY_ENTER));
        assert_eq!(key_name_to_x11_keysym("Return"), Some(x11_keysyms::XK_RETURN));
        assert_eq!(key_name_to_evdev("ctrl"), Some(evdev_codes::KEY_LEFTCTRL));
        assert_eq!(key_name_to_x11_keysym("CTRL"), Some(x11_keysyms::XK_CONTROL_L));
        assert_eq!(key_name_to_evdev("alt"), Some(evdev_codes::KEY_LEFTALT));
        assert_eq!(key_name_to_evdev("shift"), Some(evdev_codes::KEY_LEFTSHIFT));
        assert_eq!(key_name_to_evdev("super"), Some(evdev_codes::KEY_LEFTMETA));
        assert_eq!(key_name_to_evdev("tab"), Some(evdev_codes::KEY_TAB));
        assert_eq!(key_name_to_evdev("esc"), Some(evdev_codes::KEY_ESC));
        assert_eq!(key_name_to_evdev("backspace"), Some(evdev_codes::KEY_BACKSPACE));
        assert_eq!(key_name_to_evdev("space"), Some(evdev_codes::KEY_SPACE));
        assert_eq!(key_name_to_evdev("arrowup"), Some(evdev_codes::KEY_UP));
        assert_eq!(key_name_to_x11_keysym("arrowup"), Some(x11_keysyms::XK_UP));
        assert_eq!(key_name_to_evdev("f1"), Some(evdev_codes::KEY_F1));
        assert_eq!(key_name_to_evdev("f12"), Some(evdev_codes::KEY_F12));
        assert_eq!(key_name_to_x11_keysym("F12"), Some(x11_keysyms::XK_F12));
        assert_eq!(key_name_to_evdev("a"), Some(evdev_codes::KEY_A));
        assert_eq!(key_name_to_evdev("0"), Some(evdev_codes::KEY_0));
        assert_eq!(key_name_to_evdev("slash"), Some(evdev_codes::KEY_SLASH));
        assert_eq!(key_name_to_evdev("nonexistent_key"), None);
    }

    #[test]
    fn ascii_text_typing_sequence_handles_shift_and_punctuation() {
        let strokes = text_to_keystrokes("Hi, 42!\n");
        assert_eq!(strokes.len(), 8);

        assert_eq!(strokes[0].evdev_code, evdev_codes::KEY_H);
        assert!(strokes[0].shift);
        assert_eq!(strokes[0].x11_keysym, b'H' as u32);

        assert_eq!(strokes[1].evdev_code, evdev_codes::KEY_I);
        assert!(!strokes[1].shift);

        assert_eq!(strokes[2].evdev_code, evdev_codes::KEY_COMMA);
        assert!(!strokes[2].shift);

        assert_eq!(strokes[3].evdev_code, evdev_codes::KEY_SPACE);
        assert!(!strokes[3].shift);

        assert_eq!(strokes[4].evdev_code, evdev_codes::KEY_4);
        assert!(!strokes[4].shift);

        assert_eq!(strokes[5].evdev_code, evdev_codes::KEY_2);
        assert!(!strokes[5].shift);

        assert_eq!(strokes[6].evdev_code, evdev_codes::KEY_1);
        assert!(strokes[6].shift);
        assert_eq!(strokes[6].x11_keysym, b'!' as u32);

        assert_eq!(strokes[7].evdev_code, evdev_codes::KEY_ENTER);
        assert!(!strokes[7].shift);
        assert_eq!(strokes[7].x11_keysym, x11_keysyms::XK_RETURN);
    }

    #[test]
    fn all_lowercase_letters_and_digits_are_mapped() {
        for ch in 'a'..='z' {
            let ks = char_to_keystroke(ch).expect("lowercase letter mapped");
            assert!(!ks.shift);
            assert_eq!(ks.x11_keysym, ch as u32);
        }
        for ch in 'A'..='Z' {
            let ks = char_to_keystroke(ch).expect("uppercase letter mapped");
            assert!(ks.shift);
            assert_eq!(ks.x11_keysym, ch as u32);
        }
        for ch in '0'..='9' {
            let ks = char_to_keystroke(ch).expect("digit mapped");
            assert!(!ks.shift);
            assert_eq!(ks.x11_keysym, ch as u32);
        }
    }
}
