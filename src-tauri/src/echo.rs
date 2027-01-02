//! Эхо: текстовый чат на Rust. Сквозное шифрование кодом комнаты, доставка через MQTT поверх TLS.
use chacha20poly1305::aead::{Aead, AeadCore, KeyInit, OsRng, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use rumqttc::{AsyncClient, Event, MqttOptions, Packet, QoS, Transport};
use std::{future::Future, time::Duration};

const BROKER: &str = "broker.emqx.io";
const MAX: usize = 1_000_000;

pub struct Session {
    client: AsyncClient,
    topic: String,
    cipher: ChaCha20Poly1305,
    store: ChaCha20Poly1305,
}

/// Argon2id: подбор кода комнаты по перехваченным данным дорогой.
fn derive(code: &str) -> [u8; 80] {
    let mut k = [0; 80];
    argon2::Argon2::default()
        .hash_password_into(code.as_bytes(), b"nexora-echo-v2", &mut k)
        .expect("argon2");
    k
}

fn seal(c: &ChaCha20Poly1305, aad: &[u8], text: &str) -> Option<Vec<u8>> {
    let nonce = ChaCha20Poly1305::generate_nonce(&mut OsRng);
    let mut data = nonce.to_vec();
    data.extend(c.encrypt(&nonce, Payload { msg: text.as_bytes(), aad }).ok()?);
    Some(data)
}

fn unseal(c: &ChaCha20Poly1305, aad: &[u8], data: &[u8]) -> Option<String> {
    if data.len() < 12 {
        return None;
    }
    let (nonce, body) = data.split_at(12);
    let plain = c.decrypt(Nonce::from_slice(nonce), Payload { msg: body, aad }).ok()?;
    String::from_utf8(plain).ok()
}

impl Session {
    pub fn send(&self, text: &str) -> bool {
        seal(&self.cipher, self.topic.as_bytes(), text).is_some_and(|data| {
            data.len() < MAX - 200
                && self.client.try_publish(&self.topic, QoS::AtLeastOnce, false, data).is_ok()
        })
    }
}

/// События: None = подключились, Some("") = связь потеряна, Some(текст) = сообщение.
pub fn connect(
    code: &str,
    on: impl Fn(Option<String>) + Send + 'static,
) -> (Session, impl Future<Output = ()> + Send + 'static) {
    let k = derive(code);
    let hex: String = k[32..48].iter().map(|b| format!("{b:02x}")).collect();
    let topic = format!("nexora-echo/{hex}");
    let cipher = ChaCha20Poly1305::new_from_slice(&k[..32]).expect("key");
    let store = ChaCha20Poly1305::new_from_slice(&k[48..]).expect("key");
    let id: String = ChaCha20Poly1305::generate_nonce(&mut OsRng).iter().map(|b| format!("{b:02x}")).collect();
    let mut opts = MqttOptions::new(format!("nx{}", &id[..20]), BROKER, 8883);
    opts.set_transport(Transport::tls_with_default_config());
    opts.set_keep_alive(Duration::from_secs(20));
    opts.set_max_packet_size(MAX, MAX);
    let (client, mut events) = AsyncClient::new(opts, 32);
    let session = Session { client: client.clone(), topic: topic.clone(), cipher: cipher.clone(), store };
    let run = async move {
        let mut down = false;
        loop {
            match events.poll().await {
                Ok(Event::Incoming(Packet::ConnAck(_))) => {
                    down = false;
                    let _ = client.try_subscribe(&topic, QoS::AtLeastOnce);
                }
                Ok(Event::Incoming(Packet::SubAck(_))) => on(None),
                Ok(Event::Incoming(Packet::Publish(p))) => {
                    if let Some(text) = unseal(&cipher, topic.as_bytes(), &p.payload) {
                        on(Some(text));
                    }
                }
                Err(_) => {
                    if !down {
                        on(Some(String::new()));
                    }
                    down = true;
                    tokio::time::sleep(Duration::from_secs(3)).await;
                }
                _ => {}
            }
        }
    };
    (session, run)
}

// tauri
use std::sync::Mutex;
use std::path::PathBuf;
use tauri::{async_runtime::JoinHandle, AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct Echo(Mutex<Option<(Session, JoinHandle<()>)>>);

impl Echo {
    fn swap(&self, next: Option<(Session, JoinHandle<()>)>) {
        let mut cur = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, task)) = std::mem::replace(&mut *cur, next) {
            task.abort();
        }
    }
}

/// Код комнаты лежит в хранилище учётных данных Windows, а не в файлах WebView.
fn saved_room() -> keyring::Result<keyring::Entry> {
    keyring::Entry::new("Nexora", "echo-room")
}

fn history(app: &AppHandle, s: &Session) -> Option<PathBuf> {
    Some(app.path().app_data_dir().ok()?.join(format!("{}.echo", &s.topic[12..])))
}

#[tauri::command]
pub async fn echo_join(app: AppHandle, state: State<'_, Echo>, code: String) -> Result<Option<String>, ()> {
    let _ = saved_room().and_then(|e| e.set_password(&code));
    let emit = app.clone();
    let (session, run) = connect(&code, move |m| {
        let _ = emit.emit("echo", m);
    });
    let old = history(&app, &session)
        .and_then(|f| std::fs::read(f).ok())
        .and_then(|d| unseal(&session.store, b"history", &d));
    state.swap(Some((session, tauri::async_runtime::spawn(run))));
    Ok(old)
}

#[tauri::command]
pub fn echo_save(app: AppHandle, state: State<'_, Echo>, text: String) -> bool {
    let cur = state.0.lock().unwrap_or_else(|e| e.into_inner());
    let Some((s, _)) = cur.as_ref() else { return false };
    let (Some(file), Some(data)) = (history(&app, s), seal(&s.store, b"history", &text)) else { return false };
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, data).and_then(|_| std::fs::rename(&tmp, &file)).is_ok()
}

#[tauri::command]
pub fn echo_last() -> Option<String> {
    saved_room().ok()?.get_password().ok()
}

#[tauri::command]
pub fn echo_forget() {
    let _ = saved_room().and_then(|e| e.delete_credential());
}

#[tauri::command]
pub fn echo_leave(state: State<'_, Echo>) {
    state.swap(None);
}

#[tauri::command]
pub fn echo_send(state: State<'_, Echo>, text: String) -> bool {
    let cur = state.0.lock().unwrap_or_else(|e| e.into_inner());
    cur.as_ref().is_some_and(|(s, _)| s.send(&text))
}
