/*
 * Copyright (c) 2026 DNA Mobile Applications.
 * All rights reserved.
 */

package ca.dnamobile.droidbridgelauncher.auth;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.widget.Toast;

import androidx.annotation.Nullable;

import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import ca.dnamobile.droidbridgelauncher.MainActivity;
import ca.dnamobile.droidbridgelauncher.R;

public final class ElyByOAuthCallbackActivity extends Activity {
    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(@Nullable Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        handleCallback(getIntent());
    }

    private void handleCallback(@Nullable Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data == null
                || !"droidbridge".equals(data.getScheme())
                || !"ely-auth".equals(data.getHost())
                || !"/callback".equals(data.getPath())) {
            finish();
            return;
        }
        String error = data.getQueryParameter("error");
        String ticket = data.getQueryParameter("ticket");
        if (error != null || ticket == null || !ticket.matches("[A-Za-z0-9_-]{43}")) {
            ElyByOAuth.clearPending(getSharedPreferences("ely_by_oauth", MODE_PRIVATE));
            showResult(false);
            return;
        }

        executor.execute(() -> {
            boolean success = false;
            try {
                ElyByOAuth.complete(this, ticket);
                success = true;
            } catch (Exception ignored) {
                ElyByOAuth.clearPending(getSharedPreferences("ely_by_oauth", MODE_PRIVATE));
            }
            final boolean completed = success;
            runOnUiThread(() -> showResult(completed));
        });
    }

    private void showResult(boolean success) {
        executor.shutdown();
        Toast.makeText(
                this,
                success ? R.string.msg_ely_sign_in_success : R.string.msg_ely_sign_in_failed,
                Toast.LENGTH_LONG
        ).show();
        Intent launcher = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (success) launcher.setAction("ca.dnamobile.droidbridgelauncher.ELY_SIGN_IN_COMPLETE");
        startActivity(launcher);
        finish();
    }
}
