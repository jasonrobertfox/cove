// Native MSVC release runners ship the Windows SDK. Find its resource
// compiler without requiring Visual Studio tools on an end user's PC.
use std::{env, path::PathBuf, process::Command};
fn main() {
    println!("cargo:rerun-if-changed=assets/cove.ico");
    println!("cargo:rerun-if-changed=assets/cove.rc");
    if env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") || !cfg!(windows) {
        return;
    }
    let sdk = PathBuf::from(env::var_os("ProgramFiles(x86)").unwrap()).join("Windows Kits/10/bin");
    let mut tools: Vec<_> = std::fs::read_dir(sdk)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join("x64/rc.exe"))
        .filter(|p| p.exists())
        .collect();
    tools.sort();
    let tool = tools.pop().unwrap_or_else(|| "rc.exe".into());
    let res = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("cove.res");
    let status = Command::new(tool)
        .args(["/nologo", "/fo"])
        .arg(&res)
        .arg("assets/cove.rc")
        .status()
        .expect("Missing Windows SDK resource compiler");
    assert!(status.success(), "Could not build the Windows icon");
    println!("cargo:rustc-link-arg-bin=cove={}", res.display());
}
