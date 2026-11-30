//! Pure text logic of the shell: what a second launch asks for, and what the tray says.

use crate::engine::State;

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum Command {
    Show,
    StartRecording,
    StopRecording,
    ToggleRecording,
    Quit,
    /// A launch that asks for nothing, such as the autostart one (`--minimized`).
    Nothing,
}

/// Reads the argv of a launch (program name first). The first recognised flag wins; no flag means
/// "show the window", except `--minimized` alone, which must leave a hidden window hidden.
pub fn parse_args(argv: &[String]) -> Command {
    for arg in argv.iter().skip(1) {
        match arg.as_str() {
            "--show" => return Command::Show,
            "--start-recording" => return Command::StartRecording,
            "--stop-recording" => return Command::StopRecording,
            "--toggle-recording" => return Command::ToggleRecording,
            "--quit" => return Command::Quit,
            _ => {}
        }
    }
    if argv.iter().skip(1).any(|a| a == "--minimized") {
        Command::Nothing
    } else {
        Command::Show
    }
}

pub fn started_minimized(argv: &[String]) -> bool {
    argv.iter().skip(1).any(|a| a == "--minimized")
}

/// 754_000 ms -> "12:34"; an hour or more -> "1:02:03".
pub fn format_elapsed(ms: u64) -> String {
    let total = ms / 1000;
    let (h, m, s) = (total / 3600, total % 3600 / 60, total % 60);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m:02}:{s:02}")
    }
}

pub fn tooltip(state: State, recording: bool, elapsed_ms: u64) -> String {
    match state {
        _ if recording => format!("Afterhear: recording {}", format_elapsed(elapsed_ms)),
        State::Starting => "Afterhear: engine starting\u{2026}".to_string(),
        State::Failed => "Afterhear: engine failed".to_string(),
        State::Stopped => "Afterhear: engine stopped".to_string(),
        State::Running | State::Adopted => "Afterhear: idle".to_string(),
    }
}

pub fn toggle_label(recording: bool) -> &'static str {
    if recording {
        "Stop recording"
    } else {
        "Start recording"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(parts: &[&str]) -> Vec<String> {
        std::iter::once("afterhear.exe")
            .chain(parts.iter().copied())
            .map(String::from)
            .collect()
    }

    #[test]
    fn parses_each_command() {
        assert_eq!(parse_args(&argv(&[])), Command::Show);
        assert_eq!(parse_args(&argv(&["--show"])), Command::Show);
        assert_eq!(parse_args(&argv(&["--start-recording"])), Command::StartRecording);
        assert_eq!(parse_args(&argv(&["--stop-recording"])), Command::StopRecording);
        assert_eq!(parse_args(&argv(&["--toggle-recording"])), Command::ToggleRecording);
        assert_eq!(parse_args(&argv(&["--quit"])), Command::Quit);
    }

    #[test]
    fn minimized_alone_asks_for_nothing() {
        assert_eq!(parse_args(&argv(&["--minimized"])), Command::Nothing);
        assert_eq!(parse_args(&argv(&["--minimized", "--quit"])), Command::Quit);
        assert!(started_minimized(&argv(&["--minimized"])));
        assert!(!started_minimized(&argv(&["--show"])));
    }

    #[test]
    fn program_name_is_not_a_flag_and_unknown_flags_show() {
        assert_eq!(parse_args(&["--quit".to_string()]), Command::Show);
        assert_eq!(parse_args(&argv(&["--bogus"])), Command::Show);
        assert_eq!(parse_args(&argv(&["--bogus", "--toggle-recording"])), Command::ToggleRecording);
    }

    #[test]
    fn elapsed_formats_minutes_and_hours() {
        assert_eq!(format_elapsed(0), "00:00");
        assert_eq!(format_elapsed(754_000), "12:34");
        assert_eq!(format_elapsed(3_723_000), "1:02:03");
    }

    #[test]
    fn tooltip_follows_state_and_recording() {
        assert_eq!(tooltip(State::Running, true, 754_000), "Afterhear: recording 12:34");
        assert_eq!(tooltip(State::Adopted, false, 0), "Afterhear: idle");
        assert_eq!(tooltip(State::Running, false, 0), "Afterhear: idle");
        assert_eq!(tooltip(State::Starting, false, 0), "Afterhear: engine starting\u{2026}");
        assert_eq!(tooltip(State::Failed, false, 0), "Afterhear: engine failed");
    }

    #[test]
    fn toggle_label_follows_recording() {
        assert_eq!(toggle_label(false), "Start recording");
        assert_eq!(toggle_label(true), "Stop recording");
    }
}
