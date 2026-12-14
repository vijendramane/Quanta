//! `quanta-server`: the Quanta Cloud server.
//!
//! ```text
//! quanta-server serve  [--config quanta.toml]     run the server
//! quanta-server check-config [--config ...]        validate configuration and exit
//! quanta-server backup --out DIR [--config ...]   consistent copy of all data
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
    /// Write a consistent backup of the metadata database and every collection to DIR.
    /// Safe while the server is running only if it is run *inside* the server process via
    /// `docker exec`; otherwise stop the server first.
    Backup {
        #[arg(long)]
        out: PathBuf,
    },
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
    init_logging(&cfg);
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
        let r = tokio::task::spawn_blocking(move || {
            st.usage.flush(&st.db);
            st.store.maintain(false);
            st.rate.sweep();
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
    if out.exists()
        && std::fs::read_dir(&out)
            .map(|mut d| d.next().is_some())
            .unwrap_or(false)
    {
        return Err(format!(
            "{} is not empty; choose a new directory",
            out.display()
        ));
    }
    std::fs::create_dir_all(out.join("collections")).map_err(|e| e.to_string())?;
    let state = App::new(cfg)?;
    state
        .db
        .backup_to(&out.join("quanta.sqlite3"))
        .map_err(|e| e.message)?;
    let n = state
        .store
        .backup_to(&out.join("collections"))
        .map_err(|e| e.message)?;
    state.store.close_all();
    println!("backup written to {} ({n} collections)", out.display());
    Ok(())
}
