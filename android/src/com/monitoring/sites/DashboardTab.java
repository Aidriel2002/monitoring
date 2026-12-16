package com.monitoring.sites;

import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

final class DashboardTab implements Tab {
    private final Context ctx;
    private final Repo repo;
    private final ScrollView scroll;
    private final LinearLayout body;

    DashboardTab(Context ctx, Repo repo) {
        this.ctx = ctx;
        this.repo = repo;
        scroll = new ScrollView(ctx);
        body = new LinearLayout(ctx);
        body.setOrientation(LinearLayout.VERTICAL);
        int p = Ui.dp(ctx, 16);
        body.setPadding(p, p, p, p);
        scroll.addView(body);
    }

    @Override
    public View view() { return scroll; }

    @Override
    public void render() {
        body.removeAllViews();
        Model.Data d = repo.data();
        if (d == null) {
            String msg = repo.error() != null ? repo.error() : "Loading sites...";
            TextView t = Ui.text(ctx, msg, 15, Ui.MUTED, false);
            t.setGravity(Gravity.CENTER);
            body.addView(t, Ui.lp(-1, -2, ctx, 0, 48, 0, 0));
            return;
        }

        // Hero: how many sites are down.
        LinearLayout hero = Ui.card(ctx);
        hero.setGravity(Gravity.CENTER_HORIZONTAL);
        int color = d.down > 0 ? Ui.RED : Ui.GREEN;
        hero.addView(Ui.text(ctx, String.valueOf(d.down), 64, color, true));
        hero.addView(Ui.text(ctx, d.down == 1 ? "site down" : "sites down", 16, Ui.TEXT, true));
        String sub = d.down == 0
                ? "All " + d.total + " sites are online"
                : d.fullyDown + " fully offline \u00B7 " + d.partiallyDown() + " partially offline";
        hero.addView(Ui.text(ctx, sub, 13, Ui.MUTED, false));
        body.addView(hero, Ui.lp(-1, -2, ctx, 0, 0, 0, 12));

        // Stat row.
        LinearLayout row = new LinearLayout(ctx);
        addStat(row, "Total", d.total, Ui.TEXT, 0, 6);
        addStat(row, "Online", d.total - d.down, Ui.GREEN, 3, 3);
        addStat(row, "Partial", d.partiallyDown(), Ui.AMBER, 6, 0);
        body.addView(row, Ui.lp(-1, -2, ctx, 0, 0, 0, 16));

        // Projects with outages.
        body.addView(Ui.text(ctx, "Projects with outages", 14, Ui.MUTED, true),
                Ui.lp(-2, -2, ctx, 4, 0, 0, 8));
        int shown = 0;
        LinearLayout list = Ui.card(ctx);
        for (Model.Project p : d.projects) {
            if (p.down == 0) continue;
            LinearLayout r = new LinearLayout(ctx);
            r.setGravity(Gravity.CENTER_VERTICAL);
            TextView name = Ui.text(ctx, p.name, 15, Ui.TEXT, false);
            r.addView(name, new LinearLayout.LayoutParams(0, -2, 1f));
            r.addView(Ui.pill(ctx, p.down + " / " + p.sites.size() + " down", Ui.RED));
            list.addView(r, Ui.lp(-1, -2, ctx, 0, shown == 0 ? 0 : 10, 0, 0));
            shown++;
        }
        if (shown == 0) {
            list.addView(Ui.text(ctx, "No project has an outage.", 14, Ui.MUTED, false));
        }
        body.addView(list);

        if (d.degraded) {
            body.addView(Ui.text(ctx,
                    "Some data may be delayed (provider limit). Showing last known status.",
                    12, Ui.AMBER, false), Ui.lp(-2, -2, ctx, 4, 12, 0, 0));
        }
        long checked = repo.fetchedAt();
        body.addView(Ui.text(ctx, "Checked " + Ui.clock(checked) + "  \u00B7  data from "
                + Ui.clock(d.at > 0 ? d.at : checked), 12, Ui.MUTED, false),
                Ui.lp(-2, -2, ctx, 4, 12, 0, 0));
    }

    private void addStat(LinearLayout row, String label, int value, int color, int leftDp,
                         int rightDp) {
        LinearLayout c = Ui.card(ctx);
        c.setGravity(Gravity.CENTER_HORIZONTAL);
        c.addView(Ui.text(ctx, String.valueOf(value), 22, color, true));
        c.addView(Ui.text(ctx, label, 12, Ui.MUTED, false));
        LinearLayout.LayoutParams p = Ui.lp(0, -2, ctx, leftDp, 0, rightDp, 0);
        p.weight = 1f;
        row.addView(c, p);
    }
}
