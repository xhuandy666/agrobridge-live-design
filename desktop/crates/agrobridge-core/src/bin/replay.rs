use std::{env, path::PathBuf, process::ExitCode};

#[tokio::main]
async fn main() -> ExitCode {
    let paths: Vec<_> = env::args_os().skip(1).map(PathBuf::from).collect();
    let [pcm, out] = paths.as_slice() else {
        eprintln!("Usage: agrobridge-replay <24kHz-mono-s16le.pcm> <private-output-dir>");
        eprintln!("Reads the API credential from stdin. Optionally set AGROBRIDGE_TEAM_WS.");
        return ExitCode::FAILURE;
    };
    match agrobridge_core::replay::run(pcm, out, env::var("AGROBRIDGE_TEAM_WS").ok()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
