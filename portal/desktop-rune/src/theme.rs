use rune::Color;
use rune_kit::{Kit, PaletteFocus, PaletteSeed};

/// Converts a 24-bit sRGB hex integer (`0xRRGGBB`) into Rune's linear `Color`.
pub fn rgb(hex: u32) -> Color {
    let r = ((hex >> 16) & 0xff) as f32 / 255.0;
    let g = ((hex >> 8) & 0xff) as f32 / 255.0;
    let b = (hex & 0xff) as f32 / 255.0;
    Color {
        r: rune::theme::srgb_decode(r),
        g: rune::theme::srgb_decode(g),
        b: rune::theme::srgb_decode(b),
        a: 1.0,
    }
}

/// Canonical Nako Portal palette tokens (from `nakomponents/src/theme.css`).
#[derive(Clone, Copy, Debug)]
pub struct NakoColors {
    pub bg: Color,
    pub sidebar: Color,
    pub card: Color,
    pub popover: Color,
    pub secondary: Color,
    pub accent_surface: Color,
    pub fg: Color,
    pub muted_fg: Color,
    pub faint_fg: Color,
    pub primary: Color,
    pub primary_soft: Color,
    pub primary_fg: Color,
    pub destructive: Color,
    pub border: Color,
    pub border_strong: Color,
    pub hover: Color,
    pub user_bubble: Color,
    pub status_working: Color,
    pub status_needs_you: Color,
    pub status_failed: Color,
    pub status_unread: Color,
    pub status_waiting: Color,
    pub status_online: Color,
}

impl NakoColors {
    pub fn new(dark: bool) -> Self {
        if dark {
            Self {
                bg: rgb(0x09090b),
                sidebar: rgb(0x09090b),
                card: rgb(0x111114),
                popover: rgb(0x131317),
                secondary: rgb(0x17171b),
                accent_surface: rgb(0x1b1b20),
                fg: rgb(0xececef),
                muted_fg: rgb(0x8e8e99),
                faint_fg: rgb(0x63636e),
                primary: rgb(0xdb2777),
                primary_soft: rgb(0xdb2777).alpha(0.16),
                primary_fg: rgb(0xffffff),
                destructive: rgb(0xf87171),
                border: rgb(0xffffff).alpha(0.08),
                border_strong: rgb(0xffffff).alpha(0.14),
                hover: rgb(0xffffff).alpha(0.06),
                user_bubble: rgb(0x1c1c22),
                status_working: rgb(0xdb2777),
                status_needs_you: rgb(0xf59e0b),
                status_failed: rgb(0xf87171),
                status_unread: rgb(0x10b981),
                status_waiting: rgb(0x0ea5e9),
                status_online: rgb(0x10b981),
            }
        } else {
            Self {
                bg: rgb(0xfbfbfc),
                sidebar: rgb(0xfbfbfc),
                card: rgb(0xffffff),
                popover: rgb(0xffffff),
                secondary: rgb(0xf1f1f4),
                accent_surface: rgb(0xededf0),
                fg: rgb(0x18181b),
                muted_fg: rgb(0x6b6b76),
                faint_fg: rgb(0x9494a0),
                primary: rgb(0xdb2777),
                primary_soft: rgb(0xdb2777).alpha(0.12),
                primary_fg: rgb(0xffffff),
                destructive: rgb(0xdc2626),
                border: rgb(0x000000).alpha(0.08),
                border_strong: rgb(0x000000).alpha(0.14),
                hover: rgb(0x000000).alpha(0.05),
                user_bubble: rgb(0xf0f0f4),
                status_working: rgb(0xdb2777),
                status_needs_you: rgb(0xd97706),
                status_failed: rgb(0xdc2626),
                status_unread: rgb(0x059669),
                status_waiting: rgb(0x0284c7),
                status_online: rgb(0x059669),
            }
        }
    }

    pub fn group_color(&self, name: &str) -> Color {
        match name {
            "blue" => rgb(0x3b82f6),
            "green" => rgb(0x22c55e),
            "yellow" => rgb(0xeab308),
            "orange" => rgb(0xf97316),
            "red" => rgb(0xef4444),
            "teal" => rgb(0x14b8a6),
            "purple" => rgb(0xa855f7),
            _ => rgb(0x71717a),
        }
    }
}

/// Builds a `rune_kit::Kit` seeded with Nako Portal's exact black/white + pink tokens.
pub fn nako_kit(dark: bool) -> (Kit, NakoColors) {
    let colors = NakoColors::new(dark);
    let seed = PaletteSeed {
        bg: colors.bg,
        fg: colors.fg,
        accent: colors.primary,
    };
    let mut kit = Kit::from_palette_focus(seed, PaletteFocus::Ink);
    kit.c.page = colors.bg;
    kit.c.bg_base = colors.bg;
    kit.c.bg_deep = colors.card;
    kit.c.layer_01 = colors.card;
    kit.c.layer_02 = colors.secondary;
    kit.c.layer_03 = colors.accent_surface;
    kit.c.surface_base = colors.bg;
    kit.c.surface_raised = colors.card;
    kit.c.surface_float = colors.popover;
    kit.c.surface_hover = colors.hover;
    kit.c.border_muted = colors.border;
    kit.c.border_weak = colors.border;
    kit.c.border_base = colors.border;
    kit.c.border_strong = colors.border_strong;
    kit.c.text_base = colors.fg;
    kit.c.text_strong = colors.fg;
    kit.c.text_muted = colors.muted_fg;
    kit.c.text_weak = colors.muted_fg;
    kit.c.text_faint = colors.faint_fg;
    kit.c.bg_accent = colors.primary;
    kit.c.text_accent = colors.primary;
    kit.c.icon_accent = colors.primary;
    (kit, colors)
}
