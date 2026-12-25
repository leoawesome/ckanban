//! A connection from outside this Mac that ends when what let it in does: phone access through Tailscale (`phone.rs`)
//! and the Cloudflare gate (`cf_gate.rs`). An upgraded WebSocket (the terminal, the user's browser) lives on in its route's
//! own task, so dropping the connection's task wouldn't end it: the stream itself fails.

use std::future::Future;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use parking_lot::Mutex;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::watch;

type StopFuture = Pin<Box<dyn Future<Output = ()> + Send>>;
/// When the connection must end (a socket's or event stream's token expiry); None: no limit.
pub type Deadline = Arc<Mutex<Option<tokio::time::Instant>>>;

/// A connection's stream: every read and write fails (and pending ones wake) once `stop` finishes or the
/// deadline passes, so whatever holds the stream (hyper, or a route's WebSocket task after an upgrade) ends.
pub struct Guarded {
    inner: TcpStream,
    stop: StopFuture,
    /// `stop` finished: a finished future must not be asked again, and the connection stays over.
    done: bool,
    deadline: Deadline,
    sleep: Option<(tokio::time::Instant, Pin<Box<tokio::time::Sleep>>)>,
}

impl Guarded {
    /// Ends once `under` (what lets connections in) is another value than now.
    pub fn until_changed<T: PartialEq + Clone + Send + Sync + 'static>(inner: TcpStream, under: &watch::Sender<T>) -> (Guarded, Deadline) {
        let mut rx = under.subscribe();
        let mine = rx.borrow_and_update().clone();
        let stop = Box::pin(async move {
            let _ = rx.wait_for(|v| *v != mine).await;
        });
        let deadline = Deadline::default();
        (Guarded { inner, stop, done: false, deadline: deadline.clone(), sleep: None }, deadline)
    }

    fn cut(&mut self, cx: &mut Context<'_>) -> bool {
        if self.done || self.stop.as_mut().poll(cx).is_ready() {
            self.done = true;
            return true;
        }
        let want = *self.deadline.lock();
        match want {
            None => self.sleep = None,
            Some(at) => {
                if self.sleep.as_ref().is_none_or(|(a, _)| *a != at) {
                    self.sleep = Some((at, Box::pin(tokio::time::sleep_until(at))));
                }
                if let Some((_, sl)) = self.sleep.as_mut()
                    && sl.as_mut().poll(cx).is_ready()
                {
                    return true;
                }
            }
        }
        false
    }
}

fn closed() -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, "what let this connection in is over")
}

impl AsyncRead for Guarded {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        if self.cut(cx) {
            return Poll::Ready(Err(closed()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for Guarded {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        if self.cut(cx) {
            return Poll::Ready(Err(closed()));
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        if self.cut(cx) {
            return Poll::Ready(Err(closed()));
        }
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn pair() -> (TcpStream, TcpStream) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let a = TcpStream::connect(l.local_addr().unwrap()).await.unwrap();
        let (b, _) = l.accept().await.unwrap();
        (a, b)
    }

    #[tokio::test]
    async fn a_pending_read_ends_when_the_gate_closes() {
        let (client, server) = pair().await;
        let tx = watch::Sender::new(0u64);
        let mut r = tx.subscribe();
        let stop: StopFuture = Box::pin(async move {
            let _ = r.wait_for(|e| *e != 0).await;
        });
        let mut g = Guarded { inner: server, stop, done: false, deadline: Arc::new(Mutex::new(None)), sleep: None };
        let reader = tokio::spawn(async move {
            let mut b = [0u8; 8];
            g.read(&mut b).await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!reader.is_finished());
        tx.send_modify(|e| *e += 1);
        let got = tokio::time::timeout(Duration::from_secs(2), reader).await.unwrap().unwrap();
        assert_eq!(got.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        drop(client);
    }

    #[tokio::test]
    async fn every_use_after_the_end_gets_the_same_error() {
        let (_client, server) = pair().await;
        let tx = watch::Sender::new(0u64);
        let (mut g, _) = Guarded::until_changed(server, &tx);
        tx.send_modify(|e| *e += 1);
        let mut b = [0u8; 8];
        for _ in 0..2 {
            assert_eq!(g.read(&mut b).await.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        }
        assert_eq!(g.write(b"x").await.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        assert_eq!(g.flush().await.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
    }

    #[tokio::test]
    async fn the_stream_ends_at_its_deadline() {
        let (mut client, server) = pair().await;
        let deadline: Deadline = Arc::new(Mutex::new(None));
        let mut g = Guarded { inner: server, stop: Box::pin(std::future::pending()), done: false, deadline: deadline.clone(), sleep: None };
        client.write_all(b"hi").await.unwrap();
        let mut b = [0u8; 2];
        g.read_exact(&mut b).await.unwrap();
        *deadline.lock() = Some(tokio::time::Instant::now() + Duration::from_millis(100));
        let got = tokio::time::timeout(Duration::from_secs(2), g.read(&mut b)).await.unwrap();
        assert_eq!(got.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
        assert!(g.write(b"x").await.is_err());
    }
}
