//! Ввод от собеседника (только после разрешения в «Хаб»). F12 у хозяина отключает.
use std::sync::atomic::{AtomicU32, Ordering::SeqCst};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

/// Номер активной сессии управления, 0 = управление не разрешено.
static SESSION: AtomicU32 = AtomicU32::new(0);
static NEXT: AtomicU32 = AtomicU32::new(0);
/// Последний сигнал от управляющего (только для новых версий).
static BEAT: Mutex<Option<Instant>> = Mutex::new(None);

#[repr(C)] #[derive(Clone, Copy)] struct Mouse { dx: i32, dy: i32, data: i32, flags: u32, time: u32, extra: usize }
#[repr(C)] #[derive(Clone, Copy)] struct Key { vk: u16, scan: u16, flags: u32, time: u32, extra: usize }
#[repr(C)] union Data { m: Mouse, k: Key }
#[repr(C)] struct Input { kind: u32, data: Data }

#[link(name = "user32")]
extern "system" {
    fn SendInput(n: u32, input: *const Input, size: i32) -> u32;
    fn GetAsyncKeyState(vk: i32) -> i16;
}

/// Что сейчас зажато: (0 мышь, 1 клавиша VK, 2 скан-код; код) — чтобы отпустить при отключении.
static HELD: Mutex<Vec<(u8, i32)>> = Mutex::new(Vec::new());

fn push(input: Input) {
    unsafe { SendInput(1, &input, std::mem::size_of::<Input>() as i32) };
}

fn mouse(dx: i32, dy: i32, data: i32, flags: u32) {
    push(Input { kind: 0, data: Data { m: Mouse { dx, dy, data, flags, time: 0, extra: 0 } } });
}

fn press(device: u8, code: i32, down: bool) {
    let up = if down { 0 } else { 2 };
    match device {
        0 => {
            let (d, u, data) = match code {
                0 => (2, 4, 0), 1 => (0x20, 0x40, 0), 2 => (8, 0x10, 0),
                3 => (0x80, 0x100, 1), 4 => (0x80, 0x100, 2), _ => return,
            };
            mouse(0, 0, data, if down { d } else { u });
        }
        1 => {
            let ext = if (33..=46).contains(&code) { 1 } else { 0 };
            push(Input { kind: 1, data: Data { k: Key { vk: code as u16, scan: 0, flags: ext | up, time: 0, extra: 0 } } });
        }
        _ => {
            /* скан-код: так клавиши видят игры, раскладка не важна */
            let flags = 8 | up | if code & 0x100 != 0 { 1 } else { 0 };
            push(Input { kind: 1, data: Data { k: Key { vk: 0, scan: (code & 0xFF) as u16, flags, time: 0, extra: 0 } } });
        }
    }
}

fn release_held() {
    for (device, code) in HELD.lock().unwrap_or_else(|e| e.into_inner()).drain(..) {
        press(device, code, false);
    }
}

/// Вызывается у хозяина в момент разрешения. Сторож: F12 отключает, даже если ввод не идёт;
/// при обрыве связи зажатые клавиши отпускаются.
#[tauri::command]
pub fn remote_arm(app: AppHandle, heartbeat: bool) {
    /* если управляющий умеет слать пульс, тишина считается с момента разрешения */
    *BEAT.lock().unwrap_or_else(|e| e.into_inner()) = heartbeat.then(Instant::now);
    let id = NEXT.fetch_add(1, SeqCst) + 1;
    SESSION.store(id, SeqCst);
    std::thread::spawn(move || {
        while SESSION.load(SeqCst) == id {
            if unsafe { GetAsyncKeyState(0x7B) } < 0 {
                remote_release();
                let _ = app.emit("remote-stop", ());
                break;
            }
            let silence = BEAT.lock().unwrap_or_else(|e| e.into_inner()).map(|t| t.elapsed()).unwrap_or_default();
            /* связи нет долго: разрешение отзывается, нужно спрашивать заново */
            if silence > Duration::from_secs(10) {
                remote_release();
                let _ = app.emit("remote-stop", ());
                break;
            }
            if silence > Duration::from_millis(1500) {
                release_held();
            }
            std::thread::sleep(Duration::from_millis(30));
        }
    });
}

#[tauri::command]
pub fn remote_release() {
    SESSION.store(0, SeqCst);
    release_held();
}

/// kind: 0 мышь (абс.), 1/2 кнопка, 3 колесо, 4/5 клавиша VK, 6/7 скан-код,
/// 8 относительное движение, 9/10 кнопка и 11 колесо без перемещения курсора, 12 пульс.
#[tauri::command]
pub fn remote_input(kind: u8, x: f64, y: f64, code: i32) -> bool {
    if SESSION.load(SeqCst) == 0 {
        return false;
    }
    /* только пульс: он идёт по тому же надёжному каналу, что и отпускания клавиш */
    if kind == 12 {
        *BEAT.lock().unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
    }
    if kind <= 3 {
        let abs = |v: f64| (v.clamp(0.0, 1.0) * 65535.0) as i32;
        mouse(abs(x), abs(y), 0, 0x8001);
    }
    match kind {
        1 | 2 | 4..=7 | 9 | 10 => {
            let device = match kind { 4 | 5 => 1, 6 | 7 => 2, _ => 0 };
            /* F12 остаётся только у хозяина */
            if (device == 1 && (code == 0x7B || !(8..=222).contains(&code)))
                || (device == 2 && (code == 0x58 || !(1..=0x15D).contains(&code)))
            {
                return true;
            }
            let down = matches!(kind, 1 | 4 | 6 | 9);
            press(device, code, down);
            let mut held = HELD.lock().unwrap_or_else(|e| e.into_inner());
            held.retain(|h| *h != (device, code));
            if down {
                held.push((device, code));
            }
        }
        3 | 11 => mouse(0, 0, code.clamp(-120, 120), 0x800),
        8 => mouse(x.clamp(-2000.0, 2000.0) as i32, y.clamp(-2000.0, 2000.0) as i32, 0, 1),
        _ => {}
    }
    true
}
