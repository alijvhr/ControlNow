#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(status) = controlnow::run_relay() {
        std::process::exit(status);
    }
    controlnow::run();
}
