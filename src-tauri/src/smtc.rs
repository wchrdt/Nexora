//! Информация о треке и управление им через системные медиа-сессии Windows, без PowerShell.
//! Команды и ответы те же, что были у media.ps1: "state", "ctl playpause|next|prev", "seek <сек>".
use serde_json::json;
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use windows::Media::Control::{
    GlobalSystemMediaTransportControlsSession as Session,
    GlobalSystemMediaTransportControlsSessionManager as Manager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as Status,
};
use windows::Storage::Streams::{DataReader, IRandomAccessStreamReference};

type Job = (String, mpsc::Sender<String>);

pub(super) struct MediaWorker(Mutex<Option<mpsc::Sender<Job>>>);

impl MediaWorker {
    pub(super) fn new() -> Self {
        MediaWorker(Mutex::new(None))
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
            *g = None; /* поток завис или умер: в следующий раз будет новый */
        }
        res
    }
}

#[derive(Default)]
struct Cover {
    key: String,
    done: bool,
    tries: u32,
}

fn start() -> mpsc::Sender<Job> {
    let (tx, rx) = mpsc::channel::<Job>();
    thread::spawn(move || {
        let mut cover = Cover::default();
        while let Ok((cmd, back)) = rx.recv() {
            let _ = back.send(handle(&cmd, &mut cover));
        }
    });
    tx
}

/// Сначала то, что реально играет, иначе «текущая» сессия Windows.
fn current() -> windows::core::Result<Session> {
    let mgr = Manager::RequestAsync()?.join()?;
    for s in mgr.GetSessions()? {
        if s.GetPlaybackInfo().and_then(|p| p.PlaybackStatus()).ok() == Some(Status::Playing) {
            return Ok(s);
        }
    }
    mgr.GetCurrentSession()
}

fn handle(cmd: &str, cover: &mut Cover) -> String {
    let mut p = cmd.split_whitespace();
    let (op, arg) = (p.next().unwrap_or(""), p.next().unwrap_or(""));
    match op {
        "ctl" => {
            let ok = current().and_then(|s| match arg {
                "playpause" => s.TryTogglePlayPauseAsync()?.join(),
                "next" => s.TrySkipNextAsync()?.join(),
                "prev" => s.TrySkipPreviousAsync()?.join(),
                _ => Ok(false),
            });
            format!("ctl {}", ok.unwrap_or(false) as u8)
        }
        "seek" => {
            let ok = arg.parse::<f64>().ok().and_then(|sec| {
                current().and_then(|s| s.TryChangePlaybackPositionAsync((sec * 1e7) as i64)?.join()).ok()
            });
            format!("seek {}", ok.unwrap_or(false) as u8)
        }
        _ => state(cover).unwrap_or_else(|_| "{}".into()),
    }
}

fn state(cover: &mut Cover) -> windows::core::Result<String> {
    let s = current()?;
    let props = s.TryGetMediaPropertiesAsync()?.join()?;
    let pb = s.GetPlaybackInfo()?;
    let tl = s.GetTimelineProperties()?;
    let status = pb.PlaybackStatus()?;
    let dur = (tl.EndTime()?.Duration - tl.StartTime()?.Duration) as f64 / 1e7;
    let mut pos = tl.Position()?.Duration as f64 / 1e7;
    if status == Status::Playing {
        /* время Windows: интервалы по 100 нс с 1601 года */
        let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| (d.as_nanos() / 100) as i64).unwrap_or(0) + 116_444_736_000_000_000;
        let updated = tl.LastUpdatedTime()?.UniversalTime;
        if updated > 0 {
            pos += (now - updated).max(0) as f64 / 1e7;
        }
    }
    if dur > 0.0 {
        pos = pos.min(dur);
    }
    let source = s.SourceAppUserModelId()?.to_string();
    let title = props.Title()?.to_string();
    let artist = props.Artist()?.to_string();
    let key = format!("{source}|{title}|{artist}");
    if key != cover.key {
        *cover = Cover { key: key.clone(), ..Default::default() };
    }
    let (mut thumb, mut kind) = (String::new(), String::new());
    if !cover.done && cover.tries < 40 {
        cover.tries += 1;
        if let Ok((bytes, ct)) = props.Thumbnail().and_then(|r| read(&r)) {
            if !bytes.is_empty() {
                thumb = base64(&bytes);
                kind = ct;
                cover.done = true;
            }
        }
    }
    let status = match status {
        Status::Playing => "Playing",
        Status::Paused => "Paused",
        _ => "Stopped",
    };
    Ok(json!({
        "source": source, "title": title, "artist": artist,
        "album": props.AlbumTitle()?.to_string(), "status": status,
        "position": (pos.max(0.0) * 100.0).round() / 100.0,
        "duration": (dur * 100.0).round() / 100.0,
        "canSeek": pb.Controls()?.IsPlaybackPositionEnabled()?,
        "thumbKey": key, "thumb": thumb, "thumbType": kind
    })
    .to_string())
}

fn read(r: &IRandomAccessStreamReference) -> windows::core::Result<(Vec<u8>, String)> {
    let st = r.OpenReadAsync()?.join()?;
    let size = st.Size()?;
    if size == 0 || size >= 8_000_000 {
        return Ok((Vec::new(), String::new()));
    }
    let reader = DataReader::CreateDataReader(&st.GetInputStreamAt(0)?)?;
    reader.LoadAsync(size as u32)?.join()?;
    let mut buf = vec![0u8; size as usize];
    reader.ReadBytes(&mut buf)?;
    Ok((buf, st.ContentType()?.to_string()))
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}
