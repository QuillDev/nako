use crate::config::ThemePref;
use crate::icons;
use rune::Color;
use rune_kit::{Kit, KitTheme, PaletteFocus, PaletteSeed};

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

/// Group swatch colors matching `portal/web/src/components/portal/groups.tsx`.
pub fn group_color(name: &str) -> Color {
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

/// Soft pink accent tint for active selections and banners.
pub fn accent_soft(k: &Kit) -> Color {
    k.c.bg_accent.alpha(if k.dark { 0.16 } else { 0.12 })
}

/// Variant of `k` whose `ButtonVariant::Submit` paints a solid destructive red fill with white
/// text (since `rune_kit::ButtonVariant::Danger` uses a neutral surface with red text).
pub fn danger_submit_kit(k: &Kit) -> Kit {
    let mut dk = k.clone();
    dk.c.bg_icon_button_contrast = rgb(0xdc2626);
    dk.c.submit_fg = rgb(0xffffff);
    dk.c.submit_icon = rgb(0xffffff);
    dk
}

/// Subtle user message bubble fill matching `portal/web`.
pub fn user_bubble(k: &Kit) -> Color {
    if k.dark {
        rgb(0x1c1c22)
    } else {
        rgb(0xf0f0f4)
    }
}

/// Builds a cached `KitTheme` that follows `pref` (System / Dark / Light) and caches built `Kit`s.
pub fn nako_theme(pref: ThemePref) -> KitTheme {
    KitTheme::new(move |env| {
        let dark = pref.is_dark(env.dark);
        let kit = nako_kit(dark);
        let kit = if env.increased_contrast {
            kit.increased_contrast()
        } else {
            kit
        };
        if (env.text_scale - 1.0).abs() > f32::EPSILON {
            kit.with_text_scale(env.text_scale)
        } else {
            kit
        }
    })
}

/// Builds a `rune_kit::Kit` seeded with Nako Portal's exact black/white + pink tokens and Lucide glyphs.
pub fn nako_kit(dark: bool) -> Kit {
    let (
        bg,
        card,
        popover,
        secondary,
        accent_surface,
        fg,
        muted_fg,
        faint_fg,
        primary,
        destructive,
        warning,
        success,
        info,
        border,
        border_strong,
        hover,
        pressed,
    ) = if dark {
        (
            rgb(0x09090b),
            rgb(0x111114),
            rgb(0x131317),
            rgb(0x17171b),
            rgb(0x1b1b20),
            rgb(0xececef),
            rgb(0x8e8e99),
            rgb(0x63636e),
            rgb(0xdb2777),
            rgb(0xf87171),
            rgb(0xf59e0b),
            rgb(0x10b981),
            rgb(0x0ea5e9),
            rgb(0xffffff).alpha(0.08),
            rgb(0xffffff).alpha(0.14),
            rgb(0xffffff).alpha(0.06),
            rgb(0xffffff).alpha(0.10),
        )
    } else {
        (
            rgb(0xfbfbfc),
            rgb(0xffffff),
            rgb(0xffffff),
            rgb(0xf1f1f4),
            rgb(0xededf0),
            rgb(0x18181b),
            rgb(0x6b6b76),
            rgb(0x9494a0),
            rgb(0xdb2777),
            rgb(0xdc2626),
            rgb(0xd97706),
            rgb(0x059669),
            rgb(0x0284c7),
            rgb(0x000000).alpha(0.08),
            rgb(0x000000).alpha(0.14),
            rgb(0x000000).alpha(0.05),
            rgb(0x000000).alpha(0.08),
        )
    };

    let seed = PaletteSeed {
        bg,
        fg,
        accent: primary,
    };
    let mut kit = Kit::from_palette_focus(seed, PaletteFocus::Ink);

    // Core surfaces
    kit.c.page = bg;
    kit.c.bg_base = bg;
    kit.c.bg_deep = bg;
    kit.c.layer_01 = card;
    kit.c.layer_02 = secondary;
    kit.c.layer_03 = accent_surface;
    kit.c.surface_base = secondary;
    kit.c.surface_weak = card;
    kit.c.surface_raised = card;
    kit.c.surface_raised_base = card;
    kit.c.surface_raised_hover = accent_surface;
    kit.c.surface_float = popover;
    kit.c.surface_hover = hover;

    // Borders (focus outlines stay neutral; no pink rings)
    kit.c.border_muted = border;
    kit.c.border_weak = border;
    kit.c.border_base = border;
    kit.c.border_strong = border_strong;
    kit.c.border_active = primary;
    kit.c.border_focus = border_strong;

    // Text & icons
    kit.c.text_base = fg;
    kit.c.text_strong = fg;
    kit.c.text_muted = muted_fg;
    kit.c.text_weak = muted_fg;
    kit.c.text_faint = faint_fg;
    kit.c.std_text = fg;
    kit.c.icon_base = fg;
    kit.c.icon_muted = muted_fg;
    kit.c.icon_faint = faint_fg;
    kit.c.icon_weaker = muted_fg;
    kit.c.std_icon = muted_fg;

    // Accent & interactive states
    kit.c.bg_accent = primary;
    kit.c.bg_icon_button_contrast = primary;
    kit.c.text_accent = primary;
    kit.c.icon_accent = primary;
    kit.c.submit_fg = rgb(0xffffff);
    kit.c.submit_icon = rgb(0xffffff);
    kit.c.submit_highlight = Color::TRANSPARENT;
    kit.c.submit_hover = rgb(0xffffff).alpha(0.10);
    kit.c.knob = rgb(0xffffff);
    kit.c.knob_on = rgb(0xffffff);
    kit.c.hover = hover;
    kit.c.pressed = pressed;

    // Semantic status tokens
    kit.c.success.fg = success;
    kit.c.success.icon = success;
    kit.c.success.bg = success.alpha(0.14);
    kit.c.success.border = success.alpha(0.32);

    kit.c.warning.fg = warning;
    kit.c.warning.icon = warning;
    kit.c.warning.bg = warning.alpha(0.14);
    kit.c.warning.border = warning.alpha(0.32);

    kit.c.danger.fg = destructive;
    kit.c.danger.icon = destructive;
    kit.c.danger.bg = destructive.alpha(0.14);
    kit.c.danger.border = destructive.alpha(0.32);

    kit.c.info.fg = info;
    kit.c.info.icon = info;
    kit.c.info.bg = info.alpha(0.14);
    kit.c.info.border = info.alpha(0.32);

    // Wire exact Lucide glyphs into every built-in rune-kit widget.
    kit.glyph.check = &icons::CHECK;
    kit.glyph.check_small = &icons::CHECK;
    kit.glyph.chevron_down = &icons::CHEVRON_DOWN;
    kit.glyph.chevron_up = &icons::CHEVRON_UP;
    kit.glyph.caret_right = &icons::CHEVRON_RIGHT;
    kit.glyph.triangle_down = &icons::CHEVRON_DOWN;
    kit.glyph.triangle_right = &icons::CHEVRON_RIGHT;
    kit.glyph.close = &icons::CLOSE;
    kit.glyph.clear = &icons::CLOSE;
    kit.glyph.copy = &icons::COPY;
    kit.glyph.search = &icons::SEARCH;
    kit.glyph.lock = &icons::LOCK;
    kit.glyph.eye = &icons::EYE;
    kit.glyph.eye_off = &icons::EYE_OFF;
    kit.glyph.circle_x = &icons::CIRCLE_X;

    // Softer, ERP-inspired corner radii across controls.
    kit.radius = rune_kit::Radius {
        xs: 4.0,
        sm: 6.0,
        md: 10.0,
        lg: 12.0,
        xl: 16.0,
    };

    // Pill-rounded inputs and buttons across every control (matching ERP's 16px+ rounded-xl feel).
    kit.metrics.field = Some(rune_kit::FieldMetrics {
        height: 34.0,
        large_height: 36.0,
        padding_x: 14.0,
        radius: 18.0,
        ..rune_kit::FieldMetrics::kit(&kit)
    });
    kit.metrics.text_area = Some(rune_kit::TextAreaMetrics {
        padding: 12.0,
        ..rune_kit::TextAreaMetrics::kit(&kit)
    });
    kit.metrics.button = Some(rune_kit::BySize {
        mini: rune_kit::ButtonMetrics {
            height: 18.0,
            padding_x: 8.0,
            radius: 9.0,
            icon: 12.0,
        },
        small: rune_kit::ButtonMetrics {
            height: 24.0,
            padding_x: 11.0,
            radius: 12.0,
            icon: 14.0,
        },
        regular: rune_kit::ButtonMetrics {
            height: 28.0,
            padding_x: 14.0,
            radius: 14.0,
            icon: 16.0,
        },
        large: rune_kit::ButtonMetrics {
            height: 34.0,
            padding_x: 16.0,
            radius: 17.0,
            icon: 16.0,
        },
        extra_large: rune_kit::ButtonMetrics {
            height: 40.0,
            padding_x: 20.0,
            radius: 20.0,
            icon: 16.0,
        },
    });
    kit.metrics.icon_button = Some(rune_kit::BySize {
        mini: rune_kit::IconButtonMetrics {
            size: 16.0,
            radius: 8.0,
            icon: 12.0,
        },
        small: rune_kit::IconButtonMetrics {
            size: 20.0,
            radius: 10.0,
            icon: 16.0,
        },
        regular: rune_kit::IconButtonMetrics {
            size: 24.0,
            radius: 12.0,
            icon: 16.0,
        },
        large: rune_kit::IconButtonMetrics {
            size: 28.0,
            radius: 14.0,
            icon: 16.0,
        },
        extra_large: rune_kit::IconButtonMetrics {
            size: 36.0,
            radius: 18.0,
            icon: 18.0,
        },
    });
    kit.metrics.segmented = Some(rune_kit::SegmentedMetrics {
        radius: 14.0,
        ..rune_kit::SegmentedMetrics::kit(&kit)
    });

    // Slimmer progress bars matching portal/web usage bars.
    kit.metrics.progress = Some(rune_kit::ProgressMetrics {
        height: 5.0,
        border_width: 0.0,
        fill_radius: 999.0,
    });

    kit
}
