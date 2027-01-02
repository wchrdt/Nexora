//! Разгрузка процессора: фоновые программы, которые сейчас грузят CPU, на 5 минут получают
//! пониженный приоритет и энергосберегающий режим (EcoQoS). Ничего не закрывается.
//! Как только человек переключается на такую программу, ей сразу возвращается обычный режим.
//! Если Nexora закрыли принудительно, режим возвращает временный процесс-сторож, а если сняли и его —
//! следующий запуск Nexora (по записям в cpu-calm.json).
//! Пока запись не сохранена и сторож не подтвердил запуск, ни один процесс не меняется.

use std::collections::{HashMap, HashSet};
use std::ffi::c_void;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use windows::core::Interface;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::*;

const HOLD: Duration = Duration::from_secs(5 * 60);
/* порог в процентах одного ядра: мельче трогать нет смысла */
const BUSY: f32 = 10.0;

/* системное, звук, связь, запись и сеть: их замедление заметно или что-то ломает */
const KEEP: &[&str] = &[
    "system", "registry", "dwm.exe", "csrss.exe", "wininit.exe", "winlogon.exe", "services.exe", "lsass.exe",
    "smss.exe", "svchost.exe", "explorer.exe", "audiodg.exe", "fontdrvhost.exe", "sihost.exe", "ctfmon.exe",
    "taskmgr.exe", "conhost.exe", "runtimebroker.exe", "shellexperiencehost.exe", "startmenuexperiencehost.exe",
    "searchhost.exe", "textinputhost.exe", "msmpeng.exe", "nexora.exe", "winws.exe", "goodbyedpi.exe", "xray.exe",
    "obs64.exe", "obs32.exe", "discord.exe", "zoom.exe", "teams.exe", "ms-teams.exe", "skype.exe", "telegram.exe",
];

const PROCESS_SET_INFORMATION: u32 = 0x0200;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const NORMAL: u32 = 0x0020;
const BELOW_NORMAL: u32 = 0x4000;
const POWER_THROTTLING: i32 = 4; /* ProcessPowerThrottling */
const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_TIMEOUT: u32 = 0x102;
const STILL_ACTIVE: u32 = 259;
const ERROR_INVALID_PARAMETER: u32 = 87; /* процесса с таким PID нет */
const GUARD: &str = "--cpu-guard";
const GUARD_LAUNCH: &str = "--cpu-guard-launch";

#[repr(C)]
#[derive(Clone, Copy, PartialEq)]
struct Throttling {
    version: u32,
    control: u32,
    state: u32,
}

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
    fn CloseHandle(handle: *mut c_void) -> i32;
    fn GetPriorityClass(process: *mut c_void) -> u32;
    fn SetPriorityClass(process: *mut c_void, class: u32) -> i32;
    fn SetProcessInformation(process: *mut c_void, class: i32, info: *const c_void, size: u32) -> i32;
    fn GetProcessInformation(process: *mut c_void, class: i32, info: *mut c_void, size: u32) -> i32;
    fn ProcessIdToSessionId(pid: u32, session: *mut u32) -> i32;
    fn QueryFullProcessImageNameW(process: *mut c_void, flags: u32, name: *mut u16, size: *mut u32) -> i32;
    fn GetProcessTimes(process: *mut c_void, created: *mut u64, exited: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
    fn GetSystemTimeAsFileTime(time: *mut u64);
    fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
    fn GetExitCodeProcess(process: *mut c_void, code: *mut u32) -> i32;
    fn GetLastError() -> u32;
}

#[link(name = "user32")]
extern "system" {
    fn GetForegroundWindow() -> isize;
    fn GetWindowThreadProcessId(hwnd: isize, pid: *mut u32) -> u32;
}

/* всё, что нужно для возврата режима: в памяти и в файле на случай, если Nexora убьют */
#[derive(Clone, Copy)]
struct Mark {
    pid: u32,
    /* время создания процесса: отличает его от нового с тем же PID */
    born: u64,
    /* когда приглушили: всё, что он запустил позже, унаследовало пониженный приоритет */
    since: u64,
    /* прежнее состояние EcoQoS; None — не меняли */
    eco: Option<Throttling>,
}

struct Held {
    mark: Mark,
    name: String,
    path: Option<String>,
    /* родители: окно программы часто принадлежит не тому процессу, который грузит CPU */
    ancestors: Vec<u32>,
    /* описатель держим открытым: пока он жив, Windows не выдаст этот PID другому процессу */
    handle: isize,
}

struct State {
    held: Vec<Held>,
    /* вернуть не получилось: остаются в файле до следующей попытки */
    stuck: Vec<Mark>,
    until: Option<Instant>,
    watching: bool,
    /* описатель сторожа, который подтвердил запуск; 0 — его нет */
    guard: isize,
}

static STATE: Mutex<State> = Mutex::new(State { held: Vec::new(), stuck: Vec::new(), until: None, watching: false, guard: 0 });
/* последние активные окна (кроме Nexora), самое свежее первым */
static RECENT: Mutex<Vec<u32>> = Mutex::new(Vec::new());

struct Proc {
    name: String,
    parent: Option<u32>,
    cpu: f32,
}

fn list(sys: &System) -> HashMap<u32, Proc> {
    sys.processes()
        .iter()
        .map(|(pid, p)| {
            let name = p.name().to_string_lossy().to_lowercase();
            (pid.as_u32(), Proc { name, parent: p.parent().map(|x| x.as_u32()), cpu: p.cpu_usage() })
        })
        .collect()
}

/* цепочка родителей до рабочего стола: «дети» explorer — почти все программы */
fn ancestors(procs: &HashMap<u32, Proc>, pid: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let mut next = procs.get(&pid).and_then(|p| p.parent);
    while let Some(id) = next {
        let parent = procs.get(&id);
        if out.len() == 16 || out.contains(&id) || parent.is_some_and(|p| p.name == "explorer.exe") {
            break;
        }
        out.push(id);
        next = parent.and_then(|p| p.parent);
    }
    out
}

fn foreground_pid() -> u32 {
    let mut pid = 0u32;
    unsafe {
        let window = GetForegroundWindow();
        if window != 0 {
            GetWindowThreadProcessId(window, &mut pid);
        }
    }
    pid
}

/// Вызывается из фонового опроса: к моменту нажатия кнопки активна уже сама Nexora,
/// поэтому программу, с которой работали, запоминаем заранее.
pub fn note_foreground() {
    let pid = foreground_pid();
    if pid == 0 || pid == std::process::id() {
        return;
    }
    let mut recent = RECENT.lock().unwrap();
    recent.retain(|&p| p != pid);
    recent.insert(0, pid);
    recent.truncate(4);
}

/* процессы, у которых прямо сейчас открыт активный звук (музыка, звонок, видео, микрофон) */
unsafe fn audio_pids() -> windows::core::Result<HashSet<u32>> {
    let mut out = HashSet::new();
    let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let devices = en.EnumAudioEndpoints(eAll, DEVICE_STATE_ACTIVE)?;
    for d in 0..devices.GetCount()? {
        let Ok(manager) = devices.Item(d)?.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) else { continue };
        let sessions = manager.GetSessionEnumerator()?;
        for i in 0..sessions.GetCount()? {
            let Ok(session) = sessions.GetSession(i) else { continue };
            if !matches!(session.GetState(), Ok(s) if s == AudioSessionStateActive) {
                continue;
            }
            if let Ok(pid) = session.cast::<IAudioSessionControl2>().and_then(|s| s.GetProcessId()) {
                out.insert(pid);
            }
        }
    }
    Ok(out)
}

fn playing_pids() -> HashSet<u32> {
    let started = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    let pids = unsafe { audio_pids() }.unwrap_or_default();
    if started.is_ok() {
        unsafe { CoUninitialize() };
    }
    pids
}

pub struct Plan {
    /// названия приглушённых программ, самые тяжёлые первыми
    pub names: Vec<String>,
    /// у каких процессов можно сбрасывать память
    pub trim: Vec<u32>,
    /// было что приглушить, но откат нечем гарантировать, поэтому не трогали
    pub skipped: bool,
}

/// Приглушает фоновую нагрузку и решает, кого можно трогать при очистке памяти.
pub fn calm() -> Plan {
    let mut sys = System::new();
    let kind = ProcessRefreshKind::new().with_cpu();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
    thread::sleep(Duration::from_millis(600)); /* загрузка считается по двум замерам */
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, kind);
    let procs = list(&sys);

    let me = std::process::id();
    note_foreground();
    /* то, чем человек пользуется: две последние активные программы и всё, что играет или пишет звук */
    let mut used: HashSet<&str> = RECENT
        .lock()
        .unwrap()
        .iter()
        .filter_map(|pid| procs.get(pid))
        .map(|p| p.name.as_str())
        .filter(|&name| name != "explorer.exe")
        .take(2)
        .collect();
    used.extend(playing_pids().iter().filter_map(|pid| procs.get(pid)).map(|p| p.name.as_str()));
    /* саму Nexora и эти программы вместе с их дочерними процессами не трогаем вообще */
    let base: HashSet<u32> = procs
        .iter()
        .filter(|(pid, p)| **pid == me || used.contains(p.name.as_str()))
        .map(|(pid, _)| *pid)
        .collect();
    let spare: HashSet<u32> = procs
        .keys()
        .copied()
        .filter(|&pid| base.contains(&pid) || ancestors(&procs, pid).iter().any(|a| base.contains(a)))
        .collect();
    let trim = procs.keys().copied().filter(|pid| !spare.contains(pid)).collect();

    let mut names: Vec<String> = Vec::new();
    let mut my_session = 0u32;
    if unsafe { ProcessIdToSessionId(me, &mut my_session) } == 0 {
        return Plan { names, trim, skipped: false };
    }
    let mut busy: Vec<(u32, &Proc)> = procs
        .iter()
        .filter(|(pid, p)| p.cpu >= BUSY && !spare.contains(pid) && !KEEP.contains(&p.name.as_str()))
        .map(|(pid, p)| (*pid, p))
        .collect();
    busy.sort_by(|a, b| b.1.cpu.total_cmp(&a.1.cpu));

    let mut state = STATE.lock().unwrap();
    let mut picked: Vec<Held> = Vec::new();
    for (pid, p) in busy {
        let mut session = 0u32;
        /* службы и чужие сеансы не трогаем */
        if unsafe { ProcessIdToSessionId(pid, &mut session) } == 0 || session != my_session {
            continue;
        }
        let h = open(pid);
        if h.is_null() {
            continue;
        }
        /* только обычный приоритет: если программа или человек выставили другой, это их выбор */
        if unsafe { GetPriorityClass(h) } != NORMAL {
            unsafe { CloseHandle(h) };
            continue;
        }
        /* EcoQoS включим, только если прежнее состояние читается (Windows 11 22H2 и новее) */
        let mark = Mark { pid, born: born(h), since: now(), eco: read_eco(h) };
        let ancestors = ancestors(&procs, pid);
        picked.push(Held { mark, name: p.name.clone(), path: path_of(h), ancestors, handle: h as isize });
    }
    let mut skipped = false;
    if !picked.is_empty() {
        /* сначала запись на диск и сторож, потом изменения. Не вышло хоть что-то — никого не трогаем */
        let mut planned = marks(&state);
        planned.extend(picked.iter().map(|h| h.mark));
        if remember(&planned) && ensure_guard(&mut state, me) {
            for mut held in picked {
                let h = held.handle as *mut c_void;
                if unsafe { SetPriorityClass(h, BELOW_NORMAL) } == 0 {
                    unsafe { CloseHandle(h) };
                    continue;
                }
                held.mark.eco = held.mark.eco.filter(|previous| set_eco(h, throttled(*previous)));
                let short = held.name.trim_end_matches(".exe").to_string();
                if !names.contains(&short) {
                    names.push(short);
                }
                state.held.push(held);
            }
        } else {
            skipped = true;
            for held in picked {
                unsafe { CloseHandle(held.handle as *mut c_void) };
            }
        }
        /* в журнале остаётся только то, что действительно изменено */
        remember(&marks(&state));
    }
    if !state.held.is_empty() {
        state.until = Some(Instant::now() + HOLD);
        if !state.watching {
            state.watching = true;
            thread::spawn(watch);
        }
    }
    Plan { names, trim, skipped }
}

fn open(pid: u32) -> *mut c_void {
    unsafe { OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }
}

fn read_eco(h: *mut c_void) -> Option<Throttling> {
    let mut info = Throttling { version: 1, control: 0, state: 0 };
    let size = std::mem::size_of::<Throttling>() as u32;
    let ok = unsafe { GetProcessInformation(h, POWER_THROTTLING, &mut info as *mut _ as *mut c_void, size) };
    (ok != 0).then_some(info)
}

fn set_eco(h: *mut c_void, info: Throttling) -> bool {
    let size = std::mem::size_of::<Throttling>() as u32;
    unsafe { SetProcessInformation(h, POWER_THROTTLING, &info as *const _ as *const c_void, size) != 0 }
}

/* прежнее состояние плюс EcoQoS (бит 1 — скорость выполнения) */
fn throttled(previous: Throttling) -> Throttling {
    Throttling { version: 1, control: previous.control | 1, state: previous.state | 1 }
}

fn born(h: *mut c_void) -> u64 {
    let (mut created, mut exited, mut kernel, mut user) = (0u64, 0u64, 0u64, 0u64);
    unsafe { GetProcessTimes(h, &mut created, &mut exited, &mut kernel, &mut user) };
    created
}

fn now() -> u64 {
    let mut time = 0u64;
    unsafe { GetSystemTimeAsFileTime(&mut time) };
    time
}

fn path_of(h: *mut c_void) -> Option<String> {
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len) };
    (ok != 0).then(|| String::from_utf16_lossy(&buf[..len as usize]).to_lowercase())
}

fn process_path(pid: u32) -> Option<String> {
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if h.is_null() {
        return None;
    }
    let path = path_of(h);
    unsafe { CloseHandle(h) };
    path
}

/* Откатываем только своё: если кто-то успел поменять режим после нас, оставляем как есть.
   false — вернуть не удалось, запись нужно сохранить. */
fn restore_one(h: *mut c_void, eco: Option<Throttling>) -> bool {
    let mut code = 0u32;
    if unsafe { GetExitCodeProcess(h, &mut code) } != 0 && code != STILL_ACTIVE {
        return true; /* уже завершился, возвращать нечего */
    }
    let class = unsafe { GetPriorityClass(h) };
    let mut done = class != 0 && (class != BELOW_NORMAL || unsafe { SetPriorityClass(h, NORMAL) } != 0);
    if let Some(previous) = eco {
        if read_eco(h) == Some(throttled(previous)) {
            done &= set_eco(h, previous);
        }
    }
    done
}

/* тот ли это процесс, когда открыть его на изменение не вышло; если узнать нельзя, считаем, что тот */
fn same_process(mark: &Mark) -> bool {
    let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, mark.pid) };
    if h.is_null() {
        return unsafe { GetLastError() } != ERROR_INVALID_PARAMETER;
    }
    let same = born(h) == mark.born;
    unsafe { CloseHandle(h) };
    same
}

/* Возвращает режим процессам из списка и тем, что они успели запустить приглушёнными.
   Отдаёт то, что вернуть не удалось. */
fn restore(list_of: &[Mark]) -> Vec<Mark> {
    let mut failed = Vec::new();
    let mut parents: HashMap<u32, Mark> = HashMap::new();
    for &mark in list_of {
        let h = open(mark.pid);
        if h.is_null() {
            let gone = unsafe { GetLastError() } == ERROR_INVALID_PARAMETER;
            if !gone {
                if !same_process(&mark) {
                    continue;
                }
                failed.push(mark);
            }
            parents.insert(mark.pid, mark); /* дети могли остаться и у закрытого */
            continue;
        }
        if born(h) == mark.born {
            if !restore_one(h, mark.eco) {
                failed.push(mark);
            }
            parents.insert(mark.pid, mark);
        }
        unsafe { CloseHandle(h) };
    }
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::new());
    let procs = list(&sys);
    for &pid in procs.keys() {
        if parents.contains_key(&pid) {
            continue;
        }
        let chain = ancestors(&procs, pid);
        let Some(mark) = chain.iter().find_map(|a| parents.get(a)) else { continue };
        let h = open(pid);
        if h.is_null() {
            if unsafe { GetLastError() } != ERROR_INVALID_PARAMETER {
                failed.push(*mark); /* повторим через родителя */
            }
            continue;
        }
        let born = born(h);
        if born > mark.since && unsafe { GetPriorityClass(h) } == BELOW_NORMAL && !restore_one(h, mark.eco) {
            failed.push(Mark { pid, born, ..*mark });
        }
        unsafe { CloseHandle(h) };
    }
    failed
}

fn journal() -> PathBuf {
    crate::extras::data_dir().join("cpu-calm.json")
}

/* всё, что ещё предстоит вернуть */
fn marks(state: &State) -> Vec<Mark> {
    state.held.iter().map(|h| h.mark).chain(state.stuck.iter().copied()).collect()
}

/* true — на диске ровно этот список. При неудаче прежний журнал остаётся целым. */
fn remember(list_of: &[Mark]) -> bool {
    let file = journal();
    if list_of.is_empty() {
        return match std::fs::remove_file(file) {
            Ok(()) => true,
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
    }
    let rows: Vec<_> = list_of.iter().map(|m| (m.pid, m.born, m.since, m.eco.map(|e| (e.control, e.state)))).collect();
    let text = serde_json::json!(rows).to_string();
    /* у Nexora и сторожа свои временные файлы, чтобы не мешать друг другу */
    let temp = file.with_extension(format!("{}.tmp", std::process::id()));
    let _ = std::fs::create_dir_all(crate::extras::data_dir());
    /* пишем рядом и переименовываем, чтобы не остаться с обрезанным файлом;
       повторы — на случай, если файл на миг занял антивирус */
    let saved = std::fs::write(&temp, &text).is_ok()
        && (0..3).any(|attempt| {
            if attempt > 0 {
                thread::sleep(Duration::from_millis(50));
            }
            std::fs::rename(&temp, &file).is_ok()
        });
    if !saved {
        let _ = std::fs::remove_file(&temp);
        return false;
    }
    std::fs::read_to_string(&file).is_ok_and(|written| written == text)
}

fn recall() -> Vec<Mark> {
    type Row = (u32, u64, u64, Option<(u32, u32)>);
    let text = std::fs::read_to_string(journal()).unwrap_or_default();
    serde_json::from_str::<Vec<Row>>(&text)
        .unwrap_or_default()
        .into_iter()
        .map(|(pid, born, since, eco)| {
            let eco = eco.map(|(control, state)| Throttling { version: 1, control, state });
            Mark { pid, born, since, eco }
        })
        .collect()
}

/// Возвращает режим по записям на диске: после принудительного закрытия или сбоя.
/// Что вернуть не удалось, остаётся в файле до следующего запуска.
pub fn recover() {
    let mut state = STATE.lock().unwrap();
    let left = recall();
    if !left.is_empty() {
        state.stuck = restore(&left);
        remember(&marks(&state));
    }
}

fn spawn_self(mode: &str, parent: u32, out: Stdio) -> Option<Child> {
    let exe = std::env::current_exe().ok()?;
    Command::new(exe)
        .arg(mode)
        .arg(parent.to_string())
        .stdin(Stdio::null())
        .stdout(out)
        .stderr(Stdio::null())
        .spawn()
        .ok()
}

/* запускает сторожа и ждёт, пока он сам напишет, что следит; отдаёт его описатель */
fn start_guard(parent: u32) -> Option<isize> {
    let mut launcher = spawn_self(GUARD_LAUNCH, parent, Stdio::piped())?;
    let out = launcher.stdout.take()?;
    let (send, receive) = mpsc::channel();
    /* чтение в отдельном потоке, чтобы не зависнуть, если сторож молчит */
    thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(out).read_line(&mut line);
        let _ = send.send(line);
    });
    let line = receive.recv_timeout(Duration::from_secs(5)).ok()?;
    let _ = launcher.wait();
    let pid: u32 = line.trim().strip_prefix("ready ")?.parse().ok()?;
    let h = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    (!h.is_null()).then_some(h as isize)
}

/* сторож уже следит или только что подтвердил запуск */
fn ensure_guard(state: &mut State, parent: u32) -> bool {
    let h = state.guard as *mut c_void;
    if !h.is_null() {
        if state.watching && unsafe { WaitForSingleObject(h, 0) } == WAIT_TIMEOUT {
            return true;
        }
        unsafe { CloseHandle(h) };
    }
    state.guard = start_guard(parent).unwrap_or(0);
    state.guard != 0
}

/* ждёт, пока Nexora жива и есть что возвращать; если её не стало раньше — возвращает сам */
fn guard(parent: u32) {
    let h = unsafe { OpenProcess(SYNCHRONIZE, 0, parent) };
    if !h.is_null() {
        /* ответ для start_guard: сторож запущен и видит Nexora */
        let _ = writeln!(std::io::stdout(), "ready {}", std::process::id());
        while unsafe { WaitForSingleObject(h, 1000) } == WAIT_TIMEOUT {
            if !journal().exists() {
                unsafe { CloseHandle(h) };
                return;
            }
        }
        unsafe { CloseHandle(h) };
    }
    recover();
}

/// Вызывается в самом начале main(). true — это служебный запуск, окно открывать не нужно.
pub fn guard_mode() -> bool {
    let mut args = std::env::args().skip(1);
    let mode = args.next().unwrap_or_default();
    let Some(parent) = args.next().and_then(|a| a.parse::<u32>().ok()) else { return false };
    match mode.as_str() {
        /* посредник сразу выходит, и сторож не числится в дереве процессов Nexora */
        GUARD_LAUNCH => {
            let _ = spawn_self(GUARD, parent, Stdio::inherit());
        }
        GUARD => guard(parent),
        _ => return false,
    }
    true
}

/* возвращает режим подходящим процессам; описатели закрываем после обхода детей */
fn release_where(state: &mut State, done: impl Fn(&Held) -> bool) {
    let (gone, kept): (Vec<Held>, Vec<Held>) = std::mem::take(&mut state.held).into_iter().partition(|h| done(h));
    state.held = kept;
    if gone.is_empty() {
        return;
    }
    let failed = restore(&gone.iter().map(|h| h.mark).collect::<Vec<_>>());
    state.stuck.extend(failed);
    remember(&marks(state));
    for held in gone {
        unsafe { CloseHandle(held.handle as *mut c_void) };
    }
}

/* возвращает обычный режим программе, на которую переключились, а по истечении срока — всем */
fn watch() {
    loop {
        thread::sleep(Duration::from_millis(500));
        let front = foreground_pid();
        let front_path = process_path(front);
        let front_name = front_path.as_deref().and_then(|p| p.rsplit('\\').next());
        let mut state = STATE.lock().unwrap();
        let expired = state.until.is_none_or(|t| Instant::now() >= t);
        release_where(&mut state, |held| {
            expired
                || (front != 0 && (held.mark.pid == front || held.ancestors.contains(&front)))
                /* та же программа: у браузеров окно и тяжёлая вкладка — разные процессы */
                || match &held.path {
                    Some(path) => front_path.as_ref() == Some(path),
                    None => front_name == Some(held.name.as_str()),
                }
        });
        if state.held.is_empty() {
            state.watching = false;
            return;
        }
    }
}

/// Вернуть всё как было (при выходе из Nexora).
pub fn restore_all() {
    release_where(&mut STATE.lock().unwrap(), |_| true);
}
