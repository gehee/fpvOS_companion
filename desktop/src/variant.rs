//! The two apps this one program is: "fpvOS Companion", on the live page, and
//! "fpvOS Companion Next", on the `next` branch's (/next/). The executable's
//! name says which, so a release compiles once and packages the same program
//! twice (tools/bundle-next.sh, next.conf.json).
//!
//! They install side by side: each has its own identifier, so its own page
//! storage and its own single instance. Links (fpvos-companion://) stay the
//! live app's.

use std::path::Path;

pub struct Variant {
    pub name: &'static str,
    pub page: &'static str,
    identifier: &'static str,
    /// macOS: the socket a second start finds the open app by (handover.rs)
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub socket: &'static str,
    /// the app fpvos-companion:// links open
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub links: bool,
}

const LIVE: Variant = Variant {
    name: "fpvOS Companion",
    page: crate::LIVE_PAGE,
    identifier: "io.github.gehee.fpvos-flasher",
    socket: "io.github.gehee.fpvos-companion.sock",
    links: true,
};

const NEXT: Variant = Variant {
    name: "fpvOS Companion Next",
    page: crate::NEXT_PAGE,
    identifier: "io.github.gehee.fpvos-companion-next",
    socket: "io.github.gehee.fpvos-companion-next.sock",
    links: false,
};

/// The app an executable of this name is: `fpvos-companion-next` as packaged,
/// `fpvOS Companion Next.exe` in the Windows zip.
fn of(exe: &Path) -> &'static Variant {
    let stem = exe.file_stem().map(|s| s.to_string_lossy().to_lowercase().replace(' ', "-")).unwrap_or_default();
    if stem.starts_with("fpvos-companion-next") { &NEXT } else { &LIVE }
}

pub fn current() -> &'static Variant {
    static CURRENT: std::sync::OnceLock<&'static Variant> = std::sync::OnceLock::new();
    CURRENT.get_or_init(|| std::env::current_exe().map_or(&LIVE, |exe| of(&exe)))
}

impl Variant {
    /// The configuration built in is the live app's (tauri.conf.json).
    pub fn apply(&self, config: &mut tauri::Config) {
        config.product_name = Some(self.name.into());
        config.identifier = self.identifier.into();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_executables_name_says_which_app() {
        for live in [
            "/Applications/fpvOS Companion.app/Contents/MacOS/fpvos-companion",
            "/usr/bin/fpvos-companion",
            "fpvOS Companion.exe",
            // the folder is not the name
            "/home/a/fpvos-companion-next/fpvos-companion",
        ] {
            assert_eq!(of(Path::new(live)).name, LIVE.name, "{live}");
        }
        for next in [
            "/Applications/fpvOS Companion Next.app/Contents/MacOS/fpvos-companion-next",
            "/usr/bin/fpvos-companion-next",
            "fpvos-companion-next.exe",
            "fpvOS Companion Next.exe",
        ] {
            assert_eq!(of(Path::new(next)).name, NEXT.name, "{next}");
        }
    }

    /// What the packages say is what the running program says.
    #[test]
    fn the_packages_match() {
        let live: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let next: serde_json::Value = serde_json::from_str(include_str!("../next.conf.json")).unwrap();
        for (conf, app) in [(&live, &LIVE), (&next, &NEXT)] {
            assert_eq!(conf["productName"], app.name);
            assert_eq!(conf["identifier"], app.identifier);
        }
        assert_eq!(of(Path::new(next["mainBinaryName"].as_str().unwrap())).name, NEXT.name);
        // the live app keeps the links
        assert!(next["plugins"].as_object().unwrap()["deep-link"].is_null());
    }
}
