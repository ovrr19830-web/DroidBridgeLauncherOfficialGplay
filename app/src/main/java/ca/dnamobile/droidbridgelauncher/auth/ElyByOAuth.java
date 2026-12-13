/*
 * Copyright (c) 2026 DNA Mobile Applications.
 * All rights reserved.
 */

package ca.dnamobile.droidbridgelauncher.auth;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;

import androidx.annotation.NonNull;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.UUID;

import ca.dnamobile.droidbridgelauncher.data.AccountStore;

public final class ElyByOAuth {
    private static final String WORKER_URL = "https://droid-ely-auth.ovrr19830.workers.dev";
    private static final String PREFS = "ely_by_oauth";
    private static final String KEY_VERIFIER = "pending_pkce_verifier";
    private static final String KEY_STARTED_AT = "pending_started_at";
    private static final long FLOW_TTL_MS = 5 * 60 * 1000L;

    private ElyByOAuth() {
    }

    public static void start(@NonNull Activity activity) throws IOException {
        String verifier = randomVerifier();
        String challenge = base64Url(MessageDigestHolder.sha256(verifier.getBytes(StandardCharsets.US_ASCII)));
        SharedPreferences preferences = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        boolean stored = preferences.edit()
                .putString(KEY_VERIFIER, verifier)
                .putLong(KEY_STARTED_AT, System.currentTimeMillis())
                .commit();
        if (!stored) throw new IOException("Could not securely start Ely.by sign-in.");

        Uri startUri = Uri.parse(WORKER_URL + "/oauth/ely/start")
                .buildUpon()
                .appendQueryParameter("code_challenge", challenge)
                .build();
        try {
            activity.startActivity(new Intent(Intent.ACTION_VIEW, startUri));
        } catch (ActivityNotFoundException e) {
            preferences.edit().remove(KEY_VERIFIER).remove(KEY_STARTED_AT).apply();
            throw new IOException("No browser is available to sign in with Ely.by.", e);
        }
    }

    @NonNull
    public static AccountStore.Account complete(@NonNull Context context, @NonNull String ticket)
            throws IOException, JSONException {
        SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String verifier = preferences.getString(KEY_VERIFIER, null);
        long startedAt = preferences.getLong(KEY_STARTED_AT, 0L);
        if (verifier == null || startedAt == 0L || System.currentTimeMillis() - startedAt > FLOW_TTL_MS) {
            clearPending(preferences);
            throw new IOException("Ely.by sign-in expired. Please try again.");
        }

        JSONObject requestBody = new JSONObject();
        requestBody.put("ticket", ticket);
        requestBody.put("verifier", verifier);
        JSONObject response = postJson(WORKER_URL + "/oauth/ely/redeem", requestBody);
        String accessToken = response.optString("access_token", "");
        String refreshToken = response.optString("refresh_token", "");
        JSONObject profile = response.optJSONObject("profile");
        String profileId = profile != null ? profile.optString("id", "") : "";
        String playerName = profile != null ? profile.optString("name", "") : "";

        if (accessToken.isEmpty() || !profileId.matches("(?i)[0-9a-f]{32}")
                || !playerName.matches("[A-Za-z0-9_]{3,16}")) {
            throw new IOException("Ely.by returned an incomplete account profile.");
        }

        String uuid = formatUuid(profileId);
        AccountStore.Account account = new AccountStore.Account(
                AccountStore.Account.TYPE_ELYBY,
                profileId,
                "",
                playerName,
                "",
                accessToken,
                refreshToken,
                accessToken,
                playerName,
                uuid,
                "",
                "",
                "classic",
                "",
                "none"
        );
        new AccountStore(context).saveElyByAccount(account);
        clearPending(preferences);
        return account;
    }

    @NonNull
    public static AccountStore.Account refreshAccount(
            @NonNull Context context,
            @NonNull AccountStore.Account account
    ) throws IOException, JSONException {
        if (!account.isElyByAccount() || account.refreshToken == null || account.refreshToken.isEmpty()) {
            throw new IOException("This Ely.by account cannot be refreshed. Sign in again in Settings.");
        }

        JSONObject requestBody = new JSONObject();
        requestBody.put("refresh_token", account.refreshToken);
        JSONObject response = postJson(WORKER_URL + "/oauth/ely/refresh", requestBody);
        String accessToken = response.optString("access_token", "");
        String refreshToken = response.optString("refresh_token", "");
        JSONObject profile = response.optJSONObject("profile");
        String profileId = profile != null ? profile.optString("id", "") : "";
        String playerName = profile != null ? profile.optString("name", "") : "";
        String expectedId = account.minecraftUuid == null
                ? ""
                : account.minecraftUuid.replace("-", "");

        if (accessToken.isEmpty()
                || !profileId.matches("(?i)[0-9a-f]{32}")
                || !profileId.equalsIgnoreCase(expectedId)
                || !playerName.matches("[A-Za-z0-9_]{3,16}")) {
            throw new IOException("Ely.by refresh returned a different or incomplete account profile.");
        }

        String uuid = formatUuid(profileId);
        AccountStore.Account refreshed = new AccountStore.Account(
                AccountStore.Account.TYPE_ELYBY,
                profileId,
                "",
                playerName,
                "",
                accessToken,
                refreshToken.isEmpty() ? account.refreshToken : refreshToken,
                accessToken,
                playerName,
                uuid,
                "",
                "",
                "classic",
                "",
                "none"
        );
        new AccountStore(context).saveElyByAccount(refreshed);
        return refreshed;
    }

    public static void clearPending(@NonNull SharedPreferences preferences) {
        preferences.edit().remove(KEY_VERIFIER).remove(KEY_STARTED_AT).apply();
    }

    private static JSONObject postJson(String url, JSONObject body) throws IOException, JSONException {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        connection.setRequestMethod("POST");
        connection.setConnectTimeout(15000);
        connection.setReadTimeout(15000);
        connection.setDoOutput(true);
        connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        connection.setRequestProperty("Accept", "application/json");
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        connection.setFixedLengthStreamingMode(bytes.length);
        try {
            try (OutputStream output = connection.getOutputStream()) {
                output.write(bytes);
            }
            int status = connection.getResponseCode();
            InputStream stream = status >= 200 && status < 300
                    ? connection.getInputStream()
                    : connection.getErrorStream();
            String responseBody = stream == null ? "" : readUtf8(stream);
            if (status < 200 || status >= 300) {
                throw new IOException("Ely.by sign-in could not be completed. Please try again.");
            }
            return new JSONObject(responseBody);
        } finally {
            connection.disconnect();
        }
    }

    private static String readUtf8(InputStream input) throws IOException {
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int read;
            while ((read = stream.read(buffer)) != -1) {
                output.write(buffer, 0, read);
                if (output.size() > 16384) throw new IOException("Invalid Ely.by sign-in response.");
            }
            return output.toString(StandardCharsets.UTF_8.name());
        }
    }

    private static String randomVerifier() {
        byte[] bytes = new byte[32];
        new SecureRandom().nextBytes(bytes);
        return base64Url(bytes);
    }

    private static String base64Url(byte[] bytes) {
        return android.util.Base64.encodeToString(
                bytes,
                android.util.Base64.URL_SAFE | android.util.Base64.NO_WRAP | android.util.Base64.NO_PADDING
        );
    }

    private static String formatUuid(String compact) {
        return UUID.fromString(
                compact.substring(0, 8) + "-" + compact.substring(8, 12) + "-"
                        + compact.substring(12, 16) + "-" + compact.substring(16, 20) + "-"
                        + compact.substring(20)
        ).toString();
    }

    private static final class MessageDigestHolder {
        private static byte[] sha256(byte[] input) throws IOException {
            try {
                return MessageDigest.getInstance("SHA-256").digest(input);
            } catch (Exception e) {
                throw new IOException("Could not create secure Ely.by sign-in request.", e);
            }
        }
    }
}
