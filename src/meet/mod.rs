//! Live speaker names for the Notetaker, from Google Meet in a Chromium browser.
//!
//! On Windows and Mac, Wispr Flow's native helper reads the meeting app's
//! accessibility tree and sends `MeetingSpeakerChange` events. Chrome on Linux
//! doesn't put web page content on AT-SPI, so this helper gets the same facts
//! from a small browser extension instead:
//!
//! ```text
//! Meet tab ──content.js──▶ service worker ──native messaging──▶
//!   wispr-flow-linux-helper chrome-extension://…/   (native host mode)
//!     ──unix socket──▶ running helper ──fd 3──▶ MeetingSpeakerChange
//! ```
//!
//! * [`install_browser_files`] writes the extension to
//!   `$XDG_DATA_HOME/wispr-flow-linux/meet-extension/` and a native messaging
//!   host manifest into every Chromium-family browser profile root that exists.
//!   The user loads the extension once ("Load unpacked").
//! * [`run_native_host`] is the mode Chrome starts the binary in: it forwards
//!   each message from the extension to the running helper's socket.
//! * [`spawn_listener`] runs in the normal helper and turns each snapshot into
//!   a `MeetingSpeakerChange` event (see [`to_payload`]).
//!
//! Wispr's main process records these events on every platform; only its own
//! poller start-up is limited to darwin/win32. A remote transcript line gets a
//! name only if a `matched` event is under 1.5s old, which is why the extension
//! reports twice a second rather than only on change.

use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::proto;

/// Native messaging host name (also the manifest file stem).
pub const HOST_NAME: &str = "com.shirubasoft.wispr_flow_linux";
/// ID Chrome derives from the `key` in the embedded manifest.json.
pub const EXTENSION_ID: &str = "mjonpfeddpakdegegejcmapnjfejapab";

const EXT_MANIFEST: &str = include_str!("extension/manifest.json");
const EXT_CONTENT_JS: &str = include_str!("extension/content.js");
const EXT_BACKGROUND_JS: &str = include_str!("extension/background.js");

/// Per-user config roots of Chromium-family browsers, relative to
/// `$XDG_CONFIG_HOME`. Each gets `NativeMessagingHosts/<HOST_NAME>.json` if the
/// root already exists (we never create a browser's config dir).
const BROWSER_ROOTS: &[&str] = &[
    "google-chrome",
    "google-chrome-beta",
    "google-chrome-unstable",
    "chromium",
    "BraveSoftware/Brave-Browser",
    "microsoft-edge",
    "microsoft-edge-beta",
    "vivaldi",
];

/// Most names per list and characters per name we forward (Wispr caps at 200).
const MAX_NAMES: usize = 64;
const MAX_NAME_CHARS: usize = 200;
/// Snapshots whose clock is further than this from ours get our clock instead.
const MAX_SKEW_MS: f64 = 10_000.0;
/// Largest native messaging frame we accept from the browser.
const MAX_FRAME: usize = 1 << 20;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

fn xdg_dir(var: &str, fallback: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(fallback)))
}

/// `$XDG_RUNTIME_DIR/wispr-flow-linux-helper/meet.sock`, or a per-uid dir in
/// /tmp when there is no runtime dir.
pub fn socket_path() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| {
            // SAFETY: getuid has no failure mode.
            PathBuf::from(format!("/tmp/wispr-flow-linux-helper-{}", unsafe {
                libc::getuid()
            }))
        });
    base.join("wispr-flow-linux-helper").join("meet.sock")
}

/// Where the unpacked extension is written.
pub fn extension_dir() -> Option<PathBuf> {
    xdg_dir("XDG_DATA_HOME", ".local/share").map(|d| d.join("wispr-flow-linux/meet-extension"))
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

/// Write `contents` to `path` unless it already holds exactly that.
/// Returns whether it wrote.
fn write_if_changed(path: &Path, contents: &str) -> std::io::Result<bool> {
    if std::fs::read_to_string(path).ok().as_deref() == Some(contents) {
        return Ok(false);
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, contents)?;
    Ok(true)
}

fn host_manifest(exe: &Path) -> String {
    let v = json!({
        "name": HOST_NAME,
        "description": "Wispr Flow Linux helper: live speaker names from Google Meet",
        "path": exe,
        "type": "stdio",
        "allowed_origins": [format!("chrome-extension://{EXTENSION_ID}/")],
    });
    serde_json::to_string_pretty(&v).unwrap_or_default() + "\n"
}

/// Write the extension and the native messaging host manifests. Best-effort:
/// failures are logged, never fatal.
pub fn install_browser_files() {
    if let Some(dir) = extension_dir() {
        let files = [
            ("manifest.json", EXT_MANIFEST),
            ("content.js", EXT_CONTENT_JS),
            ("background.js", EXT_BACKGROUND_JS),
        ];
        let mut wrote = false;
        for (name, body) in files {
            match write_if_changed(&dir.join(name), body) {
                Ok(w) => wrote |= w,
                Err(e) => log::warn!("meet: cannot write {}: {e}", dir.join(name).display()),
            }
        }
        if wrote {
            log::info!("meet: wrote browser extension to {}", dir.display());
        }
    }

    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => {
            log::warn!("meet: cannot resolve own path for the native host manifest: {e}");
            return;
        }
    };
    let Some(config) = xdg_dir("XDG_CONFIG_HOME", ".config") else {
        return;
    };
    let manifest = host_manifest(&exe);
    for root in BROWSER_ROOTS {
        let root = config.join(root);
        if !root.is_dir() {
            continue;
        }
        let path = root
            .join("NativeMessagingHosts")
            .join(format!("{HOST_NAME}.json"));
        match write_if_changed(&path, &manifest) {
            Ok(true) => log::info!("meet: wrote native messaging host {}", path.display()),
            Ok(false) => {}
            Err(e) => log::warn!("meet: cannot write {}: {e}", path.display()),
        }
    }
}

// ---------------------------------------------------------------------------
// Snapshot -> MeetingSpeakerChange
// ---------------------------------------------------------------------------

/// Wispr's own cleanup: control characters become spaces, then trim, drop
/// empties, cap the length. We also drop duplicates.
fn clean_name(raw: &str) -> Option<String> {
    let s: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    Some(s.chars().take(MAX_NAME_CHARS).collect())
}

fn clean_names(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in v.and_then(Value::as_array).into_iter().flatten() {
        if let Some(n) = name.as_str().and_then(clean_name) {
            if !out.contains(&n) {
                out.push(n);
            }
        }
        if out.len() == MAX_NAMES {
            break;
        }
    }
    out
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Turn one extension snapshot into a `MeetingSpeakerChange` payload, or
/// `None` if it isn't one.
///
/// * one remote person speaking: `matched`, with `speakerName`;
/// * several: `ambiguous` (Wispr names no one);
/// * nobody: `unknown`, which also ends the previous speaker's name at once
///   instead of after the 1.5s TTL.
///
/// Only the fields Wispr's schema lists are sent: its validator rejects
/// unknown ones.
pub fn to_payload(msg: &Value, now: f64) -> Option<Value> {
    if msg.get("type").and_then(Value::as_str) != Some("meet") {
        return None;
    }
    let ts = msg
        .get("ts")
        .and_then(Value::as_f64)
        .filter(|t| t.is_finite() && (t - now).abs() <= MAX_SKEW_MS)
        .unwrap_or(now)
        .floor();
    let self_name = msg
        .get("selfName")
        .and_then(Value::as_str)
        .and_then(clean_name);
    let not_self = |n: &String| self_name.as_ref() != Some(n);
    let speaking: Vec<String> = clean_names(msg.get("speaking"))
        .into_iter()
        .filter(not_self)
        .collect();
    let participants: Vec<String> = clean_names(msg.get("participants"))
        .into_iter()
        .filter(not_self)
        .collect();

    let state = match speaking.len() {
        0 => "unknown",
        1 => "matched",
        _ => "ambiguous",
    };
    let mut p = json!({
        "timestamp": ts,
        "attributionState": state,
        "discoveryTier": "anchored",
        "source": "meet_tab",
        "speakingNames": speaking,
        "participantNames": participants,
        "selfName": self_name,
    });
    if state == "matched" {
        p["speakerName"] = json!(speaking[0]);
    }
    Some(p)
}

// ---------------------------------------------------------------------------
// Listener (normal helper mode)
// ---------------------------------------------------------------------------

static EVENT_SEQ: AtomicU64 = AtomicU64::new(0);

fn event_uuid() -> String {
    let n = EVENT_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    format!("meet-{}-{n}", std::process::id())
}

fn bind(path: &Path) -> std::io::Result<UnixListener> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    // A socket left by a helper that died; only one helper runs per session.
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    Ok(listener)
}

fn serve(stream: UnixStream, tx: mpsc::Sender<Value>) {
    let mut last_log = Instant::now() - Duration::from_secs(60);
    for line in BufReader::new(stream).lines() {
        let Ok(line) = line else { break };
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(payload) = to_payload(&msg, now_ms()) else {
            continue;
        };
        if last_log.elapsed() >= Duration::from_secs(30) {
            log::info!(
                "meet: speaker events flowing (state {})",
                payload["attributionState"].as_str().unwrap_or("?")
            );
            last_log = Instant::now();
        }
        let event = proto::request(
            "MeetingSpeakerChange",
            json!({ "payload": payload }),
            &event_uuid(),
        );
        if tx.send(event).is_err() {
            break;
        }
    }
}

/// Listen for native hosts on [`socket_path`] and emit their snapshots as
/// `MeetingSpeakerChange` events.
pub fn spawn_listener(tx: mpsc::Sender<Value>) {
    let path = socket_path();
    let listener = match bind(&path) {
        Ok(l) => l,
        Err(e) => {
            log::warn!(
                "meet: speaker names disabled, cannot listen on {}: {e}",
                path.display()
            );
            return;
        }
    };
    log::info!(
        "meet: listening for speaker snapshots on {}",
        path.display()
    );
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(s) => {
                    let tx = tx.clone();
                    std::thread::spawn(move || serve(s, tx));
                }
                Err(e) => log::warn!("meet: accept failed: {e}"),
            }
        }
    });
}

// ---------------------------------------------------------------------------
// Native messaging host mode
// ---------------------------------------------------------------------------

/// Read one native messaging frame: a native-endian u32 length, then that many
/// bytes of JSON. `Ok(None)` on a clean EOF.
pub fn read_frame(r: &mut impl Read) -> std::io::Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_ne_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("frame of {len} bytes"),
        ));
    }
    let mut body = vec![0u8; len];
    r.read_exact(&mut body)?;
    Ok(Some(body))
}

/// Chrome starts the helper binary with the caller's origin as its argument.
pub fn is_native_host_invocation(arg: &str) -> bool {
    arg.starts_with("chrome-extension://")
}

/// Forward every message from the browser to the running helper. Returns when
/// the browser closes stdin. Messages that arrive while no helper is listening
/// (Wispr Flow not running) are dropped.
pub fn run_native_host() {
    let path = socket_path();
    let mut stdin = std::io::stdin().lock();
    let mut conn: Option<UnixStream> = None;
    let mut last_try: Option<Instant> = None;
    loop {
        let body = match read_frame(&mut stdin) {
            Ok(Some(b)) => b,
            Ok(None) => return,
            Err(e) => {
                log::warn!("meet host: bad frame from browser: {e}");
                return;
            }
        };
        // Re-encode on one line: the listener reads newline-delimited JSON.
        let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
            continue;
        };
        if conn.is_none() && last_try.is_none_or(|t| t.elapsed() >= Duration::from_secs(2)) {
            last_try = Some(Instant::now());
            conn = UnixStream::connect(&path).ok();
        }
        if let Some(c) = conn.as_mut() {
            let mut line = msg.to_string();
            line.push('\n');
            if c.write_all(line.as_bytes()).is_err() {
                conn = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: f64 = 1_800_000_000_000.0;

    fn snap(speaking: &[&str]) -> Value {
        json!({
            "type": "meet",
            "ts": NOW - 200.0,
            "selfName": "Me Myself",
            "participants": ["Alice", "Bob", "Me Myself"],
            "speaking": speaking,
        })
    }

    #[test]
    fn one_speaker_is_matched() {
        let p = to_payload(&snap(&["Alice"]), NOW).unwrap();
        assert_eq!(p["attributionState"], "matched");
        assert_eq!(p["speakerName"], "Alice");
        assert_eq!(p["speakingNames"], json!(["Alice"]));
        assert_eq!(p["participantNames"], json!(["Alice", "Bob"]));
        assert_eq!(p["selfName"], "Me Myself");
        assert_eq!(p["timestamp"], json!(NOW - 200.0));
        assert_eq!(p["source"], "meet_tab");
        assert_eq!(p["discoveryTier"], "anchored");
    }

    #[test]
    fn two_speakers_are_ambiguous_and_unnamed() {
        let p = to_payload(&snap(&["Alice", "Bob"]), NOW).unwrap();
        assert_eq!(p["attributionState"], "ambiguous");
        assert!(p.get("speakerName").is_none());
    }

    #[test]
    fn silence_is_unknown() {
        let p = to_payload(&snap(&[]), NOW).unwrap();
        assert_eq!(p["attributionState"], "unknown");
        assert_eq!(p["speakingNames"], json!([]));
        assert!(p.get("speakerName").is_none());
    }

    #[test]
    fn self_is_never_the_speaker() {
        let p = to_payload(&snap(&["Me Myself", "Alice"]), NOW).unwrap();
        assert_eq!(p["attributionState"], "matched");
        assert_eq!(p["speakerName"], "Alice");
    }

    #[test]
    fn only_schema_fields_are_sent() {
        let allowed = [
            "attributionState",
            "discoveryTier",
            "mutedNames",
            "participantNames",
            "reason",
            "selfName",
            "source",
            "speakerName",
            "speakingNames",
            "timestamp",
        ];
        for s in [&[][..], &["Alice"][..], &["Alice", "Bob"][..]] {
            let p = to_payload(&snap(s), NOW).unwrap();
            for k in p.as_object().unwrap().keys() {
                assert!(allowed.contains(&k.as_str()), "unexpected field {k}");
            }
        }
    }

    #[test]
    fn names_are_cleaned() {
        let msg = json!({
            "type": "meet",
            "ts": NOW,
            "speaking": ["  Al\tice\n ", "", "  ", "Al ice"],
        });
        let p = to_payload(&msg, NOW).unwrap();
        assert_eq!(p["speakingNames"], json!(["Al ice"]));
        assert_eq!(p["speakerName"], "Al ice");
        assert_eq!(p["selfName"], Value::Null);
        let long = "x".repeat(500);
        let p = to_payload(&json!({"type": "meet", "speaking": [long]}), NOW).unwrap();
        assert_eq!(
            p["speakerName"].as_str().unwrap().chars().count(),
            MAX_NAME_CHARS
        );
    }

    #[test]
    fn skewed_or_missing_clock_uses_ours() {
        let p = to_payload(&json!({"type": "meet", "ts": NOW - 60_000.0}), NOW).unwrap();
        assert_eq!(p["timestamp"], json!(NOW));
        let p = to_payload(&json!({"type": "meet", "ts": "soon"}), NOW).unwrap();
        assert_eq!(p["timestamp"], json!(NOW));
    }

    #[test]
    fn other_messages_are_ignored() {
        assert!(to_payload(&json!({"type": "zoom"}), NOW).is_none());
        assert!(to_payload(&json!([1, 2]), NOW).is_none());
    }

    #[test]
    fn frames_round_trip() {
        let body = br#"{"type":"meet"}"#;
        let mut buf = (body.len() as u32).to_ne_bytes().to_vec();
        buf.extend_from_slice(body);
        let mut r = &buf[..];
        assert_eq!(read_frame(&mut r).unwrap().unwrap(), body);
        assert!(read_frame(&mut r).unwrap().is_none());
        let huge = ((MAX_FRAME + 1) as u32).to_ne_bytes();
        assert!(read_frame(&mut &huge[..]).is_err());
    }

    #[test]
    fn host_invocation_is_detected() {
        assert!(is_native_host_invocation(
            "chrome-extension://mjonpfeddpakdegegejcmapnjfejapab/"
        ));
        assert!(!is_native_host_invocation("--version"));
    }

    #[test]
    fn extension_id_matches_manifest_key() {
        use std::process::Command;
        // Chrome's ID: sha256 of the DER public key, first 16 bytes, each
        // nibble mapped 0..f -> a..p. Checked with coreutils, no crypto crate.
        let m: Value = serde_json::from_str(EXT_MANIFEST).unwrap();
        let key = m["key"].as_str().unwrap();
        let out = Command::new("sh")
            .arg("-c")
            .arg(format!("printf %s '{key}' | base64 -d | sha256sum"))
            .output();
        let Ok(out) = out else { return };
        let hex = String::from_utf8_lossy(&out.stdout);
        let id: String = hex
            .chars()
            .take(32)
            .map(|c| (b'a' + c.to_digit(16).unwrap() as u8) as char)
            .collect();
        assert_eq!(id, EXTENSION_ID);
    }

    #[test]
    fn host_manifest_allows_only_our_extension() {
        let m: Value = serde_json::from_str(&host_manifest(Path::new("/x/helper"))).unwrap();
        assert_eq!(m["name"], HOST_NAME);
        assert_eq!(m["path"], "/x/helper");
        assert_eq!(m["type"], "stdio");
        assert_eq!(
            m["allowed_origins"],
            json!([format!("chrome-extension://{EXTENSION_ID}/")])
        );
    }

    #[test]
    fn listener_turns_lines_into_events() {
        let dir = std::env::temp_dir().join(format!("meet-test-{}", std::process::id()));
        let path = dir.join("meet.sock");
        let listener = bind(&path).unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let (s, _) = listener.accept().unwrap();
            serve(s, tx);
        });
        let mut c = UnixStream::connect(&path).unwrap();
        let line = json!({"type": "meet", "speaking": ["Alice"]}).to_string();
        c.write_all(format!("not json\n{line}\n").as_bytes())
            .unwrap();
        let ev = rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let inner = &ev["HelperAPIRequest"];
        assert_eq!(
            inner["MeetingSpeakerChange"]["payload"]["speakerName"],
            "Alice"
        );
        assert!(inner["uuid"].as_str().unwrap().starts_with("meet-"));
        let _ = std::fs::remove_dir_all(dir);
    }
}
