//! Only the two pinned files ever become usable. A partial download is untrusted,
//! including one left by a previous process.
use super::Reply;
use parking_lot::Mutex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{fs, io::AsyncWriteExt, sync::Semaphore, task::spawn_blocking};

pub(super) const PROGRAM: &str = "whisper-cli";
pub(super) const MODEL: &str = "ggml-large-v3-turbo-q5_0.bin";
const SAVE: &str = "Couldn’t save the speech files. Check the free space on your Mac and try again.";
const NETWORK: &str = "The download stopped. Check your connection and try again to continue.";
const BAD: &str = "A speech file didn’t match. Please download it again.";

struct Asset {
    name: &'static str,
    url: String,
    size: u64,
    sha: &'static str,
}

fn assets(test: Option<u16>) -> [Asset; 2] {
    // Outside-in tests can only run this exact stand-in, in a separate folder.
    if let Some(port) = test {
        let base = format!("http://127.0.0.1:{port}");
        return [
            Asset {
                name: PROGRAM,
                url: format!("{base}/cli"),
                size: 450,
                sha: "2907f828c5d3ceb96673e02f9ee345502d6b22fb98bedcd7b5b67f7e8e01a7f0",
            },
            Asset {
                name: MODEL,
                url: format!("{base}/model"),
                size: 10,
                sha: "ccdbfb9993be88c536b0b7cd2abe60eda83c7ce1ad530c6a2ada81510ff1548c",
            },
        ];
    }
    let (arch, size, sha) = if cfg!(target_arch = "aarch64") {
        ("arm64", 8_159_536, "b8dc538787edb957cb36bd1f96e2d074e53f12ee6dc701a372deb2b6f00219b6")
    } else {
        ("x64", 2_844_944, "c43c0cc13b65af3e420cae5dc44907e21d4e35a3ee6d1adda2c76b023d966552")
    };
    [
        Asset {
            name: PROGRAM,
            url: format!("https://github.com/leoawesome/ckanban/releases/download/speech-1.9.6/whisper-cli-darwin-{arch}"),
            size,
            sha,
        },
        Asset {
            name: MODEL,
            url: format!("https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/{MODEL}"),
            size: 574_041_195,
            sha: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        },
    ]
}

struct Progress {
    state: &'static str,
    bytes: u64,
    error: Option<&'static str>,
}
pub(super) struct Download {
    pub dir: PathBuf,
    files: [Asset; 2],
    total: u64,
    pub(super) test: bool,
    progress: Mutex<Progress>,
    pub(super) worker: Semaphore,
}

impl Download {
    pub async fn new(root: &Path) -> Arc<Self> {
        let test = std::env::var("CKANBAN_SPEECH_TEST_PORT").ok().and_then(|s| s.parse().ok());
        let supported = test.is_some() || cfg!(all(target_os = "macos", any(target_arch = "aarch64", target_arch = "x86_64")));
        let files = assets(test);
        let dir = root.join(if test.is_some() { "speech-test" } else { "speech" });
        let progress = Mutex::new(if supported {
            Progress {
                state: "missing",
                bytes: 0,
                error: None,
            }
        } else {
            Progress {
                state: "unsupported",
                bytes: 0,
                error: Some("Speech needs a Mac."),
            }
        });
        let d = Arc::new(Self {
            dir,
            total: files.iter().map(|a| a.size).sum(),
            files,
            test: test.is_some(),
            progress,
            worker: Semaphore::new(1),
        });
        if supported {
            if let Ok(mut entries) = fs::read_dir(&d.dir).await {
                while let Ok(Some(e)) = entries.next_entry().await {
                    let name = e.file_name();
                    let name = name.to_string_lossy();
                    if name.starts_with("recording-") && name.ends_with(".wav") {
                        let _ = fs::remove_file(e.path()).await;
                    }
                }
            }
            let mut bytes = 0;
            let mut installed = false;
            for a in &d.files {
                let n = len(&d.dir.join(a.name)).await;
                installed |= n > 0;
                bytes += n.max(len(&d.part(a)).await).min(a.size);
            }
            d.progress.lock().bytes = bytes;
            if installed {
                d.progress.lock().state = "checking";
                d.launch(false);
            }
        }
        d
    }
    fn part(&self, a: &Asset) -> PathBuf {
        self.dir.join(format!("{}.part", a.name))
    }
    pub fn ready(&self) -> bool {
        self.progress.lock().state == "ready"
    }
    pub fn status(&self) -> Value {
        let p = self.progress.lock();
        let mut v = json!({"state":p.state,"bytes":p.bytes,"total":self.total});
        if let Some(e) = p.error {
            v["error"] = json!(e);
        }
        v
    }
    pub async fn start(self: &Arc<Self>) -> Reply {
        let initial = {
            let p = self.progress.lock();
            match p.state {
                "unsupported" => return super::error(409, "unsupported", "Speech needs a Mac."),
                "failed" | "missing" => Some(self.total - p.bytes),
                _ => None,
            }
        };
        if let Some(needed) = initial {
            let root = self.dir.parent().unwrap().to_owned();
            let free = spawn_blocking(move || ckanban_board::tickets::files::disk_free(&root))
                .await
                .ok()
                .flatten();
            if let Some(reply) = free.and_then(|n| disk_error(n, needed)) {
                return reply;
            }
            let mut p = self.progress.lock();
            if matches!(p.state, "missing" | "failed") {
                p.state = "downloading";
                p.error = None;
                self.launch(true);
            }
        }
        (202, self.status())
    }
    fn launch(self: &Arc<Self>, fetch: bool) {
        let d = self.clone();
        tokio::spawn(async move {
            match d.install(fetch).await {
                Ok(false) => d.progress.lock().state = "missing",
                Err(e) => {
                    let mut p = d.progress.lock();
                    p.error = Some(e);
                    p.state = "failed";
                }
                Ok(true) => {
                    // Reserve the same worker as real recordings before admitting any.
                    // At startup the verified installation is usable immediately.
                    let Ok(_turn) = d.worker.acquire().await else { return };
                    if !fetch {
                        d.progress.lock().state = "ready";
                    }
                    if d.check_files().await {
                        super::warm_up(&d.dir, Duration::from_secs(if d.test { 1 } else { 120 })).await;
                        d.progress.lock().state = "ready";
                    }
                }
            }
        });
    }
    async fn install(&self, fetch: bool) -> Result<bool, &'static str> {
        fs::create_dir_all(&self.dir).await.map_err(|_| SAVE)?;
        let mut bytes = 0;
        for a in &self.files {
            let path = self.dir.join(a.name);
            let part = self.part(a);
            if fs::try_exists(&path).await.map_err(|_| SAVE)? {
                self.verify(a, &path, bytes).await?;
            } else {
                let mut n = len(&part).await;
                if n > a.size {
                    fs::remove_file(&part).await.map_err(|_| SAVE)?;
                    n = 0;
                }
                if n < a.size {
                    if !fetch {
                        bytes += n;
                        continue;
                    }
                    self.receive(a, &part, n, bytes).await?;
                }
                self.verify(a, &part, bytes).await?;
                fs::rename(&part, &path).await.map_err(|_| SAVE)?;
            }
            bytes += a.size;
        }
        self.progress.lock().bytes = bytes;
        Ok(bytes == self.total)
    }
    // Recheck immediately before execution too. The data folder is writable by
    // the owner, and an installed binary might have changed since startup.
    pub async fn files_intact(&self) -> bool {
        self.ready() && self.check_files().await
    }
    async fn check_files(&self) -> bool {
        for a in &self.files {
            let path = self.dir.join(a.name);
            let intact = if a.name == PROGRAM {
                matches!(digest(&path, a.size).await, Ok((n, h)) if n == a.size && h == a.sha)
            } else {
                // Avoid hashing the entire model for every message.
                fs::symlink_metadata(&path).await.is_ok_and(|m| m.is_file() && m.len() == a.size)
            };
            if !intact {
                let _ = fs::remove_file(path).await;
                *self.progress.lock() = Progress {
                    state: "failed",
                    bytes: self.total - a.size,
                    error: Some(BAD),
                };
                return false;
            }
        }
        true
    }
    async fn verify(&self, a: &Asset, path: &Path, base: u64) -> Result<(), &'static str> {
        *self.progress.lock() = Progress {
            state: "checking",
            bytes: base + a.size,
            error: None,
        };
        let (size, hash) = digest(path, a.size).await?;
        if size != a.size || hash != a.sha {
            fs::remove_file(path).await.map_err(|_| SAVE)?;
            self.progress.lock().bytes = base;
            return Err(BAD);
        }
        if a.name == PROGRAM {
            fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(|_| SAVE)?;
        }
        Ok(())
    }
    async fn receive(&self, a: &Asset, path: &Path, mut n: u64, base: u64) -> Result<(), &'static str> {
        *self.progress.lock() = Progress {
            state: "downloading",
            bytes: base + n,
            error: None,
        };
        let http = reqwest::Client::builder()
            .https_only(!self.test)
            .read_timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| NETWORK)?;
        let mut request = http.get(&a.url);
        if n != 0 {
            request = request.header("Range", format!("bytes={n}-"));
        }
        let mut response = request.send().await.map_err(|_| NETWORK)?;
        match response.status().as_u16() {
            200 => n = 0,
            206 if response.headers().get("content-range").and_then(|v| v.to_str().ok())
                == Some(&format!("bytes {n}-{}/{}", a.size - 1, a.size)) => {}
            _ => return Err(NETWORK),
        }
        let mut file = fs::OpenOptions::new()
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .write(true)
            .append(n != 0)
            .truncate(n == 0)
            .open(path)
            .await
            .map_err(|_| SAVE)?;
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            n += chunk.len() as u64;
            if n > a.size {
                fs::remove_file(path).await.map_err(|_| SAVE)?;
                self.progress.lock().bytes = base;
                return Err(BAD);
            }
            file.write_all(&chunk).await.map_err(|_| SAVE)?;
            self.progress.lock().bytes = base + n;
        }
        file.flush().await.map_err(|_| SAVE)?;
        if n != a.size {
            return Err(NETWORK);
        }
        Ok(())
    }
}

async fn len(path: &Path) -> u64 {
    fs::symlink_metadata(path).await.map_or(0, |m| m.len())
}

async fn digest(path: &Path, expected: u64) -> Result<(u64, String), &'static str> {
    let file = path.to_owned();
    let (size, hash) = spawn_blocking(move || -> io::Result<_> {
        let mut f = std::fs::OpenOptions::new();
        use std::os::unix::fs::OpenOptionsExt;
        let mut input = f.read(true).custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK).open(file)?;
        let meta = input.metadata()?;
        if !meta.is_file() || meta.len() != expected {
            return Ok((0, String::new()));
        }
        let mut hash = Sha256::new();
        let n = io::copy(&mut input, &mut hash)?;
        Ok((n, format!("{:x}", hash.finalize())))
    })
    .await
    .map_err(|_| SAVE)?
    .map_err(|_| SAVE)?;
    Ok((size, hash))
}

fn disk_error(free: u64, needed: u64) -> Option<Reply> {
    let required = needed + 1_000_000_000;
    (free < required).then(|| {
        let mb = required.div_ceil(1_000_000);
        super::error(
            507,
            "disk",
            &format!("Your Mac needs {mb} MB free to download speech and leave 1 GB available."),
        )
    })
}

#[test]
fn download_reserves_space_for_the_board() {
    let (status, body) = disk_error(600_000_000, 582_200_731).expect("too little room left");
    assert_eq!(status, 507);
    assert_eq!(body["code"], "disk");
    assert!(body["error"].as_str().unwrap().contains("1583 MB"));
    assert!(disk_error(1_582_200_730, 582_200_731).is_some());
    assert!(disk_error(1_582_200_731, 582_200_731).is_none());
}
