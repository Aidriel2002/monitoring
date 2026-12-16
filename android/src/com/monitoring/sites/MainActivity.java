package com.monitoring.sites;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.Toast;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity implements Repo.Listener, SettingsTab.Host {
    private static final String[] TITLES = {"Dashboard", "Offline", "All sites", "Settings"};

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final List<Tab> tabs = new ArrayList<>();
    private final TextView[] tabButtons = new TextView[4];
    private Repo repo;
    private FrameLayout content;
    private TextView banner, refreshBtn;
    private ProgressBar spinner;
    private int current = 0;

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            repo.autoCheck();
            reschedule();
        }
    };

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        Store.init(this);
        if (Store.session() == null) {
            goToLogin();
            return;
        }
        // Hide from screenshots and the recent-apps preview.
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE,
                WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setStatusBarColor(0xFF1E40AF);
        repo = Repo.get(this);

        tabs.add(new DashboardTab(this, repo));
        tabs.add(new OfflineTab(this, repo));
        tabs.add(new SitesTab(this, repo));
        tabs.add(new SettingsTab(this, repo, this));
        setContentView(buildLayout());
        select(0);
    }

    private View buildLayout() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Ui.BG);

        // Top bar
        LinearLayout bar = new LinearLayout(this);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(Ui.PRIMARY);
        int pad = Ui.dp(this, 16);
        bar.setPadding(pad, Ui.dp(this, 12), pad, Ui.dp(this, 12));
        TextView title = Ui.text(this, "Multifactors Sales Monitoring", 16, Color.WHITE, true);
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(title, new LinearLayout.LayoutParams(0, -2, 1f));
        spinner = new ProgressBar(this, null, android.R.attr.progressBarStyleSmall);
        spinner.setVisibility(View.INVISIBLE);
        bar.addView(spinner, Ui.lp(Ui.dp(this, 20), Ui.dp(this, 20), this, 8, 0, 0, 0));
        refreshBtn = Ui.text(this, "Refresh", 13, Color.WHITE, true);
        refreshBtn.setBackground(Ui.box(this, 0xFF1E40AF, 8, 0));
        refreshBtn.setPadding(Ui.dp(this, 10), Ui.dp(this, 6), Ui.dp(this, 10), Ui.dp(this, 6));
        refreshBtn.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { repo.manualRefresh(); }
        });
        bar.addView(refreshBtn, Ui.lp(-2, -2, this, 10, 0, 0, 0));
        root.addView(bar, new LinearLayout.LayoutParams(-1, -2));

        banner = Ui.text(this, "", 12, Color.WHITE, false);
        banner.setBackgroundColor(Ui.AMBER);
        banner.setPadding(pad, Ui.dp(this, 6), pad, Ui.dp(this, 6));
        banner.setVisibility(View.GONE);
        root.addView(banner, new LinearLayout.LayoutParams(-1, -2));

        content = new FrameLayout(this);
        root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1f));

        // Bottom tab bar
        LinearLayout nav = new LinearLayout(this);
        nav.setBackgroundColor(Ui.CARD);
        View line = new View(this);
        line.setBackgroundColor(Ui.LINE);
        root.addView(line, new LinearLayout.LayoutParams(-1, 1));
        for (int i = 0; i < 4; i++) {
            final int index = i;
            TextView t = Ui.text(this, TITLES[i], 13, Ui.MUTED, true);
            t.setGravity(Gravity.CENTER);
            t.setPadding(0, Ui.dp(this, 14), 0, Ui.dp(this, 14));
            t.setOnClickListener(new View.OnClickListener() {
                @Override
                public void onClick(View v) { select(index); }
            });
            tabButtons[i] = t;
            nav.addView(t, new LinearLayout.LayoutParams(0, -2, 1f));
        }
        root.addView(nav, new LinearLayout.LayoutParams(-1, -2));
        return root;
    }

    /** Switching tabs only redraws from memory — it never touches the network. */
    private void select(int index) {
        current = index;
        content.removeAllViews();
        content.addView(tabs.get(index).view());
        for (int i = 0; i < 4; i++) {
            tabButtons[i].setTextColor(i == index ? Ui.PRIMARY : Ui.MUTED);
        }
        tabs.get(index).render();
    }

    @Override
    protected void onStart() {
        super.onStart();
        if (repo == null) return;
        repo.setListener(this);
        onChanged();
        repo.autoCheck();
        reschedule();
    }

    @Override
    protected void onStop() {
        super.onStop();
        handler.removeCallbacks(tick); // no timers while in the background
        if (repo != null) repo.setListener(null);
    }

    private void reschedule() {
        handler.removeCallbacks(tick);
        if (repo.loading()) return; // finish() → onChanged() → reschedule()
        long at = repo.nextAutoAt();
        if (at == Long.MAX_VALUE) return;
        handler.postDelayed(tick, Math.max(at - System.currentTimeMillis(), 20_000));
    }

    @Override
    public void onChanged() {
        spinner.setVisibility(repo.loading() ? View.VISIBLE : View.INVISIBLE);
        String err = repo.error();
        if (err != null) {
            banner.setText("Warning: " + err + (repo.data() != null ? " - showing last known data" : ""));
            banner.setVisibility(View.VISIBLE);
        } else {
            banner.setVisibility(View.GONE);
        }
        String notice = repo.takeNotice();
        if (notice != null) Toast.makeText(this, notice, Toast.LENGTH_SHORT).show();

        Model.Data d = repo.data();
        tabButtons[1].setText(d != null && d.down > 0 ? "Offline (" + d.down + ")" : "Offline");
        tabButtons[1].setTextColor(current == 1 ? Ui.PRIMARY : (d != null && d.down > 0 ? Ui.RED : Ui.MUTED));
        tabs.get(current).render();
        reschedule();
    }

    @Override
    public void onLoggedOut() { goToLogin(); }

    @Override
    public void onLogout() {
        // Best effort only: the server session simply expires; tokens are wiped locally.
        repo.logoutLocal();
        goToLogin();
    }

    private void goToLogin() {
        Intent i = new Intent(this, LoginActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        startActivity(i);
        finish();
    }
}
