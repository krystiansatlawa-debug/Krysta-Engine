// GPL-3.0; CLI adapter for the unmodified Efxlve save-path module.
mod ludusavi;
mod companion;
mod perf { pub(crate) fn write_line_global(_line: &str) {} }
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() == 1 && args[0] == "installed-games" {
        let games: Vec<_> = companion::scan::uninstall_games().into_iter()
            .filter(|game| game.installed && !game.install_path.is_empty())
            .collect();
        println!("{}", serde_json::to_string(&games).expect("serialize games"));
        return;
    }
    if args.len() != 3 {
        eprintln!("Usage: efxlve-save-helper <store::id> <title> <install-dir>");
        std::process::exit(2);
    }
    let install = if args[2].is_empty() { None } else { Some(args[2].as_str()) };
    let result = ludusavi::save_path(&args[0], Some(&args[1]), install);
    println!("{}", serde_json::to_string(&result).expect("serialize path"));
}
