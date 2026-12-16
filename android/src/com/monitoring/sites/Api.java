package com.monitoring.sites;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/** Minimal HTTPS client (no redirects, size-capped, gzip handled by the platform). */
final class Api {
    static final class Result {
        final int code;
        final String body, etag;
        final long retryAfterMs;

        Result(int code, String body, String etag, long retryAfterMs) {
            this.code = code;
            this.body = body;
            this.etag = etag;
            this.retryAfterMs = retryAfterMs;
        }

        /** Server-provided {"error": "..."} or a generic fallback. */
        String errorMessage(String fallback) {
            try {
                String e = new JSONObject(body).optString("error", "");
                if (!e.isEmpty()) return e;
            } catch (Exception ignored) {
            }
            return fallback;
        }
    }

    private static final int MAX_BYTES = 4 * 1024 * 1024;

    private Api() {}

    /** Returns "https://host[:port]" or null if the input is not a plain HTTPS origin. */
    static String normalizeServer(String input) {
        if (input == null) return null;
        String s = input.trim();
        if (!s.contains("://")) s = "https://" + s; // allow "example.netlify.app"
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        try {
            URI u = new URI(s);
            if (!"https".equalsIgnoreCase(u.getScheme())) return null;
            if (u.getHost() == null || u.getUserInfo() != null) return null;
            if (u.getRawPath() != null && !u.getRawPath().isEmpty()) return null;
            if (u.getRawQuery() != null || u.getRawFragment() != null) return null;
            return "https://" + u.getHost().toLowerCase()
                    + (u.getPort() > 0 ? ":" + u.getPort() : "");
        } catch (Exception e) {
            return null;
        }
    }

    static Result post(String server, String path, String json) throws IOException {
        return call("POST", server + path, null, json, null);
    }

    static Result get(String server, String path, String bearer, String ifNoneMatch)
            throws IOException {
        return call("GET", server + path, bearer, null, ifNoneMatch);
    }

    private static Result call(String method, String url, String bearer, String json,
                               String ifNoneMatch) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        try {
            c.setRequestMethod(method);
            c.setConnectTimeout(15_000);
            c.setReadTimeout(45_000); // server may rebuild status on a cold cache
            c.setInstanceFollowRedirects(false); // never forward the token elsewhere
            c.setUseCaches(false);
            c.setRequestProperty("Accept", "application/json");
            if (bearer != null) c.setRequestProperty("Authorization", "Bearer " + bearer);
            if (ifNoneMatch != null) c.setRequestProperty("If-None-Match", ifNoneMatch);
            if (json != null) {
                byte[] payload = json.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setFixedLengthStreamingMode(payload.length);
                try (OutputStream out = c.getOutputStream()) {
                    out.write(payload);
                }
            }
            int code = c.getResponseCode();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            String body = in == null ? "" : read(in);
            long retry = 0;
            String ra = c.getHeaderField("Retry-After");
            if (ra != null) {
                try {
                    retry = Long.parseLong(ra.trim()) * 1000L;
                } catch (NumberFormatException ignored) {
                }
            }
            return new Result(code, body, c.getHeaderField("ETag"), retry);
        } finally {
            c.disconnect();
        }
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream is = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = is.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > MAX_BYTES) throw new IOException("Response too large");
            }
            return out.toString("UTF-8");
        }
    }
}
