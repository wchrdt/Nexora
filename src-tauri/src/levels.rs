//! Уровни и спектр системного звука (WASAPI loopback) прямо в Rust, без PowerShell.
use super::*;
use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::*;

pub(super) fn spawn(app: tauri::AppHandle, st: Arc<AppState>) {
    thread::spawn(move || {
        let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        loop {
            if !st.levels_on.load(Ordering::Relaxed) {
                info(&st, "выключен (levels_on=false)".into());
                thread::sleep(Duration::from_millis(300));
                continue;
            }
            if let Err(e) = unsafe { capture(&app, &st) } {
                info(&st, format!("ошибка захвата: {e}, ts={}", now_ms()));
                thread::sleep(Duration::from_secs(2));
            }
        }
    });
}

fn info(st: &AppState, s: String) {
    if let Ok(mut g) = st.levels_info.lock() {
        *g = s;
    }
}

unsafe fn device_id(d: &IMMDevice) -> String {
    let Ok(p) = d.GetId() else { return String::new() };
    let s = p.to_string().unwrap_or_default();
    CoTaskMemFree(Some(p.0 as *const _));
    s
}

/// Работает, пока включён захват и не сменилось устройство вывода.
unsafe fn capture(app: &tauri::AppHandle, st: &AppState) -> windows::core::Result<()> {
    let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
    let dev = en.GetDefaultAudioEndpoint(eRender, eConsole)?;
    let id = device_id(&dev);
    let meter: IAudioMeterInformation = dev.Activate(CLSCTX_ALL, None)?;
    let mut peaks = vec![0f32; meter.GetMeteringChannelCount()?.max(1) as usize];
    let client: IAudioClient = dev.Activate(CLSCTX_ALL, None)?;

    let fmt = client.GetMixFormat()?;
    let f = std::ptr::read_unaligned(fmt);
    let (tag, ch, bits) = ({ f.wFormatTag }, { f.nChannels } as usize, { f.wBitsPerSample } as usize);
    let sub = if tag == 0xFFFE {
        std::ptr::read_unaligned((fmt as *const u8).add(24) as *const u32)
    } else {
        tag as u32
    };
    let float = sub == 3 && bits == 32;
    let pcm16 = sub == 1 && bits == 16;
    let init = client.Initialize(AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, 10_000_000, 0, fmt, None);
    CoTaskMemFree(Some(fmt as *const _));
    init?;
    let cap: IAudioCaptureClient = client.GetService()?;
    client.Start()?;

    /* таблицы окна Блэкмана и поворотных множителей для 128 точек */
    let tau = std::f64::consts::TAU;
    let win: Vec<f64> = (0..128).map(|i| { let x = tau * i as f64 / 127.0; 0.42 - 0.5 * x.cos() + 0.08 * (2.0 * x).cos() }).collect();
    let rot: Vec<(f64, f64)> = (0..128).map(|i| (tau * i as f64 / 128.0).sin_cos()).collect();

    let mut ring = [0f32; 128];
    let mut rp = 0usize;
    let mut smooth = [0f64; 64];
    let mut last_packet = Instant::now();
    let mut last_check = Instant::now();
    let mut last_silent = false;

    while st.levels_on.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(if last_silent { 100 } else { 33 }));
        while cap.GetNextPacketSize()? > 0 {
            let mut data: *mut u8 = std::ptr::null_mut();
            let (mut frames, mut flags) = (0u32, 0u32);
            cap.GetBuffer(&mut data, &mut frames, &mut flags, None, None)?;
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null();
            for i in 0..frames as usize {
                let mut v = 0f32;
                if !silent {
                    for c in 0..ch {
                        let n = i * ch + c;
                        v += if float {
                            std::ptr::read_unaligned((data as *const f32).add(n))
                        } else if pcm16 {
                            std::ptr::read_unaligned((data as *const i16).add(n)) as f32 / 32768.0
                        } else {
                            0.0
                        };
                    }
                    v /= ch.max(1) as f32;
                }
                ring[rp] = v;
                rp = (rp + 1) & 127;
            }
            cap.ReleaseBuffer(frames)?;
            last_packet = Instant::now();
        }
        if last_packet.elapsed() > Duration::from_millis(180) {
            ring = [0.0; 128];
        }

        meter.GetChannelsPeakValues(&mut peaks)?;
        let l = peaks[0] as f64;
        let r = *peaks.get(1).unwrap_or(&peaks[0]) as f64;
        let silent = l < 0.002 && r < 0.002;

        /* раз в полсекунды: не сменилось ли устройство и не «застрял» ли захват */
        if last_check.elapsed() > Duration::from_millis(500) {
            last_check = Instant::now();
            if device_id(&en.GetDefaultAudioEndpoint(eRender, eConsole)?) != id {
                break;
            }
            if last_packet.elapsed() > Duration::from_millis(1200) && l.max(r) > 0.02 {
                break;
            }
            info(st, format!("работает (Rust): L {l:.3} R {r:.3}, ts={}", now_ms()));
        }

        /* тишина: шлём один раз и не считаем спектр */
        if silent && last_silent {
            continue;
        }
        last_silent = silent;

        let bins: Vec<u8> = (0..64)
            .map(|k| {
                let (mut re, mut im) = (0f64, 0f64);
                for t in 0..128 {
                    let x = ring[(rp + t) & 127] as f64 * win[t];
                    let (s, c) = rot[(k * t) & 127];
                    re += x * c;
                    im -= x * s;
                }
                smooth[k] = 0.72 * smooth[k] + 0.28 * (re * re + im * im).sqrt() / 64.0;
                let db = 20.0 * smooth[k].max(1e-12).log10();
                (255.0 * (db + 90.0) / 75.0).clamp(0.0, 255.0) as u8
            })
            .collect();
        if float || pcm16 {
            let _ = app.emit("audio:level", json!({ "l": l, "r": r, "f": bins }));
        } else {
            let _ = app.emit("audio:level", json!({ "l": l, "r": r }));
        }
    }
    let _ = client.Stop();
    Ok(())
}
