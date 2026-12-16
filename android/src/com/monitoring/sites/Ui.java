package com.monitoring.sites;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.Locale;

/** Tiny view-building and formatting helpers (keeps the app dependency-free). */
final class Ui {
    static final int BG = 0xFFF4F6F8, CARD = 0xFFFFFFFF, TEXT = 0xFF111827, MUTED = 0xFF6B7280,
            RED = 0xFFD32F2F, AMBER = 0xFFD97706, GREEN = 0xFF2E7D32, PRIMARY = 0xFF1D4ED8,
            LINE = 0xFFE5E7EB;

    private static final ZoneOffset GMT8 = ZoneOffset.ofHours(8);
    private static final DateTimeFormatter HM = DateTimeFormatter.ofPattern("h:mm a", Locale.US);
    private static final DateTimeFormatter DHM =
            DateTimeFormatter.ofPattern("d MMM, h:mm a", Locale.US);

    private Ui() {}

    static int dp(Context c, int v) {
        return Math.round(v * c.getResources().getDisplayMetrics().density);
    }

    static TextView text(Context c, String s, int sp, int color, boolean bold) {
        TextView t = new TextView(c);
        t.setText(s);
        t.setTextSize(sp);
        t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        return t;
    }

    static GradientDrawable box(Context c, int fill, int radiusDp, int strokeColor) {
        GradientDrawable g = new GradientDrawable();
        g.setColor(fill);
        g.setCornerRadius(dp(c, radiusDp));
        if (strokeColor != 0) g.setStroke(dp(c, 1), strokeColor);
        return g;
    }

    static LinearLayout card(Context c) {
        LinearLayout l = new LinearLayout(c);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setBackground(box(c, CARD, 12, LINE));
        int p = dp(c, 16);
        l.setPadding(p, p, p, p);
        return l;
    }

    static LinearLayout.LayoutParams lp(int w, int h, Context c, int l, int t, int r, int b) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(w, h);
        p.setMargins(dp(c, l), dp(c, t), dp(c, r), dp(c, b));
        return p;
    }

    static TextView pill(Context c, String s, int color) {
        TextView t = text(c, s, 11, Color.WHITE, true);
        t.setBackground(box(c, color, 20, 0));
        t.setGravity(Gravity.CENTER);
        t.setPadding(dp(c, 8), dp(c, 2), dp(c, 8), dp(c, 2));
        return t;
    }

    static View spacer(Context c, int heightDp) {
        View v = new View(c);
        v.setLayoutParams(new ViewGroup.LayoutParams(1, dp(c, heightDp)));
        return v;
    }

    // ---- formatting -----------------------------------------------------

    static String clock(long ms) {
        if (ms <= 0) return "-";
        return HM.format(Instant.ofEpochMilli(ms).atOffset(GMT8)) + " GMT+8";
    }

    static String dateTime(long ms) {
        if (ms <= 0) return "-";
        return DHM.format(Instant.ofEpochMilli(ms).atOffset(GMT8)) + " GMT+8";
    }

    /** "3d 4h", "2h 15m", "12m", "<1m". */
    static String duration(long ms) {
        long m = Math.max(0, ms) / 60_000;
        if (m < 1) return "<1m";
        long d = m / 1440, h = (m % 1440) / 60, mm = m % 60;
        if (d > 0) return d + "d " + h + "h";
        if (h > 0) return h + "h " + mm + "m";
        return mm + "m";
    }

    static String since(Model.Site s) {
        return s.since > 0 ? "Offline " + duration(System.currentTimeMillis() - s.since) : "Offline";
    }
}
