package com.takiapps.samepaste

import android.content.ContentResolver
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.IntentCompat
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlin.concurrent.thread

/** Receives shared text and files and join links, hands them to Dart, and locks the cloud key with the phone's Keystore. */
class MainActivity : FlutterActivity() {
    private val shared = mutableListOf<Map<String, String?>>()
    private var channel: MethodChannel? = null

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "samepaste/share").apply {
            setMethodCallHandler { call, result ->
                if (call.method == "take") {
                    result.success(shared.toList())
                    shared.clear()
                } else {
                    result.notImplemented()
                }
            }
        }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "samepaste/key").setMethodCallHandler { call, result ->
            val work: (String) -> String = when (call.method) {
                "lock" -> ::lock
                "unlock" -> ::unlock
                else -> return@setMethodCallHandler result.notImplemented()
            }
            val text = call.arguments as String
            thread {
                val done = runCatching { work(text) }
                runOnUiThread {
                    // Only the kind of error goes out, never the text.
                    done.fold({ result.success(it) }, { result.error("key", it.javaClass.simpleName, null) })
                }
            }
        }
    }

    private fun savedKey(): SecretKey? =
        KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.getKey(KEY, null) as SecretKey?

    private fun newKey(): SecretKey = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
        init(
            KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        generateKey()
    }

    private fun lock(text: String): String {
        val cipher = Cipher.getInstance(AES).apply { init(Cipher.ENCRYPT_MODE, savedKey() ?: newKey()) }
        return Base64.encodeToString(cipher.iv + cipher.doFinal(text.toByteArray()), Base64.NO_WRAP)
    }

    private fun unlock(text: String): String {
        val data = Base64.decode(text, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(AES)
        cipher.init(Cipher.DECRYPT_MODE, checkNotNull(savedKey()), GCMParameterSpec(128, data, 0, IV))
        return String(cipher.doFinal(data, IV, data.size - IV))
    }

    private companion object {
        const val KEY = "samepaste-cloud"
        const val AES = "AES/GCM/NoPadding"
        const val IV = 12
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Opening from Recents repeats the old intent, which would send the same thing twice.
        val repeated = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (savedInstanceState == null && !repeated) receive(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
    }

    private fun receive(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW) {
            val link = intent.data?.takeIf { it.scheme == "samepaste" && it.host == "join" }?.toString()
            if (link != null && link.length <= 500) deliver(listOf(mapOf("link" to link)))
            return
        }
        val uris = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java))
            Intent.ACTION_SEND_MULTIPLE ->
                IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
            else -> return
        }
        if (uris.isEmpty()) {
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            if (!text.isNullOrBlank()) deliver(listOf(mapOf("text" to text)))
            return
        }
        thread {
            val copies = uris.map(::copy)
            runOnUiThread { deliver(copies) }
        }
    }

    private fun deliver(items: List<Map<String, String?>>) {
        shared += items
        channel?.invokeMethod("shared", null)
    }

    /** Copies into our cache, because read access ends with this activity. An empty map means it failed. */
    private fun copy(uri: Uri): Map<String, String?> {
        // Another app must not be able to make us send out our own private files.
        if (uri.scheme != ContentResolver.SCHEME_CONTENT || uri.authority.orEmpty().startsWith(packageName)) return emptyMap()
        val target = File(cacheDir, "shared-${UUID.randomUUID()}")
        return try {
            val name = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                if (it.moveToFirst()) it.getString(0) else null
            }
            val input = contentResolver.openInputStream(uri) ?: return emptyMap()
            input.use { from -> target.outputStream().use { from.copyTo(it) } }
            mapOf("path" to target.path, "name" to (name ?: "file"), "mime" to contentResolver.getType(uri))
        } catch (e: Exception) {
            target.delete()
            emptyMap()
        }
    }
}
