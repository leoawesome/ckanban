//! The owner's Mac does all speech recognition. No request owns the lifetime of a job.
mod download;
use bytes::Bytes;
use download::{Download, MODEL, PROGRAM};
use http_body_util::{BodyExt, Limited};
use hyper::{Method, Request, body::Incoming};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::Write,
    path::Path,
    process::Stdio,
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::{
    process::Command,
    sync::{OwnedSemaphorePermit, Semaphore, watch},
    task::spawn_blocking,
    time::timeout,
};

const MAX: usize = 44 + 300 * 32000;
const TIME_LIMIT: Duration = Duration::from_secs(30 * 60);
const FAILED: &str = "Couldn’t turn the recording into text. Please try again.";
type Reply = (u16, Value);
fn error(status: u16, code: &str, msg: &str) -> Reply {
    (status, json!({"error":msg,"code":code}))
}

struct Job {
    // Exactly one of a retry and the worker can take this upload's place.
    uploading: Mutex<Option<OwnedSemaphorePermit>>,
    state: Mutex<Value>,
    cancel: watch::Sender<bool>,
}
pub struct Speech {
    download: Arc<Download>,
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    slots: Arc<Semaphore>,
}

// A dropped connection must not leave a waiting job behind. Register before
// reading so DELETE can also cancel a phone upload that is still in flight.
struct Upload<'a> {
    speech: &'a Speech,
    id: &'a str,
    job: &'a Arc<Job>,
    accepted: bool,
}
impl Drop for Upload<'_> {
    fn drop(&mut self) {
        if !self.accepted {
            self.speech.forget(self.id, self.job);
        }
    }
}

impl Speech {
    pub async fn new(root: &Path) -> Arc<Self> {
        Arc::new(Self {
            download: Download::new(root).await,
            jobs: Mutex::default(),
            slots: Arc::new(Semaphore::new(5)),
        })
    }
    pub async fn answer(self: &Arc<Self>, req: Request<Incoming>) -> Reply {
        let path = req.uri().path();
        match (req.method(), path) {
            (&Method::GET, "/api/speech") => return (200, self.download.status()),
            (&Method::POST, "/api/speech/download") => return self.download.start().await,
            _ => {}
        }
        static UUID: LazyLock<regex::Regex> =
            LazyLock::new(|| regex::Regex::new("(?i)^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$").unwrap());
        let gone = || error(404, "gone", "The recording is gone. Please send it again.");
        let Some(id) = path.strip_prefix("/api/speech/text/").filter(|s| UUID.is_match(s)) else {
            return gone();
        };
        let id = id.to_ascii_lowercase();
        let job = self.jobs.lock().get(&id).cloned();
        match *req.method() {
            Method::GET => return job.map_or_else(gone, |j| (200, j.state.lock().clone())),
            Method::DELETE => {
                if let Some(j) = job {
                    j.cancel.send_replace(true);
                    j.cancel.closed().await;
                    self.forget(&id, &j);
                }
                return (204, Value::Null);
            }
            Method::PUT => {}
            _ => return gone(),
        }
        if let Some(j) = job {
            let state = j.state.lock();
            if state["state"] != "failed" && j.uploading.lock().is_none() {
                return (202, state.clone());
            }
        }
        if !self.download.ready() {
            return error(409, "notReady", "Download speech on your Mac first.");
        }
        let mut types = req.headers().get_all("content-type").iter();
        if !types
            .next()
            .and_then(|h| h.to_str().ok())
            .is_some_and(|s| s.split(';').next().unwrap().trim().eq_ignore_ascii_case("audio/wav"))
            || types.next().is_some()
        {
            return error(415, "sound", "Send a WAV recording.");
        }
        let long = || error(413, "tooLong", "Record up to five minutes.");
        if req
            .headers()
            .get("content-length")
            .and_then(|h| h.to_str().ok()?.parse::<u64>().ok())
            .is_some_and(|n| n > MAX as u64)
        {
            return long();
        }
        let state = json!({"state":"waiting"});
        let (cancel, mut stop) = watch::channel(false);
        let j = {
            let mut jobs = self.jobs.lock();
            let replaced = jobs.get(&id).and_then(|other| other.uploading.lock().take());
            let slot = if let Some(slot) = replaced {
                jobs[&id].cancel.send_replace(true);
                slot
            } else {
                if let Some(other) = jobs.get(&id) {
                    let current = other.state.lock();
                    if current["state"] != "failed" {
                        return (202, current.clone());
                    }
                }
                let Ok(slot) = self.slots.clone().try_acquire_owned() else {
                    return error(429, "busy", "Your Mac is busy with other recordings. Try again soon.");
                };
                slot
            };
            let j = Arc::new(Job {
                uploading: Mutex::new(Some(slot)),
                state: Mutex::new(state.clone()),
                cancel,
            });
            jobs.insert(id.clone(), j.clone());
            j
        };
        let mut pending = Upload {
            accepted: false,
            speech: self,
            id: &id,
            job: &j,
        };
        let sound = || error(400, "sound", "The recording is empty or damaged. Please record again.");
        let limit = Duration::from_secs(if self.download.test { 1 } else { 120 });
        let data = tokio::select! {
            _ = stop.changed() => return gone(),
            _ = tokio::time::sleep(limit) => return error(408, "uploadTimeout", "The recording took too long to upload. Try again."),
            result = Limited::new(req.into_body(), MAX).collect() => match result {
                Ok(b) => b.to_bytes(),
                Err(e) if e.is::<http_body_util::LengthLimitError>() => return long(),
                Err(_) => return sound()
            }
        };
        if !wav(&data) {
            return sound();
        }
        // From here the worker owns the job, even if the response is lost.
        let Some(slot) = j.uploading.lock().take() else {
            return gone();
        };
        pending.accepted = true;
        drop(pending);
        let this = self.clone();
        tokio::spawn(async move {
            let Ok(turn) = (tokio::select! {
                _ = stop.changed() => return,
                permit = this.download.worker.acquire() => permit,
            }) else {
                return;
            };
            *j.state.lock() = json!({"state":"working"});
            let result = if this.download.files_intact().await {
                transcribe(&this.download.dir, data, &mut stop, TIME_LIMIT).await
            } else {
                Err("Please download speech again.")
            };
            drop(turn);
            drop(slot);
            *j.state.lock() = match result {
                Ok(text) => json!({"state":"done","text":text}),
                Err(error) => json!({"state":"failed","error":error}),
            };
            drop(stop);
            let weak = Arc::downgrade(&j);
            drop(j);
            tokio::time::sleep(Duration::from_secs(600)).await;
            if let Some(j) = weak.upgrade() {
                this.forget(&id, &j);
            }
        });
        (202, state)
    }
    fn forget(&self, id: &str, j: &Arc<Job>) {
        let mut jobs = self.jobs.lock();
        if jobs.get(id).is_some_and(|other| Arc::ptr_eq(other, j)) {
            jobs.remove(id);
        }
    }
}

// The page writes canonical 44-byte PCM headers. No extra chunks or trailing data.
fn wav(b: &[u8]) -> bool {
    if !(46..=MAX).contains(&b.len()) || !b.len().is_multiple_of(2) {
        return false;
    }
    let u16_at = |i: usize| u16::from_le_bytes(b[i..i + 2].try_into().unwrap());
    let u32_at = |i: usize| u32::from_le_bytes(b[i..i + 4].try_into().unwrap());
    &b[..4] == b"RIFF"
        && u32_at(4) == (b.len() - 8) as u32
        && &b[8..16] == b"WAVEfmt "
        && u32_at(16) == 16
        && u16_at(20) == 1
        && u16_at(22) == 1
        && u32_at(24) == 16000
        && u32_at(28) == 32000
        && u16_at(32) == 2
        && u16_at(34) == 16
        && &b[36..40] == b"data"
        && u32_at(40) == (b.len() - 44) as u32
}

// One second of quiet synthetic sound. Digital silence would skip the program.
async fn warm_up(dir: &Path, limit: Duration) {
    let mut sound = b"RIFF\0\0\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80>\0\0\0}\0\0\x02\0\x10\0data\0\0\0\0".to_vec();
    sound[4..8].copy_from_slice(&32_036u32.to_le_bytes());
    sound[40..44].copy_from_slice(&32_000u32.to_le_bytes());
    sound.resize(32_044, 0);
    sound[44] = 1;
    debug_assert!(wav(&sound));
    let (_sender, mut stop) = watch::channel(false);
    let _ = transcribe(dir, sound.into(), &mut stop, limit).await;
}

async fn transcribe(dir: &Path, data: Bytes, stop: &mut watch::Receiver<bool>, limit: Duration) -> Result<String, &'static str> {
    let folder = dir.to_owned();
    let recording = spawn_blocking(move || -> std::io::Result<_> {
        // Whisper sometimes invents words even for digital silence. Check
        // the samples, never discard real words based on the transcript.
        if data[44..].iter().all(|&byte| byte == 0) {
            return Ok(None);
        }
        let mut f = tempfile::Builder::new().prefix("recording-").suffix(".wav").tempfile_in(folder)?;
        f.write_all(&data)?;
        Ok(Some(f.into_temp_path()))
    })
    .await
    .map_err(|_| FAILED)?
    .map_err(|_| FAILED)?;
    let Some(recording) = recording else { return Ok(String::new()) };
    let result = run(dir, &recording, stop, limit).await;
    spawn_blocking(move || recording.close())
        .await
        .map_err(|_| FAILED)?
        .map_err(|_| FAILED)?;
    result
}

async fn run(dir: &Path, recording: &Path, stop: &mut watch::Receiver<bool>, limit: Duration) -> Result<String, &'static str> {
    if *stop.borrow() {
        return Err(FAILED);
    }
    let mut child = Command::new(dir.join(PROGRAM))
        .current_dir(dir)
        .arg("-m")
        .arg(dir.join(MODEL))
        .args(["-l", "auto", "-nt", "-f"])
        .arg(recording)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| FAILED)?;
    let stdout = child.stdout.take().unwrap();
    let mut output = Vec::new();
    let read = async {
        use tokio::io::AsyncReadExt;
        // Even a malfunctioning program cannot fill memory with its output.
        let max = 1024 * 1024;
        stdout.take(max + 1).read_to_end(&mut output).await?;
        if output.len() as u64 > max {
            child.kill().await?;
            return Err(std::io::Error::other("too much output"));
        }
        child.wait().await
    };
    tokio::select! {
        _ = stop.changed() => {
            let _ = child.kill().await;
            Err(FAILED)
        },
        result = timeout(limit, read) => match result {
            Err(_) => {
                let _ = child.kill().await;
                Err("Your Mac took too long. Try a shorter recording.")
            },
            Ok(Ok(status)) if status.success() => Ok(clean(&String::from_utf8_lossy(&output))),
            _ => Err(FAILED)
        }
    }
}

fn clean(s: &str) -> String {
    static MARKER: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"\[[^\]\n]{1,80}\]|<\|[^|]+\|>|\((?i:music|silence|applause|laughter)\)").unwrap());
    MARKER.replace_all(s, "").split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests;
