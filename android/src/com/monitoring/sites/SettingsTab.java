package com.monitoring.sites;

import android.app.AlertDialog;
import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

final class SettingsTab implements Tab {
    interface Host {
        void onLogout();
    }

    private final Context ctx;
    private final Repo repo;
    private final ScrollView scroll;
    private final TextView lastChecked;

    SettingsTab(final Context ctx, final Repo repo, final Host host) {
        this.ctx = ctx;
        this.repo = repo;
        scroll = new ScrollView(ctx);
        LinearLayout body = new LinearLayout(ctx);
        body.setOrientation(LinearLayout.VERTICAL);
        int p = Ui.dp(ctx, 16);
        body.setPadding(p, p, p, p);
        scroll.addView(body);

        Store.Session s = Store.session();

        // Account
        LinearLayout account = Ui.card(ctx);
        account.addView(Ui.text(ctx, "Account", 13, Ui.MUTED, true));
        account.addView(Ui.text(ctx, s != null && !s.email.isEmpty() ? s.email : "-", 16, Ui.TEXT, true));
        account.addView(Ui.text(ctx, "Role: " + (s != null && !s.role.isEmpty() ? s.role : "-"),
                13, Ui.MUTED, false));
        body.addView(account, Ui.lp(-1, -2, ctx, 0, 0, 0, 12));

        // Server
        LinearLayout server = Ui.card(ctx);
        server.addView(Ui.text(ctx, "Server", 13, Ui.MUTED, true));
        server.addView(Ui.text(ctx, Store.server(), 14, Ui.TEXT, false));
        body.addView(server, Ui.lp(-1, -2, ctx, 0, 0, 0, 12));

        // Refresh interval (fixed)
        LinearLayout refresh = Ui.card(ctx);
        refresh.addView(Ui.text(ctx, "Auto-check (while the app is open)", 13, Ui.MUTED, true));
        refresh.addView(Ui.text(ctx, "Every 10 minutes (fixed)", 15, Ui.TEXT, true),
                Ui.lp(-2, -2, ctx, 0, 4, 0, 4));
        refresh.addView(Ui.text(ctx, "No background activity - the app only checks while it is on "
                + "screen. The server refreshes device status every 10 minutes.", 12, Ui.MUTED, false));
        body.addView(refresh, Ui.lp(-1, -2, ctx, 0, 0, 0, 12));

        // Data
        LinearLayout data = Ui.card(ctx);
        data.addView(Ui.text(ctx, "Data", 13, Ui.MUTED, true));
        lastChecked = Ui.text(ctx, "", 14, Ui.TEXT, false);
        data.addView(lastChecked);
        Button clear = button("Clear cache & reload", Ui.PRIMARY);
        clear.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { repo.clearCacheAndReload(); }
        });
        data.addView(clear, Ui.lp(-1, -2, ctx, 0, 8, 0, 0));
        body.addView(data, Ui.lp(-1, -2, ctx, 0, 0, 0, 12));

        // Logout
        Button logout = button("Log out", Ui.RED);
        logout.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                new AlertDialog.Builder(ctx)
                        .setMessage("Log out and remove saved data from this device?")
                        .setNegativeButton("Cancel", null)
                        .setPositiveButton("Log out", new android.content.DialogInterface.OnClickListener() {
                            @Override
                            public void onClick(android.content.DialogInterface d, int w) {
                                host.onLogout();
                            }
                        }).show();
            }
        });
        body.addView(logout, Ui.lp(-1, -2, ctx, 0, 4, 0, 12));

        TextView ver = Ui.text(ctx, "Multifactors Sales Monitoring " + Config.VERSION_NAME,
                12, Ui.MUTED, false);
        ver.setGravity(Gravity.CENTER);
        body.addView(ver, Ui.lp(-1, -2, ctx, 0, 4, 0, 0));
    }

    private Button button(String label, int color) {
        Button b = new Button(ctx);
        b.setText(label);
        b.setAllCaps(false);
        b.setTextColor(0xFFFFFFFF);
        b.setBackground(Ui.box(ctx, color, 10, 0));
        return b;
    }

    @Override
    public View view() { return scroll; }

    @Override
    public void render() {
        long t = repo.fetchedAt();
        lastChecked.setText(t > 0 ? "Last checked " + Ui.dateTime(t) : "Not checked yet");
    }
}
