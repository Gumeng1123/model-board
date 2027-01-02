package com.modelboard.board.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import android.util.LruCache;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * AndroidKeyStore 硬件 AES-GCM 加密的键值存储。
 * 每个键独立 IV，密钥不可导出；数据落 SharedPreferences（应用私有目录）。
 * 对应 PC 端 secure-store.mjs 的 DPAPI 信封语义。
 */
public final class SecureStore {
    private static final String ANDROID_KEYSTORE = "AndroidKeyStore";
    private static final String KEY_ALIAS = "modelboard_v2_master";
    private static final String PREFS = "mb_secure_v2";
    private static final int GCM_TAG_BITS = 128;
    private static final int IV_LEN = 12;

    private final SharedPreferences prefs;
    private final LruCache<String, String> cache = new LruCache<>(64);
    private SecretKey key;

    public SecureStore(Context ctx) {
        prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private SecretKey key() throws Exception {
        if (key != null) return key;
        KeyStore ks = KeyStore.getInstance(ANDROID_KEYSTORE);
        ks.load(null);
        java.security.Key k = ks.getKey(KEY_ALIAS, null);
        if (k instanceof SecretKey) {
            key = (SecretKey) k;
            return key;
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE);
        kg.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build());
        key = kg.generateKey();
        return key;
    }

    private String enc(String plain) throws Exception {
        // 注意：AndroidKeyStore 的 AES-GCM 密钥在 setRandomizedEncryptionRequired(true) 下
        // 禁止调用方传入 IV（Cipher.init(ENCRYPT_MODE, key, spec) 会抛
        // "Caller-provided IV not permitted"）。必须让 Keystore 自己生成随机 IV，
        // 再用 cipher.getIV() 取回，随密文一同落盘。
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, key());
        byte[] iv = c.getIV();
        if (iv == null || iv.length == 0) {
            throw new IllegalStateException("Keystore 未返回随机 IV");
        }
        byte[] ct = c.doFinal(plain.getBytes(StandardCharsets.UTF_8));
        byte[] out = new byte[iv.length + ct.length];
        System.arraycopy(iv, 0, out, 0, iv.length);
        System.arraycopy(ct, 0, out, iv.length, ct.length);
        return Base64.encodeToString(out, Base64.NO_WRAP);
    }

    private String dec(String blob) throws Exception {
        byte[] all = Base64.decode(blob, Base64.NO_WRAP);
        if (all.length <= IV_LEN) throw new IllegalStateException("blob too short");
        byte[] iv = new byte[IV_LEN];
        System.arraycopy(all, 0, iv, 0, IV_LEN);
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(GCM_TAG_BITS, iv));
        byte[] pt = c.doFinal(all, IV_LEN, all.length - IV_LEN);
        return new String(pt, StandardCharsets.UTF_8);
    }

    public void put(String name, String plain) {
        try {
            prefs.edit().putString(name, enc(plain)).apply();
            cache.put(name, plain);
        } catch (Exception e) {
            throw new IllegalStateException("加密存储失败：" + e.getMessage(), e);
        }
    }

    public String get(String name) {
        String c = cache.get(name);
        if (c != null) return c;
        String blob = prefs.getString(name, null);
        if (blob == null) return null;
        try {
            String plain = dec(blob);
            cache.put(name, plain);
            return plain;
        } catch (Exception e) {
            return null; // 解密失败（密钥失效/数据损坏）按缺失处理
        }
    }

    public void remove(String name) {
        prefs.edit().remove(name).apply();
        cache.remove(name);
    }

    /** 生成随机配对标识（对应 PC 端 crypto.randomBytes().toString('base64url')）。 */
    public static String randomToken(int bytes) {
        byte[] b = new byte[bytes];
        new SecureRandom().nextBytes(b);
        return Base64.encodeToString(b, Base64.NO_WRAP | Base64.NO_PADDING | Base64.URL_SAFE);
    }
}
