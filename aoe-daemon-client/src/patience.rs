//! How long a request waits for a slow Daemon, and whether it asks again.

use std::future::Future;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::pin::pin;
use std::time::Duration;

use reqwest::{Request, Response};
use tokio::time::Instant;

use super::{DaemonClientError, DEFAULT_TIMEOUT};

pub const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(120);
/// Bounds one read together with its repeats.
const TOTAL_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Each is randomly stretched up to twice its length. Few repeats, because the Daemon may
/// still be working on a request that timed out.
const RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(4)];
const NOTICES: [Duration; 2] = [Duration::from_secs(5), Duration::from_secs(30)];

/// A wait worth telling the person about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Waiting {
    pub elapsed: Duration,
    /// The last attempt got no answer, and another one follows.
    pub retrying: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub enum Patience {
    /// A screen that stays up and refreshes: one attempt with the default timeout.
    #[default]
    Screen,
    /// A one-shot command: waits much longer, repeats reads and reports the wait.
    Command(fn(Waiting)),
}

impl Patience {
    /// Runs `attempt` with the time it may take, again while its error is `unanswered`.
    /// Only for work that changes nothing, or whose repeat the Daemon recognises.
    pub async fn repeat<T, E, F>(
        self,
        unanswered: fn(&E) -> bool,
        mut attempt: impl FnMut(Duration) -> F,
    ) -> Result<T, E>
    where
        F: Future<Output = Result<T, E>>,
    {
        let Self::Command(notify) = self else {
            return attempt(DEFAULT_TIMEOUT).await;
        };
        let started = Instant::now();
        let budget = || ATTEMPT_TIMEOUT.min(TOTAL_TIMEOUT.saturating_sub(started.elapsed()));
        for delay in retry_delays() {
            let reply = announcing(notify, started, attempt(budget())).await;
            if !reply.as_ref().is_err_and(unanswered) {
                return reply;
            }
            notify(Waiting {
                elapsed: started.elapsed(),
                retrying: true,
            });
            tokio::time::sleep(delay).await;
        }
        announcing(notify, started, attempt(budget())).await
    }

    /// Sends `request`, repeating it only if it changes nothing. A request's own timeout is
    /// kept and allows one attempt.
    pub async fn send<F>(
        self,
        mut request: Request,
        mut send: impl FnMut(Request) -> F,
    ) -> Result<Response, DaemonClientError>
    where
        F: Future<Output = Result<Response, DaemonClientError>>,
    {
        let own = request.timeout().copied();
        match self {
            Self::Screen => {
                request.timeout_mut().get_or_insert(DEFAULT_TIMEOUT);
                send(request).await
            }
            Self::Command(_) if own.is_none() && changes_nothing(&request) => self
                .repeat(DaemonClientError::timed_out, move |budget| {
                    let reply = request.try_clone().map(|mut request| {
                        *request.timeout_mut() = Some(budget);
                        send(request)
                    });
                    async move {
                        match reply {
                            Some(reply) => reply.await,
                            None => Err(DaemonClientError::Transport),
                        }
                    }
                })
                .await
                .map_err(|error| match error {
                    DaemonClientError::Timeout => DaemonClientError::Unanswered,
                    error => error,
                }),
            Self::Command(notify) => {
                let timeout = *request.timeout_mut().get_or_insert(ATTEMPT_TIMEOUT);
                let reply = send(request);
                // Longer limits belong to work that is expected to take minutes.
                if timeout > ATTEMPT_TIMEOUT {
                    return reply.await;
                }
                announcing(notify, Instant::now(), reply).await
            }
        }
    }
}

/// The trust review is a read whose question is too large for a URL.
fn changes_nothing(request: &Request) -> bool {
    request.method().is_safe() || request.url().path().ends_with("/sessions/creation-trust")
}

async fn announcing<T>(notify: fn(Waiting), started: Instant, reply: impl Future<Output = T>) -> T {
    let mut reply = pin!(reply);
    for at in NOTICES {
        if at <= started.elapsed() {
            continue;
        }
        if let Ok(reply) = tokio::time::timeout_at(started + at, reply.as_mut()).await {
            return reply;
        }
        notify(Waiting {
            elapsed: at,
            retrying: false,
        });
    }
    reply.await
}

/// The pause before each repeat. Random, so commands that timed out together do not come
/// back together.
pub fn retry_delays() -> impl Iterator<Item = Duration> {
    RETRY_DELAYS.into_iter().map(|delay| {
        let random = RandomState::new().build_hasher().finish();
        delay + delay.mul_f64(random as f64 / u64::MAX as f64)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use std::sync::Mutex;

    static NOTICED: Mutex<Vec<(u64, bool)>> = Mutex::new(Vec::new());

    fn notice(waiting: Waiting) {
        let seen = (waiting.elapsed.as_secs(), waiting.retrying);
        NOTICED.lock().unwrap().push(seen);
    }

    /// A Daemon that stays silent until `answers_on`. `None` is one that is not running.
    async fn ask(
        patience: Patience,
        request: reqwest::RequestBuilder,
        answers_on: Option<u32>,
    ) -> (Result<Response, DaemonClientError>, u32, u64) {
        let calls = Cell::new(0);
        let started = Instant::now();
        let reply = patience
            .send(request.build().unwrap(), |request| {
                calls.set(calls.get() + 1);
                let call = calls.get();
                let timeout = *request.timeout().unwrap();
                async move {
                    match answers_on {
                        None => Err(DaemonClientError::UnixTransport),
                        Some(on) if call >= on => Ok(hyper::Response::new("ok").into()),
                        Some(_) => {
                            tokio::time::sleep(timeout).await;
                            Err(DaemonClientError::Timeout)
                        }
                    }
                }
            })
            .await;
        (reply, calls.get(), started.elapsed().as_secs())
    }

    #[tokio::test(start_paused = true)]
    async fn only_reads_are_repeated_while_the_daemon_is_slow() {
        let command = Patience::Command(notice);
        let http = reqwest::Client::new();
        let sessions = "http://localhost/api/sessions";

        let (reply, calls, _) = ask(command, http.get(sessions), Some(2)).await;
        assert!(reply.is_ok());
        assert_eq!(calls, 2);
        assert_eq!(
            *NOTICED.lock().unwrap(),
            [(5, false), (30, false), (120, true)]
        );

        let review = http.post(format!("{sessions}/creation-trust")).json("{}");
        let (reply, calls, _) = ask(command, review, Some(2)).await;
        assert!(reply.is_ok());
        assert_eq!(calls, 2);

        let (reply, calls, seconds) = ask(command, http.get(sessions), Some(u32::MAX)).await;
        assert!(matches!(reply, Err(DaemonClientError::Unanswered)));
        assert_eq!((calls, seconds), (3, 300));

        let (reply, calls, seconds) = ask(command, http.post(sessions), Some(2)).await;
        assert!(matches!(reply, Err(DaemonClientError::Timeout)));
        assert_eq!((calls, seconds), (1, 120));

        let (reply, calls, seconds) = ask(command, http.get(sessions), None).await;
        assert!(matches!(reply, Err(DaemonClientError::UnixTransport)));
        assert_eq!((calls, seconds), (1, 0));

        let (reply, calls, seconds) = ask(Patience::Screen, http.get(sessions), Some(2)).await;
        assert!(matches!(reply, Err(DaemonClientError::Timeout)));
        assert_eq!((calls, seconds), (1, 15));
    }
}
