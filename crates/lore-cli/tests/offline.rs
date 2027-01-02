#[cfg(unix)]
#[test]
fn offline_indexing_never_spawns_git_or_a_toolchain() {
    use std::{fs, os::unix::fs::PermissionsExt, process::Command};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(root.join("a.c"), "int main(void) {}").unwrap();
    fs::write(root.join("CMakeLists.txt"), "").unwrap();
    for tool in ["git", "scip-clang", "make", "cmake", "meson"] {
        let exe = root.join(tool);
        fs::write(&exe, "#!/bin/sh\n: > \"$MARKER\"\nexit 1\n").unwrap();
        fs::set_permissions(exe, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let marker = root.join("unexpected-exec");
    let output = Command::new(env!("CARGO_BIN_EXE_lore"))
        .args(["index", "--no-run-indexers", "--json"])
        .current_dir(root)
        .env("HOME", root)
        .env("PATH", root)
        .env("MARKER", &marker)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    assert!(!marker.exists());
}
