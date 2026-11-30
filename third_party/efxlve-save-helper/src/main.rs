// GPL-3.0; CLI adapter for the unmodified Efxlve save-path module.
mod ludusavi;
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() != 3 {
        eprintln!("Usage: efxlve-save-helper <store::id> <title> <install-dir>");
        std::process::exit(2);
    }
    let install = if args[2].is_empty() { None } else { Some(args[2].as_str()) };
    let result = ludusavi::save_path(&args[0], Some(&args[1]), install);
    println!("{}", serde_json::to_string(&result).expect("serialize path"));
}
