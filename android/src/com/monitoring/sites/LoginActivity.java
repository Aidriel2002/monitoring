package com.monitoring.sites;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.IOException;

public class LoginActivity extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private EditText server, email, password;
    private Button submit;
    private TextView error;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        Store.init(this);
        if (Store.session() != null) {
            startActivity(new Intent(this, MainActivity.class));
            finish();
            return;
        }
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE,
                WindowManager.LayoutParams.FLAG_SECURE);
        getWindow().setStatusBarColor(0xFF1E40AF);
        setContentView(buildLayout());
    }

    private EditText field(String hint, int inputType) {
        EditText e = new EditText(this);
        e.setHint(hint);
        e.setSingleLine(true);
        e.setInputType(inputType);
        e.setTextSize(16);
        e.setTextColor(Ui.TEXT);
        e.setBackground(Ui.box(this, Ui.CARD, 10, Ui.LINE));
        int p = Ui.dp(this, 14);
        e.setPadding(p, p, p, p);
        return e;
    }

    private View buildLayout() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Ui.BG);
        scroll.setFillViewport(true);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setGravity(Gravity.CENTER_VERTICAL);
        int pad = Ui.dp(this, 24);
        col.setPadding(pad, pad, pad, pad);
        scroll.addView(col, new ScrollView.LayoutParams(-1, -2));

        TextView title = Ui.text(this, "Site Monitor", 28, Ui.TEXT, true);
        col.addView(title);
        col.addView(Ui.text(this, "Sign in to view site status", 14, Ui.MUTED, false),
                Ui.lp(-2, -2, this, 0, 2, 0, 24));

        server = field("Server (https://...)", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_URI);
        server.setText(Store.server());
        server.setTextSize(13);
        col.addView(server, Ui.lp(-1, -2, this, 0, 0, 0, 12));

        email = field("Email", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
        email.setAutofillHints(View.AUTOFILL_HINT_USERNAME);
        col.addView(email, Ui.lp(-1, -2, this, 0, 0, 0, 12));

        password = field("Password", InputType.TYPE_CLASS_TEXT
                | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        password.setAutofillHints(View.AUTOFILL_HINT_PASSWORD);
        col.addView(password, Ui.lp(-1, -2, this, 0, 0, 0, 12));

        error = Ui.text(this, "", 13, Ui.RED, false);
        error.setVisibility(View.GONE);
        col.addView(error, Ui.lp(-1, -2, this, 0, 0, 0, 12));

        submit = new Button(this);
        submit.setText("Sign in");
        submit.setAllCaps(false);
        submit.setTextColor(Color.WHITE);
        submit.setBackground(Ui.box(this, Ui.PRIMARY, 10, 0));
        submit.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) { attempt(); }
        });
        col.addView(submit, new LinearLayout.LayoutParams(-1, -2));
        return scroll;
    }

    private void fail(String msg) {
        error.setText(msg);
        error.setVisibility(View.VISIBLE);
        submit.setEnabled(true);
        submit.setText("Sign in");
    }

    private void attempt() {
        final String origin = Api.normalizeServer(server.getText().toString());
        final String mail = email.getText().toString().trim();
        final String pass = password.getText().toString();
        if (origin == null) {
            fail("Enter a valid https:// server address");
            return;
        }
        if (mail.isEmpty() || pass.isEmpty()) {
            fail("Email and password are required");
            return;
        }
        error.setVisibility(View.GONE);
        submit.setEnabled(false); // one attempt at a time
        submit.setText("Signing in\u2026");

        new Thread(new Runnable() {
            @Override
            public void run() {
                String failure = null;
                Store.Session session = null;
                try {
                    String body = new JSONObject().put("email", mail).put("password", pass).toString();
                    Api.Result r = Api.post(origin, "/api/mobile/login", body);
                    if (r.code == 200) {
                        JSONObject o = new JSONObject(r.body);
                        session = new Store.Session(o.getString("accessToken"),
                                o.getString("refreshToken"), o.getLong("expiresAt"),
                                o.optString("email", mail), o.optString("role", ""));
                    } else if (r.code == 429) {
                        failure = r.errorMessage("Too many attempts. Try again later.");
                    } else if (r.code == 401 || r.code == 400 || r.code == 403) {
                        failure = r.errorMessage("Invalid email or password");
                    } else {
                        failure = "Server error (" + r.code + ")";
                    }
                } catch (IOException e) {
                    failure = "Cannot reach server. Check the address and your connection.";
                } catch (Exception e) {
                    failure = "Unexpected response from server";
                }
                final String f = failure;
                final Store.Session s = session;
                main.post(new Runnable() {
                    @Override
                    public void run() {
                        if (isFinishing() || isDestroyed()) return;
                        password.setText("");
                        if (s == null) {
                            fail(f);
                            return;
                        }
                        Store.setServer(origin);
                        Store.saveSession(s);
                        startActivity(new Intent(LoginActivity.this, MainActivity.class));
                        finish();
                    }
                });
            }
        }).start();
    }
}
