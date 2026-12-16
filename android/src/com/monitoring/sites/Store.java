package com.monitoring.sites;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;

/** Local persistence. Tokens and cached data are encrypted (see {@link Crypto}). */
final class Store {
    static final class Session {
        final String access, refresh, email, role;
        final long expiresAt;

        Session(String access, String refresh, long expiresAt, String email, String role) {
            this.access = access;
            this.refresh = refresh;
            this.expiresAt = expiresAt;
            this.email = email;
            this.role = role;
        }
    }

    static final class Cache {
        final String etag, body;
        final long fetchedAt;

        Cache(String etag, long fetchedAt, String body) {
            this.etag = etag;
            this.fetchedAt = fetchedAt;
            this.body = body;
        }
    }

    private static SharedPreferences prefs;
    private static File cacheFile;

    private Store() {}

    static synchronized void init(Context ctx) {
        if (prefs != null) return;
        Context app = ctx.getApplicationContext();
        prefs = app.getSharedPreferences("app", Context.MODE_PRIVATE);
        cacheFile = new File(app.getFilesDir(), "sites.bin");
    }

    // ---- plain settings -------------------------------------------------

    static String server() {
        return prefs.getString("server", Config.DEFAULT_SERVER);
    }

    static void setServer(String url) {
        prefs.edit().putString("server", url).apply();
    }

    /** Auto-check interval in minutes; 0 = manual refresh only. */
    static int intervalMin() {
        return prefs.getInt("interval", 10);
    }

    static void setIntervalMin(int minutes) {
        prefs.edit().putInt("interval", minutes).apply();
    }

    // ---- session --------------------------------------------------------

    static synchronized Session session() {
        String blob = prefs.getString("session", null);
        if (blob == null) return null;
        try {
            JSONObject o = new JSONObject(new String(
                    Crypto.decrypt(Base64.decode(blob, Base64.NO_WRAP)), StandardCharsets.UTF_8));
            return new Session(o.getString("a"), o.getString("r"), o.getLong("x"),
                    o.optString("e"), o.optString("o"));
        } catch (Exception e) {
            // Key lost / data corrupt: treat as signed out.
            prefs.edit().remove("session").apply();
            return null;
        }
    }

    static synchronized void saveSession(Session s) {
        try {
            JSONObject o = new JSONObject()
                    .put("a", s.access).put("r", s.refresh).put("x", s.expiresAt)
                    .put("e", s.email).put("o", s.role);
            byte[] enc = Crypto.encrypt(o.toString().getBytes(StandardCharsets.UTF_8));
            prefs.edit().putString("session", Base64.encodeToString(enc, Base64.NO_WRAP)).apply();
        } catch (Exception e) {
            prefs.edit().remove("session").apply();
        }
    }

    /** Sign out: drop tokens and any cached site data. Keeps server + interval. */
    static synchronized void clearAll() {
        prefs.edit().remove("session").apply();
        clearCache();
    }

    // ---- cached site list ----------------------------------------------

    static synchronized Cache loadCache() {
        if (!cacheFile.exists()) return null;
        try (FileInputStream in = new FileInputStream(cacheFile)) {
            byte[] blob = new byte[(int) cacheFile.length()];
            int off = 0;
            while (off < blob.length) {
                int n = in.read(blob, off, blob.length - off);
                if (n < 0) break;
                off += n;
            }
            JSONObject o = new JSONObject(new String(Crypto.decrypt(blob), StandardCharsets.UTF_8));
            return new Cache(o.optString("etag", null), o.getLong("at"), o.getString("body"));
        } catch (Exception e) {
            clearCache();
            return null;
        }
    }

    static synchronized void saveCache(Cache c) {
        try {
            JSONObject o = new JSONObject()
                    .put("etag", c.etag).put("at", c.fetchedAt).put("body", c.body);
            byte[] enc = Crypto.encrypt(o.toString().getBytes(StandardCharsets.UTF_8));
            try (FileOutputStream out = new FileOutputStream(cacheFile)) {
                out.write(enc);
            }
        } catch (Exception ignored) {
            // Cache is an optimisation only.
        }
    }

    static synchronized void clearCache() {
        if (cacheFile != null && cacheFile.exists()) //noinspection ResultOfMethodCallIgnored
            cacheFile.delete();
    }
}
