package com.monitoring.sites;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Single source of truth for site data — every tab reads from here, so
 * switching tabs never causes a request.
 *
 * Request discipline (this is what keeps traffic and battery low):
 *  - one in-flight request at a time (single worker thread + `loading` flag)
 *  - cached copy (encrypted on disk) is shown instantly; refetch only when due
 *  - conditional GET: unchanged data costs an empty 304
 *  - failures back off exponentially (30s → 15min); no retry loops
 *  - manual refresh is rate-limited to once per 15s
 *  - no background service: auto-checks run only while the app is on screen
 *
 * All state is touched on the main thread only.
 */
final class Repo {
    interface Listener {
        void onChanged();

        void onLoggedOut();
    }

    private static final long MIN_GAP_MS = 15_000;
    private static final long BACKOFF_BASE_MS = 30_000;
    private static final long BACKOFF_MAX_MS = 15 * 60_000;

    private static Repo instance;

    static synchronized Repo get(Context ctx) {
        if (instance == null) {
            Store.init(ctx);
            instance = new Repo();
        }
        return instance;
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private Listener listener;
    private Model.Data data;
    private String etag;
    private String body; // raw JSON of `data`, rewritten to disk on 304
    private int generation; // bumped on sign-out so late responses are dropped
    private long fetchedAt;
    private boolean loading;
    private String error;
    private String notice;
    private int failures;
    private long retryAt;
    private long lastAttemptAt;

    private Repo() {
        Store.Cache c = Store.loadCache();
        if (c != null) {
            try {
                data = Model.parse(c.body);
                body = c.body;
                etag = c.etag;
                fetchedAt = c.fetchedAt;
            } catch (Exception e) {
                Store.clearCache();
            }
        }
    }

    // ---- state accessors ------------------------------------------------

    Model.Data data() { return data; }

    long fetchedAt() { return fetchedAt; }

    boolean loading() { return loading; }

    /** Last failure message, or null when the last attempt succeeded. */
    String error() { return error; }

    /** One-shot informational message (e.g. "Already up to date"). */
    String takeNotice() {
        String n = notice;
        notice = null;
        return n;
    }

    void setListener(Listener l) { listener = l; }

    // ---- scheduling helpers --------------------------------------------

    private long intervalMs() { return Store.intervalMin() * 60_000L; }

    /** When the next automatic check is due; Long.MAX_VALUE = none planned. */
    long nextAutoAt() {
        long interval = intervalMs();
        if (interval == 0) return Long.MAX_VALUE;
        if (data == null && failures == 0) return Long.MAX_VALUE; // first load already started
        long base = data == null ? 0 : fetchedAt + interval;
        return failures > 0 ? Math.max(base, retryAt) : base;
    }

    /** Called when the screen becomes visible and from the foreground timer. */
    void autoCheck() {
        if (Store.session() == null) return;
        long now = System.currentTimeMillis();
        // Manual-only mode (interval 0) never refreshes once data exists.
        boolean due = data == null || (intervalMs() > 0 && now >= nextAutoAt());
        if (due) request(false);
    }

    void manualRefresh() { request(true); }

    // ---- fetching -------------------------------------------------------

    private void request(boolean manual) {
        if (loading) return;
        long now = System.currentTimeMillis();
        if (now - lastAttemptAt < MIN_GAP_MS && lastAttemptAt != 0) {
            if (manual) {
                notice = error == null ? "Already up to date" : "Please wait a few seconds";
                changed();
            }
            return;
        }
        if (!manual && failures > 0 && now < retryAt) return;

        loading = true;
        lastAttemptAt = now;
        changed();

        final String server = Store.server();
        final String knownEtag = data != null ? etag : null;
        final int gen = generation;
        io.execute(new Runnable() {
            @Override
            public void run() {
                final Outcome o = fetch(server, knownEtag);
                main.post(new Runnable() {
                    @Override
                    public void run() {
                        if (gen == generation) finish(o);
                    }
                });
            }
        });
    }

    private static final class Outcome {
        boolean loggedOut;
        Api.Result result;
        String failure;
        long retryAfterMs;
    }

    /** Runs on the worker thread. */
    private Outcome fetch(String server, String knownEtag) {
        Outcome out = new Outcome();
        try {
            Store.Session s = Store.session();
            if (s == null) {
                out.loggedOut = true;
                return out;
            }
            if (s.expiresAt - 60_000 < System.currentTimeMillis()) {
                s = refreshSession(server, s, out);
                if (s == null) return out;
            }
            Api.Result r = Api.get(server, "/api/mobile/sites", s.access, knownEtag);
            if (r.code == 401) {
                // Token rejected: renew once and retry once — never loop.
                s = refreshSession(server, s, out);
                if (s == null) return out;
                r = Api.get(server, "/api/mobile/sites", s.access, knownEtag);
                if (r.code == 401) {
                    out.loggedOut = true;
                    return out;
                }
            }
            out.result = r;
        } catch (IOException e) {
            out.failure = "No connection to server";
        } catch (Exception e) {
            out.failure = "Unexpected error";
        }
        return out;
    }

    /** Returns the renewed session, or null after recording why it failed in `out`. */
    private Store.Session refreshSession(String server, Store.Session s, Outcome out) {
        try {
            Api.Result r = Api.post(server, "/api/mobile/refresh",
                    new JSONObject().put("refreshToken", s.refresh).toString());
            if (r.code == 200) {
                JSONObject o = new JSONObject(r.body);
                Store.Session n = new Store.Session(o.getString("accessToken"),
                        o.getString("refreshToken"), o.getLong("expiresAt"), s.email, s.role);
                Store.saveSession(n);
                return n;
            }
            if (r.code == 401 || r.code == 400 || r.code == 403) out.loggedOut = true;
            else out.failure = r.errorMessage("Server error (" + r.code + ")");
        } catch (IOException e) {
            out.failure = "No connection to server";
        } catch (Exception e) {
            out.failure = "Unexpected error";
        }
        return null;
    }

    private void finish(Outcome o) {
        loading = false;
        long now = System.currentTimeMillis();

        if (o.loggedOut) {
            logoutLocal();
            if (listener != null) listener.onLoggedOut();
            return;
        }

        Api.Result r = o.result;
        String failure = o.failure;
        if (r != null) {
            if (r.code == 200) {
                try {
                    Model.Data parsed = Model.parse(r.body);
                    data = parsed;
                    body = r.body;
                    etag = r.etag;
                    fetchedAt = now;
                    Store.saveCache(new Store.Cache(etag, fetchedAt, r.body));
                } catch (Exception e) {
                    failure = "Unreadable server response";
                }
            } else if (r.code == 304 && data != null) {
                fetchedAt = now;
                Store.saveCache(new Store.Cache(etag, fetchedAt, body));
            } else {
                failure = r.errorMessage("Server error (" + r.code + ")");
                o.retryAfterMs = r.retryAfterMs;
            }
        }

        if (failure == null) {
            failures = 0;
            error = null;
        } else {
            failures++;
            error = failure;
            long backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS << Math.min(failures - 1, 5));
            retryAt = now + Math.max(backoff, o.retryAfterMs);
        }
        changed();
    }

    // ---- housekeeping ---------------------------------------------------

    /** Drop cached data and fetch again (Settings → Clear cache). */
    void clearCacheAndReload() {
        Store.clearCache();
        generation++; // drop any in-flight response built on the old etag
        loading = false;
        data = null;
        body = null;
        etag = null;
        fetchedAt = 0;
        failures = 0;
        error = null;
        lastAttemptAt = 0;
        request(true);
    }

    void logoutLocal() {
        generation++;
        loading = false;
        Store.clearAll();
        data = null;
        body = null;
        etag = null;
        fetchedAt = 0;
        failures = 0;
        error = null;
        notice = null;
        lastAttemptAt = 0;
    }

    private void changed() {
        if (listener != null) listener.onChanged();
    }
}
