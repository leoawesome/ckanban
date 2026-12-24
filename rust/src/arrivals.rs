//! How much of an upload has reached the board, while it is on its way: told every 2 s over the live events
//! (`upload.arrived`), and answered when asked (`GET /api/attachments/<upload id>/arrived`).
//!
//! The page can't see this itself: a browser counts bytes as sent once they are in the phone's own send buffer, so on a
//! weak line a small photo reads "all sent" at once and then nothing for half a minute, exactly like a line that died.
//! The page therefore names each try (`x-upload-id`) and goes by this count before it gives one up. Telling comes first:
//! on a weak line a question waits behind the photo's own bytes, while the way down is free. Asking covers a page whose
//! live connection is gone. Only counts of uploads open
//! right now are kept, in memory; one goes when its upload ends, however it ends.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::Mutex;
use serde_json::Value;

pub const UPLOAD_ID_HEADER: &str = "x-upload-id";
/// How often the page hears about an open upload; one that ends sooner is never mentioned.
pub const TELL_EVERY: Duration = Duration::from_secs(2);

#[derive(Default)]
pub struct Arrivals(Mutex<HashMap<String, Arc<AtomicU64>>>);

/// One upload being counted; dropping it forgets the count.
pub struct Arrival {
    all: Arc<Arrivals>,
    id: String,
    bytes: Arc<AtomicU64>,
    teller: Option<tokio::task::JoinHandle<()>>,
}

impl Arrivals {
    /// Starts counting an upload; None for one without a usable id (it is saved all the same, only not counted).
    pub fn begin(self: &Arc<Self>, id: &str) -> Option<Arrival> {
        if !(8..=64).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return None;
        }
        let bytes = Arc::new(AtomicU64::new(0));
        self.0.lock().insert(id.to_string(), bytes.clone());
        Some(Arrival { all: self.clone(), id: id.to_string(), bytes, teller: None })
    }

    /// Bytes here so far, None when no such upload is open.
    pub fn arrived(&self, id: &str) -> Option<u64> {
        self.0.lock().get(id).map(|b| b.load(Ordering::Relaxed))
    }
}

impl Arrival {
    pub fn counter(&self) -> Arc<AtomicU64> {
        self.bytes.clone()
    }

    /// Tells the count every TELL_EVERY until the upload ends.
    pub fn tell(&mut self, emit: impl Fn(Value) + Send + 'static) {
        let (id, bytes) = (self.id.clone(), self.bytes.clone());
        self.teller = Some(tokio::spawn(async move {
            loop {
                tokio::time::sleep(TELL_EVERY).await;
                emit(serde_json::json!({ "type": "upload.arrived", "id": id, "bytes": bytes.load(Ordering::Relaxed) }));
            }
        }));
    }
}

impl Drop for Arrival {
    fn drop(&mut self) {
        if let Some(t) = self.teller.take() {
            t.abort();
        }
        let mut all = self.all.0.lock();
        if all.get(&self.id).is_some_and(|b| Arc::ptr_eq(b, &self.bytes)) {
            all.remove(&self.id);
        }
    }
}

/// The upload a request asks about.
pub fn asked<'a>(method: &str, path: &'a str) -> Option<&'a str> {
    let id = path.strip_prefix("/api/attachments/")?.strip_suffix("/arrived")?;
    (method == "GET" && !id.is_empty() && !id.contains('/')).then_some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_only_open_uploads_and_only_good_ids() {
        let all = Arc::new(Arrivals::default());
        assert!(all.begin("short").is_none() && all.begin("has space 123").is_none() && all.begin(&"a".repeat(65)).is_none());
        let first = all.begin("abcdef-123").unwrap();
        first.counter().fetch_add(7, Ordering::Relaxed);
        assert_eq!(all.arrived("abcdef-123"), Some(7));
        // The same id again: the older one ending must not forget the newer one.
        let second = all.begin("abcdef-123").unwrap();
        drop(first);
        assert_eq!(all.arrived("abcdef-123"), Some(0));
        drop(second);
        assert_eq!(all.arrived("abcdef-123"), None);
        assert_eq!(asked("GET", "/api/attachments/abc/arrived"), Some("abc"));
        assert_eq!(asked("POST", "/api/attachments/abc/arrived"), None);
        assert_eq!(asked("GET", "/api/attachments/a/b/arrived"), None);
    }
}
