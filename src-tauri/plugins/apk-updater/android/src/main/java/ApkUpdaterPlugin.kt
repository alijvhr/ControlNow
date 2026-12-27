package io.github.alijvhr.controlnow.updater

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.WebView
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

// A distinct class keeps this provider from clashing with the app's own FileProvider in the merged manifest.
class UpdateFileProvider : FileProvider()

@InvokeArg
class InstallArgs {
    lateinit var url: String
    lateinit var onProgress: Channel
}

@TauriPlugin
class ApkUpdaterPlugin(private val activity: Activity) : Plugin(activity) {
    private val updates = File(activity.cacheDir, "updates")

    // The APK of the last update stays in the cache; nothing reads it once the app starts again.
    override fun load(webView: WebView) {
        updates.deleteRecursively()
    }

    @Command
    fun install(invoke: Invoke) {
        val args = invoke.parseArgs(InstallArgs::class.java)
        if (!args.url.startsWith("https://")) {
            invoke.reject("The update address must use HTTPS.")
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
            activity.startActivity(
                Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
            )
            invoke.reject("Allow ControlNow to install apps, then install the update again.")
            return
        }
        thread {
            try {
                updates.deleteRecursively()
                updates.mkdirs()
                val apk = File(updates, "ControlNow.apk")
                download(args, apk)
                val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
                val intent = Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.runOnUiThread { activity.startActivity(intent) }
                invoke.resolve()
            } catch (error: Exception) {
                updates.deleteRecursively()
                invoke.reject(error.message ?: "Could not download the update.")
            }
        }
    }

    private fun download(args: InstallArgs, apk: File) {
        val connection = URL(args.url).openConnection() as HttpURLConnection
        connection.connectTimeout = 15000
        connection.readTimeout = 60000
        try {
            if (connection.responseCode != HttpURLConnection.HTTP_OK) {
                throw IOException("Download failed (${connection.responseCode})")
            }
            val total = connection.contentLengthLong
            var received = 0L
            var reported = 0L
            connection.inputStream.use { input ->
                apk.outputStream().use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        output.write(buffer, 0, count)
                        received += count
                        if (received - reported >= 256 * 1024 || received == total) {
                            reported = received
                            args.onProgress.send(JSObject().put("received", received).put("total", total))
                        }
                    }
                }
            }
            if (total > 0 && received != total) throw IOException("The download ended early.")
        } finally {
            connection.disconnect()
        }
    }
}
