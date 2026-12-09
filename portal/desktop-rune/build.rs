fn main() {
    // The exe's own icon, the one Explorer, shortcuts and pinned taskbar spots show.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        embed_resource::compile("app-icon.rc", embed_resource::NONE).manifest_optional().unwrap();
    }
}
