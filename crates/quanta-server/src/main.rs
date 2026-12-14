//! `quanta-server`: the Quanta Cloud server.
//!
//! ```text
//! quanta-server serve  [--config quanta.toml]     run the server
//! quanta-server check-config [--config ...]        validate configuration and exit
//! quanta-server backup --out DIR [--config ...]   copy of all data (stopped server)
//! quanta-server healthcheck [--config ...]         exit 0 if the local server is healthy
//! ```

use clap::{Parser, Subcommand};
use quanta_server::config::Config;
use quanta_server::state::App;
use std::path::PathBuf;
use std::time::Duration;

#[derive(Parser)]
#[command(name = "quanta-server", version, about = "Quanta Cloud server")]
struct Cli {
    /// TOML configuration file (environment variables QUANTA_* override it).
    #[arg(long, short, env = "QUANTA_CONFIG", global = true)]
    config: Option<PathBuf>,
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Run the server (default).
    Serve,
    /// Validate the configuration and print it (secrets redacted).
    CheckConfig,
    /// Write a backup of the metadata database and every collection to DIR, for a server
    /// that is stopped. A running server makes its own backups: set `backup.dir`.
    Backup {
        #[arg(long)]
        out: PathBuf,
    },
    /// Ask the server on this machine for `/healthz`; exit 0 when it answers 200
    /// (for container health checks, which have no curl).
    Healthcheck,
}

fn main() {
    let cli = Cli::parse();
    let cfg = match Config::load(cli.config.as_deref()) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("configuration error: {e}");
            std::process::exit(2);
        }
    };
    if !matches!(cli.command, Some(Command::Healthcheck)) {
        init_logging(&cfg);
    }
    let result = match cli.command.unwrap_or(Command::Serve) {
        Command::Serve => serve(cfg),
        Command::CheckConfig => {
            let mut shown = serde_json::to_value(&cfg).unwrap_or_default();
            redact(&mut shown);
            println!(
                "{}",
                serde_json::to_string_pretty(&shown).unwrap_or_default()
            );
            println!("configuration is valid");
            Ok(())
        }
        Command::Backup { out } => backup(cfg, out),
        Command::Healthcheck => healthcheck(&cfg),
    };
    if let Err(e) = result {
        tracing::error!("{e}");
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn init_logging(cfg: &Config) {
    use tracing_subscriber::EnvFilter;
    let filter =
        EnvFilter::try_from_env("RUST_LOG").unwrap_or_else(|_| EnvFilter::new(&cfg.log.level));
    let builder = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false);
    if cfg.log.format == "json" {
        builder.json().flatten_event(true).init();
    } else {
        builder.init();
    }
}

fn redact(v: &mut serde_json::Value) {
    match v {
        serde_json::Value::Object(map) => {
            for (k, val) in map.iter_mut() {
                let secret = k.contains("secret")
                    || k.contains("password")
                    || k == "api_key"
                    || k == "token"
                    || k == "smtp_url";
                if secret && !val.is_null() {
                    *val = serde_json::Value::String("<redacted>".into());
                } else {
                    redact(val);
                }
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(redact),
        _ => {}
    }
}

fn serve(cfg: Config) -> Result<(), String> {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    rt.block_on(async move {
        let bind = cfg.server.bind;
        let state = App::new(cfg)?;
        let app = quanta_server::routes::build(state.clone());
        let listener = tokio::net::TcpListener::bind(bind)
            .await
            .map_err(|e| format!("cannot listen on {bind}: {e}"))?;
        tracing::info!(
            address = %bind,
            public_url = %state.cfg.server.public_url,
            data_dir = %state.cfg.storage.data_dir.display(),
            "Quanta server {} started",
            env!("CARGO_PKG_VERSION")
        );
        if state.cfg.email.mode == quanta_server::config::EmailMode::Log {
            tracing::warn!("email.mode is \"log\": verification and reset links are written to this log instead of being emailed");
        }

        let maint = tokio::spawn(maintenance(state.clone()));
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| e.to_string())?;

        tracing::info!("shutting down: saving data");
        maint.abort();
        let st = state.clone();
        tokio::task::spawn_blocking(move || {
            st.usage.flush(&st.db);
            st.store.close_all();
        })
        .await
        .map_err(|e| e.to_string())?;
        tracing::info!("shutdown complete");
        Ok(())
    })
}

/// Periodic housekeeping.
async fn maintenance(state: quanta_server::state::AppState) {
    let mut tick = tokio::time::interval(Duration::from_secs(30));
    let mut n: u64 = 0;
    loop {
        tick.tick().await;
        n += 1;
        let st = state.clone();
        let hourly = n.is_multiple_of(120);
        // Check for a due backup 30 s after start and then every 10 minutes.
        let backup_check = n % 20 == 2;
        let r = tokio::task::spawn_blocking(move || {
            st.usage.flush(&st.db);
            st.store.maintain(false);
            st.rate.sweep();
            if backup_check && let Err(e) = quanta_server::backup::run_if_due(&st) {
                tracing::error!("automatic backup failed: {e}");
            }
            if hourly {
                st.store.prune_tombstones();
                let _ = st.db.call_blocking(|c| {
                    let t = quanta_server::db::now();
                    c.execute("DELETE FROM sessions WHERE expires_at < ?1", [t])?;
                    c.execute("DELETE FROM email_tokens WHERE expires_at < ?1", [t])?;
                    c.execute("DELETE FROM oauth_states WHERE expires_at < ?1", [t])?;
                    c.execute("DELETE FROM audit_events WHERE at < ?1", [t - 400 * 86_400])?;
                    Ok(())
                });
            }
        })
        .await;
        if let Err(e) = r {
            tracing::error!("maintenance task failed: {e}");
        }
    }
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
}

fn backup(cfg: Config, out: PathBuf) -> Result<(), String> {
    let state = App::new(cfg)?;
    let n = quanta_server::backup::write(&state, &out)?;
    state.store.close_all();
    println!("backup written to {} ({n} collections)", out.display());
    Ok(())
}

fn healthcheck(cfg: &Config) -> Result<(), String> {
    use std::io::{Read, Write};
    let mut addr = cfg.server.bind;
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
    }
    let timeout = Duration::from_secs(3);
    let mut s = std::net::TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("cannot connect to {addr}: {e}"))?;
    s.set_read_timeout(Some(timeout)).ok();
    s.write_all(b"GET /healthz HTTP/1.0\r\nHost: localhost\r\n\r\n")
        .map_err(|e| e.to_string())?;
    let mut buf = [0u8; 64];
    let n = s.read(&mut buf).map_err(|e| e.to_string())?;
    let line = String::from_utf8_lossy(&buf[..n]);
    if line.starts_with("HTTP/1.1 200") || line.starts_with("HTTP/1.0 200") {
        Ok(())
    } else {
        Err(format!("unhealthy: {}", line.lines().next().unwrap_or("")))
    }
}
