package io.mijiadesktop.monitor

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.GCMParameterSpec

/**
 * 账号凭据的主密钥放在 Android Keystore 里，密钥本身不可导出：
 * 有 StrongBox 的机型用独立安全芯片，没有就退回 TEE。
 * 应用私有目录里只剩 iv || 密文，拿到文件也解不开（审查报告 S2）。
 *
 * 只用 AES-256-GCM，不要求用户认证（凭据要在后台静默续期）。
 */
object KeystoreVault {
    private const val PROVIDER = "AndroidKeyStore"
    private const val ALIAS = "io.mijiadesktop.monitor.credentials.v1"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val IV_BYTES = 12
    private const val TAG_BITS = 128

    /** 加密任意字节，返回 iv || 密文。 */
    @JvmStatic
    fun seal(plain: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        return cipher.iv + cipher.doFinal(plain)
    }

    /** 解密 [seal] 的结果。 */
    @JvmStatic
    fun open(blob: ByteArray): ByteArray {
        require(blob.size > IV_BYTES) { "vault too short" }
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(
            Cipher.DECRYPT_MODE,
            key(),
            GCMParameterSpec(TAG_BITS, blob, 0, IV_BYTES),
        )
        return cipher.doFinal(blob, IV_BYTES, blob.size - IV_BYTES)
    }

    /**
     * 密钥实际落在哪一层，给诊断日志用：
     * "strongbox" 独立安全芯片、"tee" 处理器安全区、"software" 纯软件（已被改机的设备）。
     */
    @JvmStatic
    fun securityLevel(): String = runCatching {
        val secret = key()
        val factory = SecretKeyFactory.getInstance(secret.algorithm, PROVIDER)
        val info = factory.getKeySpec(secret, KeyInfo::class.java) as KeyInfo
        if (!info.isInsideSecureHardware) return@runCatching "software"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX) "strongbox" else "tee"
    }.getOrDefault("unknown")

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(PROVIDER).apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        return generate()
    }

    /** 先试 StrongBox，设备不支持（或芯片名额用尽）时退回 TEE。 */
    private fun generate(): SecretKey {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            runCatching { return generate(spec(strongBox = true)) }
        }
        return generate(spec(strongBox = false))
    }

    private fun spec(strongBox: Boolean): KeyGenParameterSpec =
        KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(false)
            .apply { if (strongBox) setIsStrongBoxBacked(true) }
            .build()

    private fun generate(spec: KeyGenParameterSpec): SecretKey =
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
            .apply { init(spec) }
            .generateKey()
}
