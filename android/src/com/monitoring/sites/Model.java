package com.monitoring.sites;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/** Parsed `/api/mobile/sites` payload. */
final class Model {
    private Model() {}

    static final class Site {
        final int id;
        final String name, project, province;
        final int online, offline;
        final long since; // epoch ms the outage began, 0 = unknown

        Site(int id, String name, String project, int online, int offline, long since,
             String province) {
            this.id = id;
            this.name = name;
            this.project = project;
            this.online = online;
            this.offline = offline;
            this.since = since;
            this.province = province;
        }

        boolean isDown() { return offline > 0; }
        boolean isFullyDown() { return offline > 0 && online == 0; }
        int devices() { return online + offline; }
    }

    static final class Project {
        final String name;
        final List<Site> sites = new ArrayList<>();
        int down;

        Project(String name) { this.name = name; }
    }

    static final class Data {
        long at;
        int total, down, fullyDown;
        boolean degraded;
        final List<Project> projects = new ArrayList<>();
        /** Down sites only: fully offline first, then longest outage first. */
        final List<Site> offline = new ArrayList<>();

        int partiallyDown() { return down - fullyDown; }
    }

    static Data parse(String json) throws Exception {
        JSONObject o = new JSONObject(json);
        Data d = new Data();
        d.at = o.optLong("at");
        d.total = o.getInt("total");
        d.down = o.getInt("down");
        d.fullyDown = o.getInt("full");
        d.degraded = o.optBoolean("degraded");
        JSONArray ps = o.getJSONArray("projects");
        for (int i = 0; i < ps.length(); i++) {
            JSONObject po = ps.getJSONObject(i);
            Project p = new Project(po.getString("n"));
            JSONArray ss = po.getJSONArray("s");
            for (int j = 0; j < ss.length(); j++) {
                JSONArray t = ss.getJSONArray(j);
                Site s = new Site(t.getInt(0), t.getString(1), p.name, t.getInt(2), t.getInt(3),
                        t.getLong(4), t.optString(5, ""));
                p.sites.add(s);
                if (s.isDown()) {
                    p.down++;
                    d.offline.add(s);
                }
            }
            d.projects.add(p);
        }
        Collections.sort(d.offline, new Comparator<Site>() {
            @Override
            public int compare(Site a, Site b) {
                if (a.isFullyDown() != b.isFullyDown()) return a.isFullyDown() ? -1 : 1;
                long sa = a.since > 0 ? a.since : Long.MAX_VALUE;
                long sb = b.since > 0 ? b.since : Long.MAX_VALUE;
                return Long.compare(sa, sb);
            }
        });
        return d;
    }
}
