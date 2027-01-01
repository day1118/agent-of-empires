//! `agent-of-empires send` subcommand implementation

use anyhow::{bail, Result};
use clap::Args;

use crate::acp::client::http::{PromptDispositionWire, PromptReplayOutcome};
use crate::acp::client::{HttpClient, HttpError};
use crate::cli::daemon_start::require_daemon;
use crate::server::session_service::TerminalPromptBlocker;
use crate::session::{StartBlocked, View};

#[derive(Args)]
pub struct SendArgs {
    /// Session ID or title
    identifier: String,

    /// Message to send to the agent
    message: String,

    /// Fail loud on dead/stopped sessions instead of auto-respawning. Default
    /// behavior is to revive the session so a `send` after a crash or stop
    /// just works; pass this for scripts that want the previous bail-out.
    #[arg(long = "no-revive")]
    no_revive: bool,
}

#[tracing::instrument(target = "cli.send", skip_all, fields(profile = %profile))]
pub async fn run(profile: &str, args: SendArgs) -> Result<()> {
    if args.message.trim().is_empty() {
        bail!("Message cannot be empty");
    }

    let client = HttpClient::new(require_daemon().await?)?;
    let profile = resolve_profile(&client, profile).await?;
    let mut sessions = client.list_sessions(None).await?.sessions;
    sessions.retain(|s| s.profile == profile);
    let session = super::resolve_session(&args.identifier, &sessions)?;

    let verb = if session.view == View::Structured {
        prompt_once(&client, &session.id, &args.message, args.no_revive)
            .await
            .map_err(|error| match error.downcast() {
                Ok(error) => refusal(error, &args.identifier),
                Err(error) => error,
            })?
    } else {
        client
            .send_message(&session.id, &args.message, args.no_revive)
            .await
            .map_err(|error| refusal(error, &args.identifier))?;
        "Sent"
    };
    println!("{verb} message to '{}'", session.title);
    Ok(())
}

/// Prompts a structured Session and says what became of the message. Repeats it while no
/// answer comes back, if the Daemon then still delivers it only once.
pub(crate) async fn prompt_once(
    client: &HttpClient,
    session_id: &str,
    text: &str,
    no_revive: bool,
) -> Result<&'static str> {
    let repeatable = match client.daemon_client().await?.runtime_info().await {
        Ok(info) => recognises_repeats(info.app_version.as_deref()),
        Err(error) if error.timed_out() => return Err(error.into()),
        Err(_) => false,
    };
    let origin = crate::daemon::PromptOrigin::Cli;
    let prompt_id = uuid::Uuid::new_v4().to_string();
    let result = if repeatable {
        client
            .prompt_until_answered(session_id, text, &prompt_id, no_revive, origin)
            .await
    } else {
        client
            .prompt(session_id, text, None, no_revive, origin)
            .await
    };
    let dispatch = match result {
        Err(HttpError::Daemon(error)) if error.outcome_unknown() => return Err(unconfirmed()),
        result => result?,
    };
    Ok(match (dispatch.disposition, dispatch.outcome) {
        (PromptDispositionWire::Sent, _) => "Sent",
        (PromptDispositionWire::Steered, _) => "Steered into",
        (PromptDispositionWire::Queued, _) => "Queued",
        (PromptDispositionWire::Replayed, Some(PromptReplayOutcome::Delivered)) => "Sent",
        (PromptDispositionWire::Replayed, Some(PromptReplayOutcome::Queued)) => "Queued",
        (PromptDispositionWire::Replayed, Some(PromptReplayOutcome::Cleared)) => {
            bail!("Your message was not sent. It was removed from the queue.")
        }
        (PromptDispositionWire::Replayed, Some(PromptReplayOutcome::DeliveryUnknown)) => {
            return Err(unconfirmed())
        }
        (PromptDispositionWire::Replayed, None) => "Already accepted",
    })
}

fn unconfirmed() -> anyhow::Error {
    anyhow::anyhow!(
        "The AoE server did not confirm your message, so it may or may not have arrived. Check \
         the conversation before you send it again."
    )
}

/// Whether the Daemon answers a repeated prompt id or creation key from its first outcome.
/// An older one could run the request twice.
pub(super) fn recognises_repeats(app_version: Option<&str>) -> bool {
    app_version
        .and_then(|version| semver::Version::parse(version).ok())
        .is_some_and(|version| version >= semver::Version::new(1, 29, 0))
}

/// Validate against and default from the daemon, through the client that carries its credentials.
pub(super) async fn resolve_profile(client: &HttpClient, profile: &str) -> Result<String> {
    let daemon = client.daemon_client().await?;
    if profile.is_empty() {
        return Ok(daemon.default_profile().await?);
    }
    if !daemon
        .runtime_info()
        .await?
        .profiles
        .iter()
        .any(|p| p == profile)
    {
        bail!("Profile '{profile}' does not exist");
    }
    Ok(profile.to_string())
}

/// The client carries only a validated refusal code, so the wording lives here.
fn refusal(error: HttpError, identifier: &str) -> anyhow::Error {
    if matches!(&error, HttpError::Daemon(error) if error.outcome_unknown()) {
        return unconfirmed();
    }
    let HttpError::Server { body, .. } = &error else {
        return error.into();
    };
    match body.as_str() {
        "session_not_running" => anyhow::anyhow!(
            "Session is not running. Start it first with: aoe session start {identifier}"
        ),
        "input_line_busy" => anyhow::anyhow!(
            "Someone has typed text into {identifier}'s input box and not sent it. Send or clear \
             it in the terminal, then retry."
        ),
        "agent_blocked" => anyhow::anyhow!(
            "{identifier}'s agent is showing a dialog of its own. Answer it in the terminal, then \
             retry."
        ),
        "agent_folder_not_trusted" => anyhow::anyhow!(TerminalPromptBlocker::FolderNotTrusted),
        "agent_folder_trust_refused" => anyhow::anyhow!(TerminalPromptBlocker::FolderTrustRefused),
        "agent_bypass_not_accepted" => anyhow::anyhow!(TerminalPromptBlocker::BypassNotAccepted),
        "session_archived" => anyhow::anyhow!(StartBlocked::Archived),
        "session_trashed" => anyhow::anyhow!(StartBlocked::Trashed),
        _ => error.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::ApiErrorCode;
    use crate::daemon::DaemonEndpoint;
    use crate::server::api::{api_error_with_code_header, start_blocked_response};
    use axum::{extract::Path, routing::post, Router};

    /// Drives the real client against the refusals the daemon actually emits.
    #[tokio::test]
    async fn refusals_survive_the_real_client() {
        let app = Router::new().route(
            "/api/sessions/{id}/send",
            post(|Path(id): Path<String>| async move {
                match id.as_str() {
                    "archived" => start_blocked_response(StartBlocked::Archived),
                    "trashed" => start_blocked_response(StartBlocked::Trashed),
                    "dead" => api_error_with_code_header(
                        ApiErrorCode::SessionNotRunning,
                        "Terminal session is not running",
                    ),
                    "drafted" => api_error_with_code_header(ApiErrorCode::InputLineBusy, "busy"),
                    "blocked" => {
                        api_error_with_code_header(ApiErrorCode::AgentBlocked, "agent blocked")
                    }
                    "untrusted" => {
                        api_error_with_code_header(ApiErrorCode::AgentFolderNotTrusted, "trust?")
                    }
                    _ => api_error_with_code_header(ApiErrorCode::StartFailed, "boom"),
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = HttpClient::new(DaemonEndpoint::new(
            format!("http://{address}"),
            Some("secret".to_string()),
            crate::daemon::Source::Env,
        ))
        .unwrap();

        for (id, expected) in [
            (
                "dead",
                "Session is not running. Start it first with: aoe session start dead",
            ),
            (
                "drafted",
                "Someone has typed text into drafted's input box and not sent it. Send or clear \
                 it in the terminal, then retry.",
            ),
            (
                "blocked",
                "blocked's agent is showing a dialog of its own. Answer it in the terminal, then \
                 retry.",
            ),
            (
                "untrusted",
                &TerminalPromptBlocker::FolderNotTrusted.to_string(),
            ),
            ("archived", "session is archived; unarchive it first"),
            ("trashed", "session is in trash; restore it first"),
        ] {
            let error = client.send_message(id, "hi", true).await.unwrap_err();
            assert_eq!(refusal(error, id).to_string(), expected);
        }
        let error = client.send_message("other", "hi", true).await.unwrap_err();
        assert!(refusal(error, "other").to_string().contains("start_failed"));
        server.abort();
    }

    #[test]
    fn an_older_daemon_is_never_sent_a_repeat() {
        for (version, expected) in [
            (None, false),
            (Some("1.28.0"), false),
            (Some("1.29.0"), true),
            (Some("2.0.0"), true),
        ] {
            assert_eq!(recognises_repeats(version), expected, "{version:?}");
        }
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn profile_lookup_keeps_passphrase_credentials() {
        use crate::acp::client::passphrase_session::test_daemon::{TestDaemon, PASSPHRASE};

        let daemon = TestDaemon::start(PASSPHRASE).await;
        let client = HttpClient::new(daemon.endpoint.clone()).unwrap();

        assert_eq!(resolve_profile(&client, "").await.unwrap(), "default");
        assert_eq!(resolve_profile(&client, "work").await.unwrap(), "work");
        let error = resolve_profile(&client, "nope").await.unwrap_err();
        assert_eq!(error.to_string(), "Profile 'nope' does not exist");
        assert_eq!(daemon.logins(), 1);
    }
}
