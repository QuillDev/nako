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

pub static ARROW_LEFT: Icon = Icon {
    name: "nako-arrow-left",
    view: 16.0,
    body: r#"<path d="M12.5 8H3.75M7.25 4.25L3.5 8L7.25 11.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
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

pub static REFRESH: Icon = Icon {
    name: "nako-refresh",
    view: 16.0,
    body: r#"<path d="M12.5 8a4.5 4.5 0 1 1-1.3-3.2M12.5 3.2v2.4h-2.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static DOCS: Icon = Icon {
    name: "nako-docs",
    view: 16.0,
    body: r#"<path d="M3 3.25h3.5a1.5 1.5 0 0 1 1.5 1.5v8.25a1.25 1.25 0 0 0-1.25-1.25H3V3.25ZM13 3.25H9.5A1.5 1.5 0 0 0 8 4.75V13a1.25 1.25 0 0 1 1.25-1.25H13V3.25Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="none"/>"#,
};

pub static FILE_TEXT: Icon = Icon {
    name: "nako-file-text",
    view: 16.0,
    body: r#"<path d="M4 2.5h5.25L12.5 5.75V13a.75.75 0 0 1-.75.75H4A.75.75 0 0 1 3.25 13V3.25A.75.75 0 0 1 4 2.5Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" fill="none"/><path d="M5.5 8h5M5.5 10.5h3.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>"#,
};

pub static KEY: Icon = Icon {
    name: "nako-key",
    view: 16.0,
    body: r#"<circle cx="5.75" cy="7.5" r="2.75" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M8.1 8.9L13.25 14M11.2 11.95L12.95 10.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>"#,
};

pub static EYE: Icon = Icon {
    name: "nako-eye",
    view: 16.0,
    body: r#"<path d="M1.75 8s2.25-4 6.25-4 6.25 4 6.25 4-2.25 4-6.25 4-6.25-4-6.25-4Z" stroke="currentColor" stroke-width="1.35" fill="none"/><circle cx="8" cy="8" r="1.75" stroke="currentColor" stroke-width="1.35" fill="none"/>"#,
};

pub static EYE_OFF: Icon = Icon {
    name: "nako-eye-off",
    view: 16.0,
    body: r#"<path d="M2.5 2.5l11 11M6.5 4.25A6.7 6.7 0 0 1 8 4c4 0 6.25 4 6.25 4a11.3 11.3 0 0 1-1.9 2.35M4.1 5.65A11.3 11.3 0 0 0 1.75 8s2.25 4 6.25 4a6.5 6.5 0 0 0 2.35-.45" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static COPY: Icon = Icon {
    name: "nako-copy",
    view: 16.0,
    body: r#"<rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.5" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M3.75 10.5H3.5a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static CHECK: Icon = Icon {
    name: "nako-check",
    view: 16.0,
    body: r#"<path d="M3.25 8.5L6.5 11.75L12.75 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static STAR: Icon = Icon {
    name: "nako-star",
    view: 16.0,
    body: r#"<path d="M8 2.25l1.75 3.55 3.9.57-2.82 2.75.67 3.88L8 11.15 4.5 13l.67-3.88-2.82-2.75 3.9-.57L8 2.25Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#,
};

pub static STAR_FILLED: Icon = Icon {
    name: "nako-star-filled",
    view: 16.0,
    body: r#"<path d="M8 2.25l1.75 3.55 3.9.57-2.82 2.75.67 3.88L8 11.15 4.5 13l.67-3.88-2.82-2.75 3.9-.57L8 2.25Z" fill="currentColor"/>"#,
};

pub static SLIDERS: Icon = Icon {
    name: "nako-sliders",
    view: 16.0,
    body: r#"<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="5.5" cy="4.5" r="1.4" fill="currentColor"/><circle cx="10.5" cy="8" r="1.4" fill="currentColor"/><circle cx="7" cy="11.5" r="1.4" fill="currentColor"/>"#,
};

pub static USER: Icon = Icon {
    name: "nako-user",
    view: 16.0,
    body: r#"<circle cx="8" cy="5.25" r="2.5" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M3 13.25c.75-2.3 2.55-3.5 5-3.5s4.25 1.2 5 3.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static SPARKLES: Icon = Icon {
    name: "nako-sparkles",
    view: 16.0,
    body: r#"<path d="M8 2l1.2 3.8L13 7l-3.8 1.2L8 12l-1.2-3.8L3 7l3.8-1.2L8 2Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#,
};

pub static ALERT: Icon = Icon {
    name: "nako-alert",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M8 5v3.5M8 10.75h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};

pub static GAUGE: Icon = Icon {
    name: "nako-gauge",
    view: 16.0,
    body: r#"<path d="M3 11a5.5 5.5 0 1 1 10 0M8 8.5l2.5-2.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" fill="none"/>"#,
};

pub static CHART: Icon = Icon {
    name: "nako-chart",
    view: 16.0,
    body: r#"<path d="M2.5 12.5h11M4 10l2.75-3 2.5 1.75L12.5 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static SCROLL: Icon = Icon {
    name: "nako-scroll",
    view: 16.0,
    body: r#"<rect x="3" y="2.5" width="10" height="11" rx="1.5" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M5.5 6h5M5.5 8.5h5M5.5 11h3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>"#,
};

pub static PLUG: Icon = Icon {
    name: "nako-plug",
    view: 16.0,
    body: r#"<path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2.25a3.5 3.5 0 0 1-7 0V5.5ZM8 11.25V14" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static BLOCKS: Icon = Icon {
    name: "nako-blocks",
    view: 16.0,
    body: r#"<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3" fill="none"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3" fill="none"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3" fill="none"/><rect x="9" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3" fill="none"/>"#,
};

pub static MONITOR: Icon = Icon {
    name: "nako-monitor",
    view: 16.0,
    body: r#"<rect x="2" y="3" width="12" height="8" rx="1.25" stroke="currentColor" stroke-width="1.35" fill="none"/><path d="M6 13.25h4M8 11v2.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/>"#,
};

pub static BOXES: Icon = Icon {
    name: "nako-boxes",
    view: 16.0,
    body: r#"<path d="M8 2.25L13 5v6l-5 2.75L3 11V5l5-2.75ZM8 7.75V13.75M3 5l5 2.75L13 5" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#,
};

pub static TRASH: Icon = Icon {
    name: "nako-trash",
    view: 16.0,
    body: r#"<path d="M3 4.5h10M6 4.5V3.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75V4.5M4.5 4.5l.6 8.25a1 1 0 0 0 1 .95h3.8a1 1 0 0 0 1-.95l.6-8.25" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static FOLDER: Icon = Icon {
    name: "nako-folder",
    view: 16.0,
    body: r#"<path d="M2.25 4.25a1 1 0 0 1 1-1h3l1.35 1.5h5.15a1 1 0 0 1 1 1v6.25a1 1 0 0 1-1 1H3.25a1 1 0 0 1-1-1V4.25Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#,
};

pub static DOTS: Icon = Icon {
    name: "nako-dots",
    view: 16.0,
    body: r#"<circle cx="3.75" cy="8" r="1.1" fill="currentColor"/><circle cx="8" cy="8" r="1.1" fill="currentColor"/><circle cx="12.25" cy="8" r="1.1" fill="currentColor"/>"#,
};

pub static TERMINAL: Icon = Icon {
    name: "nako-terminal",
    view: 16.0,
    body: r#"<path d="M3.25 4.75L6.5 8L3.25 11.25M8 11.25h4.75" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#,
};

pub static SUN_MOON: Icon = Icon {
    name: "nako-theme",
    view: 16.0,
    body: r#"<circle cx="8" cy="8" r="4.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M8 3.5a4.5 4.5 0 0 1 0 9V3.5z" fill="currentColor"/>"#,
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
