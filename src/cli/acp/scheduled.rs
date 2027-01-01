use anyhow::{bail, ensure, Context, Result};
use clap::Subcommand;
use jiff::{
    civil::{Time, Weekday},
    tz::TimeZone,
    Span,
};
use serde_json::json;

use crate::acp::client::{http::ScheduledPromptRow, HttpClient, HttpError};
use crate::cli::daemon_start::require_daemon;
use crate::daemon::DaemonClientError;
use crate::time::{Duration, Timestamp};

#[derive(Subcommand)]
pub enum ScheduledCommands {
    /// List a session's saved messages.
    List {
        /// ACP session id.
        session: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Cancel a saved message.
    Cancel {
        /// ACP session id.
        session: String,
        /// Message id from the scheduled list.
        id: String,
    },
}

pub(super) enum Timing {
    After(Duration),
    At(Timestamp),
}

impl Timing {
    pub(super) fn parse(
        after: Option<&str>,
        at: Option<&str>,
        now: Timestamp,
    ) -> Result<Option<Self>> {
        if let Some(after) = after {
            return Ok(Some(Self::After(parse_after(after, now)?)));
        }
        at.map(|at| parse_at(at, now, TimeZone::try_system().ok().as_ref()).map(Self::At))
            .transpose()
    }

    fn due_at(self, now: Timestamp) -> Result<Timestamp> {
        match self {
            Self::After(delay) => now.checked_add(delay).context("The delay is too long."),
            Self::At(due) => future_time(due, now),
        }
    }
}

pub(super) async fn schedule(session: &str, text: &str, timing: Timing) -> Result<()> {
    let due = timing.due_at(Timestamp::now())?;
    ensure!(!text.trim().is_empty(), "The message is empty.");
    let client = HttpClient::new(require_daemon().await?)?;
    let id = uuid::Uuid::new_v4().to_string();
    if save(&client, session, &id, text, due).await? {
        println!(
            "Scheduled {id} for {}.",
            local_due(due, &TimeZone::system())
        );
    } else {
        println!("The save of {id} was acknowledged. The message may already have been sent, cancelled, or rescheduled. Check the conversation and saved messages.");
    }
    Ok(())
}

pub(super) async fn run(command: ScheduledCommands) -> Result<()> {
    let client = HttpClient::new(require_daemon().await?)?;
    match command {
        ScheduledCommands::List { session, json } => {
            let rows = client.scheduled_prompts(&session).await?;
            if json {
                println!("{}", serde_json::to_string_pretty(&rows)?);
            } else if rows.is_empty() {
                println!("No saved messages.");
            } else {
                let zone = TimeZone::system();
                for row in rows {
                    println!("{}", describe(row, &zone));
                }
            }
        }
        ScheduledCommands::Cancel { session, id } => {
            let body = json!({"action": "cancel", "id": id});
            client.update_scheduled_prompts(&session, &body).await?;
            println!("Cancelled {id}.");
        }
    }
    Ok(())
}

async fn save(
    client: &HttpClient,
    session: &str,
    id: &str,
    text: &str,
    due: Timestamp,
) -> Result<bool> {
    match client
        .save_scheduled_prompt(session, id, text, due, false)
        .await
    {
        Ok(pending) => return Ok(pending),
        Err(error) if save_unconfirmed(&error) => {}
        Err(error) => return Err(error.into()),
    }
    client.save_scheduled_prompt(session, id, text, due, true)
        .await
        .with_context(|| format!(
            "Could not confirm the save of {id}. Run `aoe acp scheduled list {session}` and check the conversation before scheduling again."
        ))
}

fn save_unconfirmed(error: &HttpError) -> bool {
    match error {
        HttpError::Server { status, .. } => {
            status.is_server_error() || *status == reqwest::StatusCode::REQUEST_TIMEOUT
        }
        HttpError::Transport
        | HttpError::ScheduledPromptsUnexpectedReply
        | HttpError::Daemon(
            DaemonClientError::Transport
            | DaemonClientError::Timeout
            | DaemonClientError::UnixTransport
            | DaemonClientError::AuthenticatedDecode,
        ) => true,
        _ => false,
    }
}

fn describe(row: ScheduledPromptRow, zone: &TimeZone) -> String {
    let when = row
        .prompt
        .due_at
        .map_or_else(|| "held".to_owned(), |due| local_due(due, zone));
    let delivery = if row.prompt.delivery_started {
        " [delivery unconfirmed]"
    } else {
        ""
    };
    let wake = if row.automatic_wake_paused {
        " [automatic wake paused]"
    } else {
        ""
    };
    format!(
        "{}  {when}{delivery}{wake}  {:?}",
        row.prompt.id, row.prompt.text
    )
}

fn local_due(due: Timestamp, zone: &TimeZone) -> String {
    jiff::Timestamp::from_millisecond(due.as_millis()).map_or_else(
        |_| due.to_rfc3339(),
        |instant| {
            instant
                .to_zoned_datetime(zone.clone())
                .strftime("%a %Y-%m-%d %H:%M:%S %Z (%:z)")
                .to_string()
        },
    )
}

fn parse_after(text: &str, now: Timestamp) -> Result<Duration> {
    const INVALID_DURATION: &str = "Use a duration such as 90s, 15m, or 1h30m.";
    let mut total = 0i64;
    for part in text.split_inclusive(|c: char| !c.is_ascii_digit()) {
        let scale = match part.as_bytes().last() {
            Some(b's') => 1,
            Some(b'm') => 60,
            Some(b'h') => 60 * 60,
            Some(b'd') => 24 * 60 * 60,
            _ => bail!(INVALID_DURATION),
        };
        let seconds = part[..part.len() - 1]
            .parse::<i64>()
            .ok()
            .context(INVALID_DURATION)?
            .checked_mul(scale)
            .context("The delay is too long.")?;
        total = total
            .checked_add(seconds)
            .context("The delay is too long.")?;
    }
    ensure!(total > 0, "The delay must be greater than zero.");
    let delay = Duration::seconds(total);
    ensure!(delay <= Timestamp::MAX - now, "The delay is too long.");
    Ok(delay)
}

fn future_time(due: Timestamp, now: Timestamp) -> Result<Timestamp> {
    ensure!(due > now, "The time has passed. Choose a future time.");
    Ok(due)
}

fn parse_at(text: &str, now: Timestamp, zone: Option<&TimeZone>) -> Result<Timestamp> {
    match Timestamp::parse_rfc3339(text) {
        Ok(due) => future_time(due, now),
        Err(_) => parse_clock(
            text,
            now,
            zone.context(
                "Could not determine the local time zone. Use an RFC 3339 time with an offset.",
            )?,
        ),
    }
}

fn parse_clock(text: &str, now: Timestamp, zone: &TimeZone) -> Result<Timestamp> {
    const JUST_PASSED: Duration = Duration::seconds(60 * 60);
    let (weekday, clock) = clock_input(text)
        .context("Use an RFC 3339 timestamp, HH:MM, or a weekday and time such as 'Thu 14:30'.")?;
    let mut date = jiff::Timestamp::from_millisecond(now.as_millis())?
        .to_zoned_datetime(zone.clone())
        .date();
    let period = if let Some(weekday) = weekday {
        while date.weekday() != weekday {
            date = date.yesterday()?;
        }
        Span::new().days(7)
    } else {
        Span::new().days(1)
    };
    // The previous calendar occurrence can be within the last hour after midnight.
    date = date.checked_sub(period)?;
    loop {
        let at = zone.to_ambiguous_timestamp(date.at(clock.hour(), clock.minute(), 0, 0));
        // A skipped time resolves forward by the gap; a repeated one tries both occurrences.
        let first = Timestamp::from_unix_secs(at.compatible()?.as_second())
            .context("Time is out of range.")?;
        if first > now {
            return Ok(first);
        }
        let last =
            Timestamp::from_unix_secs(at.later()?.as_second()).context("Time is out of range.")?;
        if last > now {
            return Ok(last);
        }
        ensure!(
            now - last >= JUST_PASSED,
            "That local time has just passed. Choose a future time or specify the date and offset."
        );
        date = date.checked_add(period)?;
    }
}

fn clock_input(text: &str) -> Option<(Option<Weekday>, Time)> {
    let (weekday, clock) = match text.trim().split_once(char::is_whitespace) {
        Some((day, clock)) => {
            let day = match day.to_ascii_lowercase().as_str() {
                "mon" => Weekday::Monday,
                "tue" => Weekday::Tuesday,
                "wed" => Weekday::Wednesday,
                "thu" => Weekday::Thursday,
                "fri" => Weekday::Friday,
                "sat" => Weekday::Saturday,
                "sun" => Weekday::Sunday,
                _ => return None,
            };
            (Some(day), clock.trim())
        }
        None => (None, text.trim()),
    };
    let (hour, minute) = clock.split_once(':')?;
    if !(1..=2).contains(&hour.len())
        || minute.len() != 2
        || !hour
            .bytes()
            .chain(minute.bytes())
            .all(|digit| digit.is_ascii_digit())
    {
        return None;
    }
    Some((
        weekday,
        Time::new(hour.parse().ok()?, minute.parse().ok()?, 0, 0).ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_schedule_times_in_the_clients_zone() {
        let zone = TimeZone::get("Australia/Melbourne").unwrap();
        let timestamp = |value| Timestamp::parse_rfc3339(value).unwrap();
        let cases = [
            ("2026-12-31T14:00:00+11:00", "15:00", "2026-12-31T04:00:00Z"),
            (
                "2026-12-31T16:30:00+11:00",
                "Thu 15:00",
                "2027-01-07T04:00:00Z",
            ),
            ("2026-10-04T01:00:00+10:00", "02:30", "2026-10-03T16:30:00Z"),
            (
                "2026-10-03T12:00:00+10:00",
                "Sun 02:30",
                "2026-10-03T16:30:00Z",
            ),
            ("2026-04-05T01:00:00+11:00", "02:30", "2026-04-04T15:30:00Z"),
            ("2026-04-05T02:45:00+11:00", "02:30", "2026-04-04T16:30:00Z"),
        ];
        for (now, at, expected) in cases {
            assert_eq!(
                parse_at(at, timestamp(now), Some(&zone)).unwrap(),
                timestamp(expected)
            );
        }
        let now = timestamp("2026-12-31T00:15:00+11:00");
        for recent in ["23:45", "Wed 23:45"] {
            assert!(parse_at(recent, now, Some(&zone))
                .unwrap_err()
                .to_string()
                .contains("just passed"));
        }
        assert!(parse_at("2026-12-30T13:00:00Z", now, Some(&zone)).is_err());
        let timing = Timing::parse(Some("1h30m"), None, now).unwrap().unwrap();
        let after_input = timestamp("2026-12-31T00:20:00+11:00");
        assert_eq!(
            timing.due_at(after_input).unwrap(),
            timestamp("2026-12-30T14:50:00Z")
        );
        for invalid in ["0s", "90", "1h30", "999999999999999999h"] {
            assert!(parse_after(invalid, now).is_err(), "{invalid}");
        }
        assert_eq!(
            format!("{:#}", parse_after("soon", now).unwrap_err()),
            "Use a duration such as 90s, 15m, or 1h30m."
        );
    }

    #[tokio::test]
    async fn retries_an_unconfirmed_save_with_the_same_fields() {
        use axum::{extract::State, response::IntoResponse, routing::post, Json, Router};
        use reqwest::StatusCode;
        use serde_json::Value;
        use std::sync::{Arc, Mutex};

        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let app = Router::new()
            .route(
                "/api/sessions/test/acp/scheduled-prompts",
                post(|State(requests): State<Arc<Mutex<Vec<Value>>>>, Json(body): Json<Value>| async move {
                    let due_at = body["due_at"].clone();
                    let mut requests = requests.lock().unwrap();
                    requests.push(body);
                    if requests.len() == 1 {
                        return StatusCode::BAD_GATEWAY.into_response();
                    }
                    Json(json!([{"id": "another-id", "text": "other message", "due_at": due_at, "automatic_wake_paused": false}])).into_response()
                }),
            )
            .with_state(Arc::clone(&seen));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let endpoint = crate::daemon::DaemonEndpoint::new(url, None, crate::daemon::Source::Env);
        let client = HttpClient::new(endpoint).unwrap();
        let due = Timestamp::parse_rfc3339("2027-01-01T01:30:00Z").unwrap();
        assert!(!save(&client, "test", "test-id", "hello", due)
            .await
            .unwrap());
        server.abort();
        let expected = |retry| json!({"action": "create", "id": "test-id", "text": "hello", "due_at": due, "retry": retry});
        assert_eq!(*seen.lock().unwrap(), [expected(false), expected(true)]);
    }

    #[tokio::test]
    async fn reports_missing_sessions_and_older_daemons() {
        use axum::{response::Html, routing::get, Router};

        let app = Router::new().route(
            "/api/sessions/old/acp/scheduled-prompts",
            get(|| async { Html("<!doctype html>") }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let endpoint = crate::daemon::DaemonEndpoint::new(url, None, crate::daemon::Source::Env);
        let client = HttpClient::new(endpoint).unwrap();
        for (session, expected) in [
            ("missing", "Check the session or message ID"),
            ("old", "does not provide the saved-message API"),
        ] {
            let error = client.scheduled_prompts(session).await.unwrap_err();
            assert!(error.to_string().contains(expected), "{error}");
        }
        assert!(matches!(
            client
                .update_scheduled_prompts("old", &json!({"action": "cancel", "id": "test-id"}))
                .await,
            Err(HttpError::ScheduledPromptsUnsupported)
        ));
        server.abort();
    }
}
