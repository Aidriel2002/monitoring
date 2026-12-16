package com.monitoring.sites;

import android.content.Context;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;

final class OfflineTab implements Tab {
    private final Context ctx;
    private final Repo repo;
    private final FrameLayout root;
    private final TextView empty;
    private final List<Model.Site> items = new ArrayList<>();
    private final BaseAdapter adapter;

    OfflineTab(Context ctx, Repo repo) {
        this.ctx = ctx;
        this.repo = repo;
        root = new FrameLayout(ctx);

        ListView list = new ListView(ctx);
        list.setDivider(new android.graphics.drawable.ColorDrawable(Ui.LINE));
        list.setDividerHeight(1);
        adapter = new BaseAdapter() {
            @Override
            public int getCount() { return items.size(); }

            @Override
            public Object getItem(int i) { return items.get(i); }

            @Override
            public long getItemId(int i) { return items.get(i).id; }

            @Override
            public View getView(int i, View convert, ViewGroup parent) {
                SiteRow row = convert instanceof SiteRow ? (SiteRow) convert : new SiteRow(OfflineTab.this.ctx);
                row.bind(items.get(i), true);
                return row;
            }
        };
        list.setAdapter(adapter);
        root.addView(list);

        empty = Ui.text(ctx, "", 15, Ui.MUTED, false);
        empty.setGravity(Gravity.CENTER);
        root.addView(empty, new FrameLayout.LayoutParams(-1, -1));
    }

    @Override
    public View view() { return root; }

    @Override
    public void render() {
        items.clear();
        Model.Data d = repo.data();
        if (d != null) items.addAll(d.offline);
        adapter.notifyDataSetChanged();
        if (d == null) {
            empty.setText(repo.error() != null ? repo.error() : "Loading sites...");
        } else if (items.isEmpty()) {
            empty.setText("No offline sites");
        }
        empty.setVisibility(items.isEmpty() ? View.VISIBLE : View.GONE);
    }
}
