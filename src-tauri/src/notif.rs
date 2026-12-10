//! Уведомления Discord и Telegram и кнопки звонка, без PowerShell. Протокол как у notif.ps1.
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use windows::core::{Interface, BOOL, HSTRING};
use windows::Data::Xml::Dom::{IXmlNodeSerializer, XmlDocument};
use windows::UI::Notifications::Management::{UserNotificationListener as Listener, UserNotificationListenerAccessStatus as Access};
use windows::UI::Notifications::{KnownNotificationBindings, NotificationKinds, UserNotification};
use windows::Win32::Foundation::{HWND, LPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::*;
use windows::Win32::UI::WindowsAndMessaging::*;

type Job = (String, mpsc::Sender<String>);

pub(super) struct NotifWorker(Mutex<Option<mpsc::Sender<Job>>>);

impl NotifWorker {
    pub(super) fn new() -> Self {
        NotifWorker(Mutex::new(None))
    }
    pub(super) fn stop(&self) {
        *self.0.lock().unwrap() = None;
    }
    pub(super) fn request(&self, cmd: &str, timeout: Duration) -> Option<String> {
        let mut g = self.0.lock().unwrap();
        let tx = g.get_or_insert_with(start);
        let (back, rx) = mpsc::channel();
        let res = tx.send((cmd.to_string(), back)).ok().and_then(|_| rx.recv_timeout(timeout).ok());
        if res.is_none() {
            *g = None;
        }
        res
    }
}

#[derive(Default)]
struct State {
    use_db: bool,
    primed: bool,
    sig: String,
    seen: HashSet<String>,
    alive: HashSet<String>,
}

fn start() -> mpsc::Sender<Job> {
    let (tx, rx) = mpsc::channel::<Job>();
    thread::spawn(move || {
        let mut st = State::default();
        while let Ok((cmd, back)) = rx.recv() {
            let reply = match cmd.strip_prefix("discord ") {
                Some(what) => format!("discord {}", discord(what)),
                None => poll(&mut st),
            };
            let _ = back.send(reply);
        }
    });
    tx
}

fn kind(hay: &str) -> Option<&'static str> {
    let h = hay.to_lowercase();
    if h.contains("discord") {
        Some("discord")
    } else if h.contains("telegram") || h.contains("unigram") {
        Some("telegram")
    } else {
        None
    }
}

fn item(id: &str, kind: &str, app: &str, texts: Vec<String>) -> Value {
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let title = texts.first().cloned().unwrap_or_default();
    let body = texts.iter().skip(1).cloned().collect::<Vec<_>>().join("\n");
    json!({ "id": id, "kind": kind, "app": app, "title": title, "body": body, "at": at })
}

/// Что исчезло с прошлого раза, и сам ответ.
fn answer(st: &mut State, now: HashSet<String>, new: Vec<Value>, src: &str) -> String {
    let gone: Vec<&String> = st.alive.difference(&now).collect();
    let out = json!({ "st": "allowed", "err": "", "src": src, "new": new, "gone": gone }).to_string();
    if st.seen.len() > 500 {
        st.seen = now.clone();
    }
    st.alive = now;
    st.primed = true;
    out
}

fn poll(st: &mut State) -> String {
    if !st.use_db {
        match listen(st) {
            Ok(s) => return s,
            Err(_) => st.use_db = true, /* нет доступа: читаем базу уведомлений */
        }
    }
    database(st).unwrap_or_else(|e| json!({ "st": "error", "err": e, "new": [], "gone": [] }).to_string())
}

fn listen(st: &mut State) -> windows::core::Result<String> {
    let l = Listener::Current()?;
    if l.RequestAccessAsync()?.join()? != Access::Allowed {
        return Err(windows::core::Error::empty());
    }
    let (mut now, mut new) = (HashSet::new(), Vec::new());
    for n in l.GetNotificationsAsync(NotificationKinds::Toast)?.join()? {
        let id = n.Id()?.to_string();
        now.insert(id.clone());
        if !st.seen.insert(id.clone()) || !st.primed {
            continue;
        }
        let app = n.AppInfo().and_then(|a| a.DisplayInfo()?.DisplayName()).map(|s| s.to_string()).unwrap_or_default();
        let aumid = n.AppInfo().and_then(|a| a.AppUserModelId()).map(|s| s.to_string()).unwrap_or_default();
        if let Some(k) = kind(&format!("{app} {aumid}")) {
            new.push(item(&id, k, &app, toast_texts(&n).unwrap_or_default()));
        }
    }
    Ok(answer(st, now, new, "listener"))
}

fn toast_texts(n: &UserNotification) -> windows::core::Result<Vec<String>> {
    let b = n.Notification()?.Visual()?.GetBinding(&KnownNotificationBindings::ToastGeneric()?)?;
    let mut v = Vec::new();
    for t in b.GetTextElements()? {
        v.push(t.Text()?.to_string());
    }
    Ok(v)
}

fn xml_texts(xml: &str) -> windows::core::Result<Vec<String>> {
    let d = XmlDocument::new()?;
    d.LoadXml(&HSTRING::from(xml))?;
    let list = d.GetElementsByTagName(&HSTRING::from("text"))?;
    let mut v = Vec::new();
    for i in 0..list.Length()? {
        v.push(list.Item(i)?.cast::<IXmlNodeSerializer>()?.InnerText()?.to_string());
    }
    Ok(v)
}

/// Копия файла, который служба уведомлений держит открытым на запись. `std::fs::copy` (CopyFileEx) открывает источник
/// без FILE_SHARE_WRITE и падает с ошибкой доступа, поэтому читаем сами, разрешая остальным и чтение, и запись, и удаление.
fn copy_shared(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_ALL: u32 = 0x1 | 0x2 | 0x4; /* FILE_SHARE_READ | WRITE | DELETE */
    let mut from = std::fs::OpenOptions::new().read(true).share_mode(SHARE_ALL).open(src)?;
    let mut to = std::fs::File::create(dst)?;
    std::io::copy(&mut from, &mut to)?;
    Ok(())
}

#[link(name = "winsqlite3")]
extern "system" {
    fn sqlite3_open(file: *const c_char, db: *mut *mut c_void) -> i32;
    fn sqlite3_close(db: *mut c_void) -> i32;
    fn sqlite3_prepare_v2(db: *mut c_void, sql: *const c_char, n: i32, st: *mut *mut c_void, tail: *mut *const c_char) -> i32;
    fn sqlite3_step(st: *mut c_void) -> i32;
    fn sqlite3_finalize(st: *mut c_void) -> i32;
    fn sqlite3_column_int64(st: *mut c_void, i: i32) -> i64;
    fn sqlite3_column_text(st: *mut c_void, i: i32) -> *const c_char;
    fn sqlite3_column_blob(st: *mut c_void, i: i32) -> *const u8;
    fn sqlite3_column_bytes(st: *mut c_void, i: i32) -> i32;
}

fn database(st: &mut State) -> Result<String, String> {
    let dir = std::path::PathBuf::from(std::env::var("LOCALAPPDATA").map_err(|e| e.to_string())?).join("Microsoft\\Windows\\Notifications");
    let files = ["wpndatabase.db", "wpndatabase.db-wal"];
    /* база не менялась: ничего не копируем */
    let sig: String = files.iter().filter_map(|f| std::fs::metadata(dir.join(f)).ok()).map(|m| format!("{}|{:?};", m.len(), m.modified().ok())).collect();
    if st.primed && sig == st.sig {
        return Ok(json!({ "st": "allowed", "err": "", "src": "db", "new": [], "gone": [] }).to_string());
    }
    let tmp = std::env::temp_dir().join("nexora-wpn");
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
    copy_shared(&dir.join(files[0]), &tmp.join(files[0])).map_err(|e| format!("не удалось прочитать базу уведомлений: {e}"))?;
    /* журнал (-wal) обязателен: свежие уведомления лежат в нём, а не в основном файле. Копия -shm не нужна и вредна:
       она снята не в тот же момент и может не совпасть с журналом, SQLite сам построит индекс журнала заново */
    if dir.join(files[1]).exists() {
        copy_shared(&dir.join(files[1]), &tmp.join(files[1])).map_err(|e| format!("не удалось прочитать журнал уведомлений: {e}"))?;
    }
    let path = CString::new(tmp.join(files[0]).to_string_lossy().into_owned()).map_err(|e| e.to_string())?;
    let sql = c"SELECT n.Id, n.Payload, IFNULL(h.PrimaryId,'') FROM Notification n LEFT JOIN NotificationHandler h ON n.HandlerId = h.RecordId WHERE n.Type = 'toast' ORDER BY n.Id DESC LIMIT 80";
    let (mut now, mut new) = (HashSet::new(), Vec::new());
    unsafe {
        let mut db = std::ptr::null_mut();
        let mut q = std::ptr::null_mut();
        if sqlite3_open(path.as_ptr(), &mut db) != 0 || sqlite3_prepare_v2(db, sql.as_ptr(), -1, &mut q, std::ptr::null_mut()) != 0 {
            sqlite3_close(db);
            return Err("чтение базы уведомлений не удалось".into());
        }
        while sqlite3_step(q) == 100 {
            let p = sqlite3_column_text(q, 2);
            let app = if p.is_null() { String::new() } else { CStr::from_ptr(p).to_string_lossy().into_owned() };
            let Some(k) = kind(&app) else { continue };
            let id = format!("db{}", sqlite3_column_int64(q, 0));
            now.insert(id.clone());
            if !st.seen.insert(id.clone()) || !st.primed {
                continue;
            }
            let ptr = sqlite3_column_blob(q, 1);
            let len = sqlite3_column_bytes(q, 1).max(0) as usize;
            let raw = if ptr.is_null() { &[][..] } else { std::slice::from_raw_parts(ptr, len) };
            let xml = if raw.starts_with(&[0xFF, 0xFE]) {
                String::from_utf16_lossy(&raw[2..].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect::<Vec<_>>())
            } else {
                String::from_utf8_lossy(raw).into_owned()
            };
            let xml = xml.trim_matches(|c: char| c == '\u{feff}' || c == '\0' || c.is_whitespace());
            new.push(item(&id, k, &app, xml_texts(xml).unwrap_or_default()));
        }
        sqlite3_finalize(q);
        sqlite3_close(db);
    }
    st.sig = sig;
    Ok(answer(st, now, new, "db"))
}

unsafe extern "system" fn collect(h: HWND, l: LPARAM) -> BOOL {
    if IsWindowVisible(h).as_bool() {
        (*(l.0 as *mut Vec<HWND>)).push(h);
    }
    BOOL(1)
}

fn discord_window() -> Option<HWND> {
    let mut sys = sysinfo::System::new();
    sys.refresh_processes(sysinfo::ProcessesToUpdate::All, true);
    let mut all: Vec<HWND> = Vec::new();
    unsafe { EnumWindows(Some(collect), LPARAM(&mut all as *mut _ as isize)).ok()? };
    all.into_iter().find(|h| {
        let mut pid = 0u32;
        unsafe { GetWindowThreadProcessId(*h, Some(&mut pid)) };
        sys.process(sysinfo::Pid::from_u32(pid)).is_some_and(|p| {
            let n = p.name().to_string_lossy().to_lowercase();
            matches!(n.as_str(), "discord.exe" | "discordptb.exe" | "discordcanary.exe")
        })
    })
}

fn press(keys: &[VIRTUAL_KEY]) {
    let ev = |k: VIRTUAL_KEY, flags: KEYBD_EVENT_FLAGS| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: k, dwFlags: flags, ..Default::default() } },
    };
    let mut v: Vec<INPUT> = keys.iter().map(|k| ev(*k, KEYBD_EVENT_FLAGS(0))).collect();
    v.extend(keys.iter().rev().map(|k| ev(*k, KEYEVENTF_KEYUP)));
    unsafe { SendInput(&v, std::mem::size_of::<INPUT>() as i32) };
}

fn discord(what: &str) -> &'static str {
    let prev = unsafe { GetForegroundWindow() };
    let _ = std::process::Command::new("explorer.exe").arg("discord://-/channels/@me").spawn();
    let found = (0..20).find_map(|_| {
        thread::sleep(Duration::from_millis(150));
        discord_window()
    });
    let Some(h) = found else { return "нет окна Discord" };
    unsafe {
        if IsIconic(h).as_bool() {
            let _ = ShowWindow(h, SW_RESTORE);
        }
        let _ = SetForegroundWindow(h);
    }
    thread::sleep(Duration::from_millis(350));
    if unsafe { GetForegroundWindow() } != h {
        return "окно Discord не активировалось"; /* не шлём клавиши в чужое окно */
    }
    if what == "accept" {
        press(&[VK_CONTROL, VK_RETURN]);
    } else {
        press(&[VK_ESCAPE]);
        thread::sleep(Duration::from_millis(250));
        if !prev.is_invalid() && prev != h {
            let _ = unsafe { SetForegroundWindow(prev) };
        }
    }
    "ok"
}
