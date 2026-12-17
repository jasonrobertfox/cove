#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod network;
mod protocol;
mod store;
mod ui;

use anyhow::{Context, Result, bail, ensure};
use directories::ProjectDirs;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{net::TcpListener, sync::Notify, time::sleep};
use zeroize::Zeroize;

fn show_error(msg: &str) {
    eprintln!("Cove: {msg}");
    #[cfg(all(windows, not(debug_assertions)))]
    if !std::env::args_os().any(|s| s == "--headless") {
        #[link(name = "user32")]
        unsafe extern "system" {
            fn MessageBoxW(
                hwnd: *mut std::ffi::c_void,
                text: *const u16,
                title: *const u16,
                style: u32,
            ) -> i32;
        }
        let message: Vec<u16> = msg.encode_utf16().chain([0]).collect();
        let title: Vec<u16> = "Cove".encode_utf16().chain([0]).collect();
        // Both wide strings are NUL terminated and live through the call.
        unsafe {
            MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), 16);
        }
    }
}
fn main() {
    if let Err(e) = run() {
        show_error(&format!("{e:#}"));
        std::process::exit(1)
    }
}

fn launch(url: &str, headless: bool) -> Result<()> {
    let (port, token) = url
        .strip_prefix("http://127.0.0.1:")
        .and_then(|s| s.split_once("/#"))
        .context("Invalid launch link")?;
    ensure!(
        port.parse::<u16>()? > 0
            && token.len() == 43
            && token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'),
        "Invalid launch link"
    );
    if headless {
        println!("{url}")
    } else {
        webbrowser::open(url).context("Set a default web browser, then reopen Cove.")?
    }
    Ok(())
}
fn private_dir(dir: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        builder.mode(0o700);
        builder.recursive(true).create(dir)?;
        ensure!(
            fs::metadata(dir)?.mode() & 0o077 == 0,
            "The Cove profile must be private (0700). Choose another directory with --data-dir."
        );
    }
    #[cfg(not(unix))]
    builder.recursive(true).create(dir)?;
    Ok(())
}

#[tokio::main(worker_threads = 3)]
async fn run() -> Result<()> {
    let mut dir = None;
    let mut port = None;
    let mut headless = false;
    let mut relay_only = false;
    let mut args = std::env::args_os().skip(1);
    while let Some(arg) = args.next() {
        match arg.to_str().unwrap_or("") {
            "--headless" => headless = true,
            "--relay-only" => relay_only = true,
            "--data-dir" => dir = Some(PathBuf::from(args.next().context("Missing directory")?)),
            "--local-port" => {
                port = Some(
                    args.next()
                        .context("Missing port")?
                        .to_string_lossy()
                        .parse::<u16>()?,
                )
            }
            "--version" => {
                println!("Cove {}", env!("CARGO_PKG_VERSION"));
                return Ok(());
            }
            "--help" => {
                println!(
                    "cove [--headless] [--relay-only] [--data-dir PRIVATE_FOLDER] [--local-port TEST_PORT]"
                );
                return Ok(());
            }
            s if s.starts_with("-psn_") => {}
            _ => bail!("Unrecognized argument. See --help."),
        }
    }
    ensure!(
        port.is_none_or(|p| p >= 1024 && dir.is_some()),
        "Loopback tests require a separate --data-dir and port above 1023"
    );
    let dir = match dir {
        Some(custom) => custom,
        None => ProjectDirs::from("com", "CoveChat", "CoveChat")
            .context("No user data directory")?
            .data_local_dir()
            .to_path_buf(),
    };
    private_dir(&dir)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("running.lock"))?;
    let session = dir.join("session");
    if lock.try_lock().is_err() {
        for _ in 0..40 {
            if let Ok(url) = fs::read_to_string(&session) {
                if !url.is_empty() {
                    return launch(&url, headless);
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
        bail!("Cove is already starting. Try again in a moment.")
    }
    fs::write(&session, "")?;
    let (db, mut secret) = store::Store::open(&dir.join("cove.sqlite3"), port)?;
    ensure!(
        !relay_only || port.is_none(),
        "Choose either relay or local testing"
    );
    let ep = network::bind(secret, port, relay_only).await?;
    secret.zeroize();
    let node = network::Node::new(db, ep, port.is_some());
    let sock = TcpListener::bind("127.0.0.1:0").await?;
    let host = sock.local_addr()?.to_string();
    let token = protocol::random();
    let url = format!("http://{host}/#{token}");
    let quit = Arc::new(Notify::new());
    let last_seen = Arc::new(Mutex::new(Instant::now()));
    let app = ui::router(ui::Ui {
        node: node.clone(),
        host,
        token,
        quit: quit.clone(),
        last_seen: last_seen.clone(),
    });
    let service = node.clone();
    tokio::spawn(async move { service.accept().await });
    let server = tokio::spawn(async move { axum::serve(sock, app).await });
    fs::write(&session, &url)?;
    let opened = launch(&url, headless);
    if opened.is_ok() {
        tokio::select! {
            _=quit.notified()=>{},
            Ok(())=tokio::signal::ctrl_c()=>{},
            _=async{
                loop{
                    sleep(Duration::from_secs(15)).await;
                    if last_seen.lock().unwrap().elapsed()>Duration::from_secs(180){break}
                }
            },if !headless=>{}
        }
    }
    fs::write(&session, "")?;
    sleep(Duration::from_millis(180)).await;
    server.abort();
    node.close().await;
    drop(lock);
    opened
}

#[cfg(test)]
mod tests {
    #[test]
    fn malformed_or_foreign_addresses_cannot_be_forwarded() {
        for url in ["http://127.0.0.1", "https://example.org", "cove:unknown"] {
            assert!(crate::network::parse_peer(url).is_err());
            assert!(super::launch(url, true).is_err());
        }
    }
}
