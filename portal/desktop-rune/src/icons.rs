use rune::Icon;

pub static PLUS: Icon = Icon {
    name: "nako-plus",
    view: 16.0,
    body: r#"<path d="M8 3.25V12.75M3.25 8H12.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};

pub static SEARCH: Icon = Icon {
    name: "nako-search",
    view: 16.0,
    body: r#"<circle cx="7" cy="7" r="4.25" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M10.2 10.2L13.25 13.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};

pub static SIDEBAR_LEFT: Icon = Icon {
    name: "nako-sidebar-left",
    view: 16.0,
    body: r#"<rect x="2" y="2.75" width="12" height="10.5" rx="2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M5.75 3V13" stroke="currentColor" stroke-width="1.4"/>"#,
};

pub static PAPERCLIP: Icon = Icon {
    name: "nako-paperclip",
    view: 16.0,
    body: r#"<path d="M11.75 7.5L6.9 12.35a3.1 3.1 0 0 1-4.38-4.38l5.55-5.55a2.05 2.05 0 0 1 2.9 2.9l-5.3 5.3a1 1 0 0 1-1.42-1.42l4.6-4.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static ARROW_UP: Icon = Icon {
    name: "nako-arrow-up",
    view: 16.0,
    body: r#"<path d="M8 12.5V3.75M4.25 7.25L8 3.5L11.75 7.25" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static STOP_SQUARE: Icon = Icon {
    name: "nako-stop",
    view: 16.0,
    body: r#"<rect x="4.25" y="4.25" width="7.5" height="7.5" rx="1.4" fill="currentColor"/>"#,
};

pub static BELL: Icon = Icon {
    name: "nako-bell",
    view: 16.0,
    body: r#"<path d="M11.5 6.2a3.5 3.5 0 0 0-7 0c0 3.2-1.25 4.3-1.25 4.3h9.5S11.5 9.4 11.5 6.2ZM6.6 12.6a1.55 1.55 0 0 0 2.8 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static PIN: Icon = Icon {
    name: "nako-pin",
    view: 16.0,
    body: r#"<path d="M9.6 2.8l3.6 3.6-1.2 1.2-1.4-.4-2.4 2.4.5 2-1.1 1.1-2.5-2.5-2.3 2.3-.7-.7 2.3-2.3-2.5-2.5 1.1-1.1 2 .5 2.4-2.4-.4-1.4 1.2-1.2z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" fill="none"/>"#,
};

pub static ARCHIVE: Icon = Icon {
    name: "nako-archive",
    view: 16.0,
    body: r#"<rect x="2" y="3" width="12" height="3" rx="0.8" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M3.25 6v6.25a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V6M6.5 9h3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static PENCIL: Icon = Icon {
    name: "nako-pencil",
    view: 16.0,
    body: r#"<path d="M11.1 2.6a1.4 1.4 0 0 1 2 2l-7.2 7.2-2.8.8.8-2.8 7.2-7.2z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="none"/>"#,
};

pub static SETTINGS: Icon = Icon {
    name: "nako-settings",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="2.2" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M8 2v1.6M8 12.4V14M2 8h1.6M12.4 8H14M3.75 3.75l1.15 1.15M11.1 11.1l1.15 1.15M12.25 3.75L11.1 4.9M4.9 11.1l-1.15 1.15" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#,
};

pub static EXTERNAL: Icon = Icon {
    name: "nako-external",
    view: 16.0,
    body: r#"<path d="M9.5 3h3.5v3.5M12.75 3.25L7.5 8.5M6.5 4.25H4a1 1 0 0 0-1 1V12a1 1 0 0 0 1 1h6.75a1 1 0 0 0 1-1V9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static CHEVRON_DOWN: Icon = Icon {
    name: "nako-chevron-down",
    view: 16.0,
    body: r#"<path d="M4.25 6.25L8 10L11.75 6.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static CHEVRON_RIGHT: Icon = Icon {
    name: "nako-chevron-right",
    view: 16.0,
    body: r#"<path d="M6.25 4.25L10 8L6.25 11.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static CLOSE: Icon = Icon {
    name: "nako-close",
    view: 16.0,
    body: r#"<path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};

pub static WRENCH: Icon = Icon {
    name: "nako-wrench",
    view: 16.0,
    body: r#"<path d="M10.4 3.1a3.2 3.2 0 0 0-3.8 4.4L3.1 11a1.2 1.2 0 0 0 1.7 1.7l3.5-3.5a3.2 3.2 0 0 0 4.4-3.8l-1.8 1.8-1.4-1.4 1.8-1.8z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="none"/>"#,
};

pub static SUN_MOON: Icon = Icon {
    name: "nako-theme",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M8 3.5a4.5 4.5 0 0 1 0 9V3.5z" fill="currentColor"/>"#,
};

pub static REFRESH: Icon = Icon {
    name: "nako-refresh",
    view: 16.0,
    body: r#"<path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 3.2v2.4h-2.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

/// Thin 10px caption glyphs matching Windows / Nako Portal desktop title bar.
pub static WIN_MINIMIZE: Icon = Icon {
    name: "nako-win-min",
    view: 10.0,
    body: r#"<path d="M0.5 5.5H9.5" stroke="currentColor" stroke-width="1"/>"#,
};

pub static WIN_MAXIMIZE: Icon = Icon {
    name: "nako-win-max",
    view: 10.0,
    body: r#"<rect x="0.75" y="0.75" width="8.5" height="8.5" stroke="currentColor" stroke-width="1" fill="none"/>"#,
};

pub static WIN_CLOSE: Icon = Icon {
    name: "nako-win-close",
    view: 10.0,
    body: r#"<path d="M0.75 0.75L9.25 9.25M9.25 0.75L0.75 9.25" stroke="currentColor" stroke-width="1"/>"#,
};
