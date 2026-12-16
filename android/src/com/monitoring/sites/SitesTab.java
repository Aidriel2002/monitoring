package com.monitoring.sites;

import android.content.Context;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseExpandableListAdapter;
import android.widget.EditText;
import android.widget.ExpandableListView;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Projects (expandable) → sites, with a local search box. No network use. */
final class SitesTab implements Tab {
    private final Context ctx;
    private final Repo repo;
    private final LinearLayout root;
    private final EditText search;
    private final ExpandableListView list;
    private final TextView empty;
    private final List<Model.Project> shown = new ArrayList<>();
    private final BaseExpandableListAdapter adapter;
    private String query = "";

    SitesTab(Context ctx, Repo repo) {
        this.ctx = ctx;
        this.repo = repo;
        root = new LinearLayout(ctx);
        root.setOrientation(LinearLayout.VERTICAL);

        search = new EditText(ctx);
        search.setHint("Search sites or projects");
        search.setSingleLine(true);
        search.setInputType(InputType.TYPE_CLASS_TEXT);
        search.setTextSize(15);
        search.setBackground(Ui.box(ctx, Ui.CARD, 10, Ui.LINE));
        int p = Ui.dp(ctx, 12);
        search.setPadding(p, p, p, p);
        search.addTextChangedListener(new TextWatcher() {
            @Override
            public void beforeTextChanged(CharSequence s, int a, int b, int c) {}

            @Override
            public void onTextChanged(CharSequence s, int a, int b, int c) {}

            @Override
            public void afterTextChanged(Editable e) {
                query = e.toString().trim().toLowerCase(Locale.ROOT);
                render();
            }
        });
        root.addView(search, Ui.lp(-1, -2, ctx, 12, 12, 12, 8));

        list = new ExpandableListView(ctx);
        list.setGroupIndicator(null);
        list.setDivider(new android.graphics.drawable.ColorDrawable(Ui.LINE));
        list.setChildDivider(new android.graphics.drawable.ColorDrawable(Ui.LINE));
        list.setDividerHeight(1);
        adapter = new Adapter();
        list.setAdapter(adapter);
        root.addView(list, new LinearLayout.LayoutParams(-1, 0, 1f));

        empty = Ui.text(ctx, "", 15, Ui.MUTED, false);
        empty.setGravity(Gravity.CENTER);
        root.addView(empty, Ui.lp(-1, -2, ctx, 0, 32, 0, 0));
    }

    @Override
    public View view() { return root; }

    @Override
    public void render() {
        shown.clear();
        Model.Data d = repo.data();
        if (d != null) {
            for (Model.Project proj : d.projects) {
                if (query.isEmpty()) {
                    shown.add(proj);
                    continue;
                }
                if (proj.name.toLowerCase(Locale.ROOT).contains(query)) {
                    shown.add(proj);
                    continue;
                }
                Model.Project f = new Model.Project(proj.name);
                for (Model.Site s : proj.sites) {
                    if (s.name.toLowerCase(Locale.ROOT).contains(query)) {
                        f.sites.add(s);
                        if (s.isDown()) f.down++;
                    }
                }
                if (!f.sites.isEmpty()) shown.add(f);
            }
        }
        adapter.notifyDataSetChanged();
        if (!query.isEmpty()) {
            for (int i = 0; i < shown.size(); i++) list.expandGroup(i);
        }
        if (d == null) {
            empty.setText(repo.error() != null ? repo.error() : "Loading sites...");
        } else {
            empty.setText("No matching sites");
        }
        empty.setVisibility(shown.isEmpty() ? View.VISIBLE : View.GONE);
    }

    private final class Adapter extends BaseExpandableListAdapter {
        @Override
        public int getGroupCount() { return shown.size(); }

        @Override
        public int getChildrenCount(int g) { return shown.get(g).sites.size(); }

        @Override
        public Object getGroup(int g) { return shown.get(g); }

        @Override
        public Object getChild(int g, int c) { return shown.get(g).sites.get(c); }

        @Override
        public long getGroupId(int g) { return g; }

        @Override
        public long getChildId(int g, int c) { return shown.get(g).sites.get(c).id; }

        @Override
        public boolean hasStableIds() { return false; }

        @Override
        public boolean isChildSelectable(int g, int c) { return false; }

        @Override
        public View getGroupView(int g, boolean expanded, View convert, ViewGroup parent) {
            LinearLayout row;
            if (convert instanceof LinearLayout && convert.getTag() instanceof TextView[]) {
                row = (LinearLayout) convert;
            } else {
                row = new LinearLayout(ctx);
                row.setGravity(Gravity.CENTER_VERTICAL);
                int pad = Ui.dp(ctx, 14);
                row.setPadding(pad, pad, pad, pad);
                row.setBackgroundColor(0xFFEEF2F7);
                TextView name = Ui.text(ctx, "", 15, Ui.TEXT, true);
                TextView count = Ui.text(ctx, "", 13, Ui.MUTED, false);
                row.addView(name, new LinearLayout.LayoutParams(0, -2, 1f));
                row.addView(count);
                row.setTag(new TextView[]{name, count});
            }
            TextView[] tv = (TextView[]) row.getTag();
            Model.Project p = shown.get(g);
            tv[0].setText((expanded ? "\u25BE  " : "\u25B8  ") + p.name);
            tv[1].setText(p.down > 0 ? p.down + " down \u00B7 " + p.sites.size() + " sites"
                    : p.sites.size() + " sites");
            tv[1].setTextColor(p.down > 0 ? Ui.RED : Ui.MUTED);
            return row;
        }

        @Override
        public View getChildView(int g, int c, boolean last, View convert, ViewGroup parent) {
            SiteRow row = convert instanceof SiteRow ? (SiteRow) convert : new SiteRow(ctx);
            row.bind(shown.get(g).sites.get(c), false);
            return row;
        }
    }
}
