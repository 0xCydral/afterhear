// A console window would pop up beside the app in release builds.
#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

fn main() {
    afterhear_lib::run()
}
