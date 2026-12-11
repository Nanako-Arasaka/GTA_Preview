mod adapters;
mod chase;
mod mock;
mod mock_sensors;
mod protocol;
mod publish;
mod sensors;
mod state;
mod transport;

use std::{path::PathBuf, sync::Arc};
use tokio::{
    net::TcpListener,
    sync::{watch, RwLock},
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let address = std::env::var("PREVIEW_BIND").unwrap_or_else(|_| "127.0.0.1:9001".into());
    let hz: f64 = std::env::var("PREVIEW_HZ")
        .unwrap_or_else(|_| "30".into())
        .parse()?;
    if !hz.is_finite() || !(1.0..=60.0).contains(&hz) {
        return Err("PREVIEW_HZ must be between 1 and 60".into());
    }
    let mock_enabled = std::env::var("PREVIEW_MOCK").unwrap_or_else(|_| "1".into()) != "0";
    let config_path = std::env::var_os("PREVIEW_SENSOR_CONFIG").map(PathBuf::from);
    let config = match &config_path {
        Some(path) => tokio::fs::read_to_string(path)
            .await
            .map_err(|err| format!("Cannot read sensor config {}: {err}", path.display()))?,
        None => sensors::DEFAULT_CONFIG.to_owned(),
    };
    let slots =
        sensors::parse_config(&config).map_err(|err| format!("Invalid sensor config: {err}"))?;
    let store = Arc::new(RwLock::new(state::Store::new(mock_enabled, slots)));
    if let Some(path) = config_path {
        tokio::spawn(sensors::watch_config(path, config, store.clone()));
    }
    let initial = publish::Published::initial(&store.read().await.snapshot)?;
    let (tx, rx) = watch::channel(Arc::new(initial));
    tokio::spawn(publish::run(store.clone(), hz, tx));
    tokio::spawn(mock::run(store.clone()));
    if std::env::var("PREVIEW_CHASE_DEMO").as_deref() == Ok("1") {
        tokio::spawn(chase::run_demo(store.clone()));
    }
    let listener = TcpListener::bind(&address).await?;
    println!("GTA Preview: ws://{address}/stream | ingest: ws://{address}/ingest | {hz} Hz | mock={mock_enabled}");
    loop {
        tokio::select! {
            result = listener.accept() => {
                let (stream, peer) = result?;
                let store = store.clone();
                let snapshots = rx.clone();
                tokio::spawn(async move {
                    if let Err(error) = transport::serve(stream, store, snapshots).await { eprintln!("client {peer}: {error}"); }
                });
            }
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    Ok(())
}
