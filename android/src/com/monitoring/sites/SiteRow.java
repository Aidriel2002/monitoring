package com.monitoring.sites;

import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.LinearLayout;
import android.widget.TextView;

/** A single site line, reused by the Offline and All-sites lists. */
final class SiteRow extends LinearLayout {
    private final View dot;
    private final TextView title, subtitle, badge;

    SiteRow(Context c) {
        super(c);
        setOrientation(HORIZONTAL);
        setGravity(Gravity.CENTER_VERTICAL);
        int pad = Ui.dp(c, 14);
        setPadding(pad, Ui.dp(c, 10), pad, Ui.dp(c, 10));
        setBackgroundColor(Ui.CARD);

        dot = new View(c);
        addView(dot, Ui.lp(Ui.dp(c, 10), Ui.dp(c, 10), c, 0, 0, 12, 0));

        LinearLayout col = new LinearLayout(c);
        col.setOrientation(VERTICAL);
        title = Ui.text(c, "", 15, Ui.TEXT, true);
        subtitle = Ui.text(c, "", 12, Ui.MUTED, false);
        col.addView(title);
        col.addView(subtitle);
        addView(col, new LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        badge = Ui.pill(c, "", Ui.RED);
        addView(badge);
    }

    void bind(Model.Site s, boolean showProject) {
        Context c = getContext();
        int color = !s.isDown() ? Ui.GREEN : s.isFullyDown() ? Ui.RED : Ui.AMBER;
        dot.setBackground(Ui.box(c, color, 5, 0));
        title.setText(s.name);
        StringBuilder sb = new StringBuilder();
        if (showProject) sb.append(s.project).append(" \u00B7 ");
        if (s.isDown()) {
            sb.append(s.offline).append(" of ").append(s.devices()).append(" devices offline");
            if (!s.province.isEmpty()) sb.append(" \u00B7 ").append(s.province);
            if (s.since > 0) sb.append("\n").append(Ui.since(s)).append(" (since ")
                    .append(Ui.dateTime(s.since)).append(")");
        } else {
            sb.append(s.devices()).append(s.devices() == 1 ? " device" : " devices");
        }
        subtitle.setText(sb.toString());
        badge.setText(!s.isDown() ? "Online" : s.isFullyDown() ? "Offline" : "Partial");
        badge.setBackground(Ui.box(c, color, 20, 0));
    }
}
