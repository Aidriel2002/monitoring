package com.monitoring.sites;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;

import java.nio.ByteBuffer;
import java.security.KeyStore;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * AES-256-GCM with a non-exportable key held in the Android Keystore.
 * Used for everything written to disk (tokens and the cached site list).
 */
final class Crypto {
    private static final String ALIAS = "monitoring_key_v1";
    private static final String PROVIDER = "AndroidKeyStore";

    private Crypto() {}

    private static synchronized SecretKey key() throws Exception {
        KeyStore ks = KeyStore.getInstance(PROVIDER);
        ks.load(null);
        if (ks.containsAlias(ALIAS)) {
            return (SecretKey) ks.getKey(ALIAS, null);
        }
        KeyGenerator gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER);
        gen.init(new KeyGenParameterSpec.Builder(
                ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build());
        return gen.generateKey();
    }

    /** Output layout: [ivLength:1][iv][ciphertext+tag]. */
    static byte[] encrypt(byte[] plain) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, key());
        byte[] iv = c.getIV();
        byte[] ct = c.doFinal(plain);
        return ByteBuffer.allocate(1 + iv.length + ct.length)
                .put((byte) iv.length).put(iv).put(ct).array();
    }

    static byte[] decrypt(byte[] blob) throws Exception {
        ByteBuffer buf = ByteBuffer.wrap(blob);
        int ivLen = buf.get() & 0xFF;
        if (ivLen < 12 || ivLen > 16 || blob.length < 1 + ivLen + 16) {
            throw new IllegalArgumentException("bad blob");
        }
        byte[] iv = new byte[ivLen];
        buf.get(iv);
        byte[] ct = new byte[buf.remaining()];
        buf.get(ct);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, iv));
        return c.doFinal(ct);
    }
}
