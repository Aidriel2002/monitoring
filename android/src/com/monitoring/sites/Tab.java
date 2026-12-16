package com.monitoring.sites;

import android.view.View;

/** One screen of the main tab bar. `render()` redraws from in-memory data only. */
interface Tab {
    View view();

    void render();
}
