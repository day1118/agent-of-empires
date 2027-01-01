//! Local clients share one private daemon startup path.

use std::io::IsTerminal;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::acp::client::discovery::discover_env;
use crate::acp::client::{locate_daemon, locate_daemon_with, ManagerError};
use crate::daemon::{DaemonClientError, DaemonEndpoint, LocalRuntimeError, Patience, Waiting};

static AUTOSTART_DISABLED: AtomicBool = AtomicBool::new(false);

const COMMAND_PATIENCE: Patience = Patience::Command(report_waiting);

/// Without a terminal the caller is often a tool that stops a command after two minutes,
/// so one line says why before that.
fn report_waiting(waiting: Waiting) {
    let seconds = waiting.elapsed.as_secs();
    if waiting.retrying {
        super::output::diagnostic(format_args!(
            "The AoE server has not answered after {seconds}s. Trying again."
        ));
    } else if seconds >= 30 || std::io::stderr().is_terminal() {
        super::output::diagnostic(format_args!(
            "Still waiting for the AoE server ({seconds}s)."
        ));
    }
}

/// Set once at startup from `--no-autostart` / `AOE_NO_AUTOSTART`.
pub fn set_autostart_disabled(disabled: bool) {
    AUTOSTART_DISABLED.store(disabled, Ordering::Relaxed);
}

pub(crate) fn autostart_disabled() -> bool {
    AUTOSTART_DISABLED.load(Ordering::Relaxed)
}

/// Start a local daemon if needed; only its spawning caller receives the PID.
pub async fn ensure_daemon(
    patience: Patience,
) -> Result<(DaemonEndpoint, Option<u32>), ManagerError> {
    if discover_env().is_some() || autostart_disabled() {
        return locate_daemon_with(patience)
            .await
            .map(|endpoint| (endpoint, None));
    }
    super::serve::ensure_local_daemon(Some(""), true, patience)
        .await
        .map_err(acquisition_error)
}

/// A Daemon that is running but slow must not be reported as one that could not start.
fn acquisition_error(error: anyhow::Error) -> ManagerError {
    let client = match error.downcast_ref::<LocalRuntimeError>() {
        Some(LocalRuntimeError::Client(client)) => Some(client),
        _ => error.downcast_ref::<DaemonClientError>(),
    };
    if client.is_some_and(DaemonClientError::timed_out) {
        return ManagerError::NotAnswering;
    }
    ManagerError::AutostartFailed(error.to_string())
}

/// Announce CLI autostart on stderr, also under `--json`.
pub async fn require_daemon() -> Result<DaemonEndpoint, ManagerError> {
    let (endpoint, started) = ensure_daemon(COMMAND_PATIENCE).await?;
    announce_start(started);
    Ok(endpoint)
}

/// Read scope is resolved from the snapshot, not the Daemon's startup profile.
pub(crate) async fn require_local_read_daemon() -> Result<DaemonEndpoint, ManagerError> {
    local_read_daemon(COMMAND_PATIENCE).await
}

pub(crate) async fn local_read_daemon(patience: Patience) -> Result<DaemonEndpoint, ManagerError> {
    let (endpoint, started) =
        super::serve::ensure_local_daemon(None, !autostart_disabled(), patience)
            .await
            .map_err(acquisition_error)?;
    announce_start(started);
    Ok(endpoint)
}

/// Acquire configuration authority without requiring an existing session profile.
pub(crate) async fn require_config_daemon() -> Result<DaemonEndpoint, ManagerError> {
    if discover_env().is_some() {
        return require_daemon().await;
    }
    require_local_read_daemon().await
}

fn announce_start(started: Option<u32>) {
    if let Some(pid) = started {
        super::output::diagnostic(format_args!("Started aoe daemon (pid {pid})"));
    }
}

/// Initial native bootstrap and explicit reconnect may start the local Daemon.
pub async fn ensure_native_daemon(profile: &str) -> anyhow::Result<DaemonEndpoint> {
    if discover_env().is_some() {
        return locate_daemon().await.map_err(Into::into);
    }
    super::serve::ensure_local_daemon(Some(profile), !autostart_disabled(), Patience::default())
        .await
        .map(|(endpoint, _)| endpoint)
}

/// Repeats a runtime read that is not an HTTP request, with the same limits.
pub(super) async fn read_patiently<T, E, F>(
    unanswered: fn(&E) -> bool,
    attempt: impl FnMut(std::time::Duration) -> F,
) -> Result<T, E>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    COMMAND_PATIENCE.repeat(unanswered, attempt).await
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::daemon::lifecycle::Transaction;
    use std::process::Stdio;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    /// A busy Daemon missed the 15-second limit of the check for a running one, so commands
    /// advised starting another. Waiting must not keep the lifecycle lock from others either.
    #[tokio::test(start_paused = true)]
    #[serial_test::serial]
    async fn a_running_but_slow_daemon_is_waited_for() {
        let _home = crate::session::test_support::isolate_app_dir();
        let app = crate::session::get_app_dir().unwrap();
        let fixture = tempfile::tempdir().unwrap();
        let fifo = fixture.path().join("serve");
        nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).unwrap();
        let process = tokio::process::Command::new("cat")
            .arg0("aoe")
            .arg("serve")
            .current_dir(fixture.path())
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let pid = process.id().unwrap().to_string();
        std::fs::write(app.join("serve.pid"), &pid).unwrap();
        let transaction = Transaction::acquire().await.unwrap();
        let _lifetime = transaction.lifetime().unwrap();
        drop(transaction);

        let info = serde_json::json!({
            "protocol_version": crate::daemon::RUNTIME_PROTOCOL_VERSION,
            "epoch": "epoch", "namespace": app.canonicalize().unwrap(), "tmux_socket": null,
            "local_owner": true, "profiles": ["default"], "read_only": false,
            "cityhall_mode": false, "health": crate::daemon::RuntimeHealth::Healthy,
            "interaction_capabilities": {"mutations": true, "native_interaction": true},
        });
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let router = axum::Router::new().route(
            "/api/runtime",
            axum::routing::get(move || {
                let call = seen.fetch_add(1, Ordering::SeqCst) + 1;
                let info = info.clone();
                async move {
                    Transaction::try_acquire().expect("the lifecycle lock is free");
                    if call != 2 {
                        std::future::pending::<()>().await;
                    }
                    axum::Json(info)
                }
            }),
        );
        let socket = crate::daemon::host_transport::local_socket_path().unwrap();
        let listener = tokio::net::UnixListener::bind(socket).unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

        let (_, started) = ensure_daemon(COMMAND_PATIENCE).await.unwrap();
        assert_eq!(started, None);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        let error = ensure_daemon(COMMAND_PATIENCE).await.unwrap_err();
        assert!(matches!(error, ManagerError::NotAnswering), "{error}");
        assert_eq!(calls.load(Ordering::SeqCst), 5);
        let recorded = std::fs::read_to_string(app.join("serve.pid")).unwrap();
        assert_eq!(recorded, pid, "no other Daemon was started");

        server.abort();
    }
}
