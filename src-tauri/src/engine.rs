//! The Python engine as a sidecar: adopt one that already answers, else spawn it, watch it, stop it.
//!
//! The engine is `python -m afterhear serve` from the engine dir's venv. Everything talks to it over
//! its HTTP API, so the same code manages a child we spawned and an engine someone else started.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

pub const ENGINE_URL: &str = "http://127.0.0.1:8765";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const GUARD_HEADER: (&str, &str) = ("X-Afterhear", "1");
const STOP_RECORDING_TIMEOUT: Duration = Duration::from_secs(60);
const EXIT_TIMEOUT: Duration = Duration::from_secs(10);
const LOG_TAIL_LINES: usize = 40;
/// A running engine that misses this many polls in a row, with no child of ours to say it died, is gone.
const MISSES_UNTIL_STOPPED: u32 = 3;

#[derive(Clone, Copy, PartialEq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Starting,
    Running,
    Adopted,
    Failed,
    Stopped,
}

/// One poll of /api/state, reduced to what the shell shows.
#[derive(Clone, Copy, Debug, Default)]
pub struct Snapshot {
    pub answering: bool,
    pub recording: bool,
    pub elapsed_ms: u64,
}

/// The state machine of one poll tick. `child_died` is set when a child of ours has just been found dead.
pub fn next_state(state: State, owns_child: bool, child_died: bool, answering: bool, misses: u32) -> State {
    if answering {
        return if owns_child { State::Running } else { State::Adopted };
    }
    if child_died {
        return State::Failed;
    }
    match state {
        State::Running | State::Adopted if !owns_child && misses >= MISSES_UNTIL_STOPPED => State::Stopped,
        other => other,
    }
}

#[derive(Serialize)]
pub struct Status {
    pub state: State,
    pub pid: Option<u32>,
    pub error: Option<String>,
    pub log_tail: Vec<String>,
}

struct Inner {
    state: State,
    child: Option<Child>,
    error: Option<String>,
    misses: u32,
    snapshot: Snapshot,
    /// Set while stop() runs, so the poller does not report the exit we caused as a failure.
    stopping: bool,
}

pub struct Engine {
    dir: PathBuf,
    log_path: PathBuf,
    agent: ureq::Agent,
    inner: Mutex<Inner>,
}

impl Engine {
    pub fn new() -> Arc<Engine> {
        let dir = engine_dir();
        let log_path = data_dir().join("logs").join("engine.log");
        Arc::new(Engine {
            dir,
            log_path,
            agent: ureq::AgentBuilder::new().build(),
            inner: Mutex::new(Inner {
                state: State::Starting,
                child: None,
                error: None,
                misses: 0,
                snapshot: Snapshot::default(),
                stopping: false,
            }),
        })
    }

    pub fn status(&self) -> Status {
        let inner = self.inner.lock().unwrap();
        Status {
            state: inner.state,
            pid: inner.child.as_ref().map(Child::id),
            error: inner.error.clone(),
            log_tail: read_log_tail(&self.log_path, LOG_TAIL_LINES),
        }
    }

    /// Adopt an engine that already answers, else spawn one.
    pub fn start(&self) {
        if self.poll().answering {
            let mut inner = self.inner.lock().unwrap();
            inner.state = State::Adopted;
            inner.error = None;
        } else {
            self.spawn();
        }
    }

    fn spawn(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.misses = 0;
        match self.spawn_child() {
            Ok(child) => {
                inner.child = Some(child);
                inner.state = State::Starting;
                inner.error = None;
            }
            Err(e) => {
                inner.state = State::Failed;
                inner.error = Some(e);
            }
        }
    }

    fn spawn_child(&self) -> Result<Child, String> {
        let python = python_path(&self.dir);
        if !python.is_file() {
            return Err(format!("python not found at {}", python.display()));
        }
        let log = self.open_log().map_err(|e| format!("cannot open {}: {e}", self.log_path.display()))?;
        let log_err = log.try_clone().map_err(|e| e.to_string())?;
        let mut cmd = Command::new(&python);
        cmd.args(["-m", "afterhear", "serve"])
            .current_dir(&self.dir)
            .env("PYTHONUNBUFFERED", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .stdin(Stdio::null())
            .stdout(log)
            .stderr(log_err);
        // Windows: no console window beside the app. Unix: its own process group, so kill_tree can
        // take the whole tree (the venv python may be a launcher with the interpreter under it).
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);
        #[cfg(unix)]
        cmd.process_group(0);
        cmd.spawn()
            .map_err(|e| format!("cannot start {}: {e}", python.display()))
    }

    fn open_log(&self) -> std::io::Result<File> {
        fs::create_dir_all(self.log_path.parent().unwrap())?;
        let mut log = OpenOptions::new().create(true).append(true).open(&self.log_path)?;
        writeln!(log, "--- shell starts the engine ---")?;
        Ok(log)
    }

    /// GET /api/state. Not answering is a normal result, not an error.
    fn poll(&self) -> Snapshot {
        let resp = self
            .agent
            .get(&format!("{ENGINE_URL}/api/state"))
            .timeout(Duration::from_secs(2))
            .call();
        let Ok(resp) = resp else { return Snapshot::default() };
        let Ok(body) = resp.into_json::<serde_json::Value>() else { return Snapshot::default() };
        let rec = &body["recording"];
        Snapshot {
            answering: true,
            recording: rec["recording"].as_bool().unwrap_or(false),
            elapsed_ms: rec["elapsed_ms"].as_u64().unwrap_or(0),
        }
    }

    /// One tick of the watcher: poll, notice a dead child, move the state.
    fn tick(&self) -> (State, Snapshot) {
        let snap = self.poll();
        let mut inner = self.inner.lock().unwrap();
        if inner.stopping {
            return (inner.state, inner.snapshot);
        }
        let mut child_died = false;
        if let Some(child) = inner.child.as_mut() {
            if let Ok(Some(status)) = child.try_wait() {
                child_died = true;
                inner.error = Some(format!("engine exited with {status}"));
            }
        }
        if child_died {
            inner.child = None;
        }
        inner.misses = if snap.answering { 0 } else { inner.misses + 1 };
        let next = next_state(inner.state, inner.child.is_some(), child_died, snap.answering, inner.misses);
        if snap.answering {
            inner.error = None;
        }
        inner.state = next;
        inner.snapshot = snap;
        (next, snap)
    }

    /// Polls once a second on a background thread and hands every result to `on_tick`.
    pub fn watch(self: &Arc<Self>, mut on_tick: impl FnMut(State, Snapshot) + Send + 'static) {
        let engine = Arc::clone(self);
        thread::spawn(move || loop {
            let (state, snap) = engine.tick();
            on_tick(state, snap);
            thread::sleep(Duration::from_secs(1));
        });
    }

    pub fn post(&self, path: &str, timeout: Duration) -> Result<(), String> {
        self.agent
            .post(&format!("{ENGINE_URL}{path}"))
            .set(GUARD_HEADER.0, GUARD_HEADER.1)
            .timeout(timeout)
            .send_string("")
            .map(|_| ())
            .map_err(|e| format!("POST {path}: {e}"))
    }

    pub fn start_recording(&self) -> Result<(), String> {
        self.post("/api/record/start", Duration::from_secs(10))
    }

    pub fn stop_recording(&self) -> Result<(), String> {
        self.post("/api/record/stop", STOP_RECORDING_TIMEOUT)
    }

    pub fn toggle_recording(&self) -> Result<(), String> {
        if self.poll().recording {
            self.stop_recording()
        } else {
            self.start_recording()
        }
    }

    /// Stops the engine without losing a recording: stop the recording first, then shut down, then
    /// wait for the process to go and kill what is left of it.
    pub fn stop(&self) {
        self.inner.lock().unwrap().stopping = true;
        if self.poll().recording {
            if let Err(e) = self.stop_recording() {
                eprintln!("{e}");
            }
        }
        let _ = self.post("/api/shutdown", EXIT_TIMEOUT);
        self.wait_until_gone(EXIT_TIMEOUT);
        let mut inner = self.inner.lock().unwrap();
        if let Some(child) = inner.child.take() {
            kill_tree(child.id());
        }
        inner.state = State::Stopped;
        inner.snapshot = Snapshot::default();
        inner.stopping = false;
    }

    fn wait_until_gone(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if self.is_gone() {
                return;
            }
            thread::sleep(Duration::from_millis(200));
        }
    }

    /// A child of ours is gone when it exits; an adopted engine is gone when it stops answering.
    fn is_gone(&self) -> bool {
        let mut inner = self.inner.lock().unwrap();
        match inner.child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(Some(_))),
            None => {
                drop(inner);
                !self.poll().answering
            }
        }
    }

    pub fn restart(&self) {
        self.stop();
        self.spawn();
    }
}

/// The venv's python can be a launcher that starts the real interpreter as a child, so killing the
/// launcher alone would leave the engine running.
#[cfg(windows)]
fn kill_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(unix)]
fn kill_tree(pid: u32) {
    // The child leads its own process group (process_group(0) at spawn), so -pid is the whole tree.
    // Straight to the syscall: procps 4.0.4 `kill -KILL -<pgid>` reads only the group's first digit,
    // so a pid starting with 1 became kill(-1), every process the user owns.
    match i32::try_from(pid) {
        Ok(pgid) if pgid > 1 => unsafe {
            libc::kill(-pgid, libc::SIGKILL);
        },
        _ => {}
    }
}

/// The engine venv's interpreter: .venv/Scripts/python.exe on Windows, .venv/bin/python elsewhere.
fn python_path(dir: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        dir.join(".venv").join("Scripts").join("python.exe")
    }
    #[cfg(not(windows))]
    {
        dir.join(".venv").join("bin").join("python")
    }
}

fn engine_dir() -> PathBuf {
    match std::env::var_os("AFTERHEAR_ENGINE_DIR") {
        Some(dir) => PathBuf::from(dir),
        None => Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf(),
    }
}

/// Where the engine keeps its data: AFTERHEAR_HOME, else %APPDATA%\Afterhear on Windows and
/// $XDG_DATA_HOME/Afterhear (default ~/.local/share/Afterhear) elsewhere. A data folder from before the rename keeps
/// being used: when <base>/Afterhear does not exist yet and <base>/Pensadero does, the engine uses <base>/Pensadero.
/// Matches afterhear.config.home() rule for rule.
fn data_dir() -> PathBuf {
    if let Some(home) = std::env::var_os("AFTERHEAR_HOME") {
        return PathBuf::from(home);
    }
    pick_dir(&data_base())
}

const APP_DIR: &str = "Afterhear";
const LEGACY_DIR: &str = "Pensadero"; // the data folder name from before the rename

/// base/Afterhear, unless it is absent and base/Pensadero exists: then the pre-rename folder.
fn pick_dir(base: &Path) -> PathBuf {
    let app = base.join(APP_DIR);
    let legacy = base.join(LEGACY_DIR);
    if !app.exists() && legacy.exists() {
        legacy
    } else {
        app
    }
}

/// The platform's data directory: %APPDATA%, else $XDG_DATA_HOME, else ~/.local/share.
fn data_base() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default())
    }
    #[cfg(not(windows))]
    {
        match std::env::var_os("XDG_DATA_HOME") {
            Some(xdg) if !xdg.is_empty() => PathBuf::from(xdg),
            _ => PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join(".local")
                .join("share"),
        }
    }
}

/// The last `n` lines of a log, reading only its final 64 KiB.
pub fn read_log_tail(path: &Path, n: usize) -> Vec<String> {
    let Ok(mut file) = File::open(path) else { return Vec::new() };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(64 * 1024);
    let mut bytes = Vec::new();
    if file.seek(SeekFrom::Start(start)).is_err() || file.read_to_end(&mut bytes).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut lines: Vec<&str> = text.lines().collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0); // the first line is cut in the middle
    }
    let from = lines.len().saturating_sub(n);
    lines[from..].iter().map(|l| l.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn kill_tree_kills_the_childs_process_group() {
        use std::os::unix::process::ExitStatusExt;
        let mut child = Command::new("sleep").arg("30").process_group(0).spawn().unwrap();
        kill_tree(child.id());
        assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
    }

    #[test]
    fn answering_engine_is_running_or_adopted() {
        assert_eq!(next_state(State::Starting, true, false, true, 0), State::Running);
        assert_eq!(next_state(State::Starting, false, false, true, 0), State::Adopted);
        assert_eq!(next_state(State::Failed, false, false, true, 0), State::Adopted);
    }

    #[test]
    fn dead_child_fails_unless_another_engine_answers() {
        assert_eq!(next_state(State::Starting, false, true, false, 1), State::Failed);
        assert_eq!(next_state(State::Running, false, true, false, 1), State::Failed);
        assert_eq!(next_state(State::Starting, false, true, true, 0), State::Adopted);
    }

    #[test]
    fn busy_engine_with_a_live_child_stays_running() {
        assert_eq!(next_state(State::Starting, true, false, false, 50), State::Starting);
        assert_eq!(next_state(State::Running, true, false, false, 50), State::Running);
    }

    #[test]
    fn adopted_engine_that_vanishes_is_stopped_after_three_misses() {
        assert_eq!(next_state(State::Adopted, false, false, false, 2), State::Adopted);
        assert_eq!(next_state(State::Adopted, false, false, false, 3), State::Stopped);
    }

    fn temp_log(name: &str, content: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!("afterhear-test-{}-{name}", std::process::id()));
        fs::write(&path, content).unwrap();
        path
    }

    #[test]
    fn log_tail_returns_the_last_lines() {
        let path = temp_log("tail", "a\nb\nc\nd\n");
        assert_eq!(read_log_tail(&path, 2), vec!["c", "d"]);
        assert_eq!(read_log_tail(&path, 10), vec!["a", "b", "c", "d"]);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn log_tail_of_a_missing_file_is_empty() {
        assert!(read_log_tail(Path::new("no-such-dir/engine.log"), 5).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn python_path_is_the_venv_bin_python() {
        assert_eq!(python_path(Path::new("/repo")), PathBuf::from("/repo/.venv/bin/python"));
    }

    /// A fresh empty directory under the system temp dir, removed by the caller.
    fn temp_base(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("afterhear-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&base).unwrap();
        base
    }

    /// Cargo runs tests in parallel threads and these tests set process-wide variables, so the ones that read the
    /// environment through data_dir() take this lock; the pick_dir test works on its own paths and does not.
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[cfg(not(windows))]
    #[test]
    fn data_dir_uses_afterhear_once_no_old_folder_exists() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base = temp_base("dir-neither");
        std::env::remove_var("AFTERHEAR_HOME");
        std::env::set_var("XDG_DATA_HOME", &base);
        assert_eq!(data_dir(), base.join("Afterhear"), "neither folder exists: the new name");
        fs::remove_dir_all(&base).unwrap();
        std::env::remove_var("XDG_DATA_HOME");
    }

    #[cfg(not(windows))]
    #[test]
    fn data_dir_keeps_a_pre_rename_pensadero_folder() {
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let base = temp_base("dir-legacy");
        fs::create_dir_all(base.join("Pensadero")).unwrap();
        std::env::remove_var("AFTERHEAR_HOME");
        std::env::set_var("XDG_DATA_HOME", &base);
        assert_eq!(data_dir(), base.join("Pensadero"), "only the old folder: keep using it");
        fs::create_dir_all(base.join("Afterhear")).unwrap();
        assert_eq!(data_dir(), base.join("Afterhear"), "both folders: the new one wins");
        let env_home = base.join("own-home");
        std::env::set_var("AFTERHEAR_HOME", &env_home);
        assert_eq!(data_dir(), env_home, "AFTERHEAR_HOME wins over everything");
        std::env::remove_var("AFTERHEAR_HOME");
        std::env::remove_var("XDG_DATA_HOME");
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn pick_dir_covers_the_three_cases() {
        let base = temp_base("pick");
        assert_eq!(pick_dir(&base), base.join("Afterhear"));
        fs::create_dir_all(base.join("Pensadero")).unwrap();
        assert_eq!(pick_dir(&base), base.join("Pensadero"));
        fs::create_dir_all(base.join("Afterhear")).unwrap();
        assert_eq!(pick_dir(&base), base.join("Afterhear"));
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn guard_header_is_the_new_name() {
        assert_eq!(GUARD_HEADER, ("X-Afterhear", "1"));
    }

    #[test]
    fn log_tail_of_a_big_file_drops_the_cut_first_line() {
        let body: String = (0..20_000).map(|i| format!("line {i}\n")).collect();
        let path = temp_log("big", &body);
        let tail = read_log_tail(&path, 3);
        assert_eq!(tail, vec!["line 19997", "line 19998", "line 19999"]);
        let all = read_log_tail(&path, 100_000);
        assert!(all.first().unwrap().starts_with("line "));
        assert!(all.len() < 20_000);
        fs::remove_file(path).unwrap();
    }
}
