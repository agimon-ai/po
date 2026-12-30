package expo.modules.pobundlestore

import android.util.Base64
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/**
 * Verified plugin modules live in the app's no-backup files folder: the system never clears it as
 * it clears the cache, and auto-backup skips it because a computer can always resend it.
 */
class PoBundleStoreModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("PoBundleStore")

    AsyncFunction("read") { scope: String, path: String ->
      val target = file(scope, path)
      if (target.isFile) Base64.encodeToString(target.readBytes(), Base64.NO_WRAP) else null
    }

    AsyncFunction("write") { scope: String, path: String, base64: String ->
      val bytes = Base64.decode(base64, Base64.NO_WRAP)
      val target = file(scope, path)
      synchronized(this@PoBundleStoreModule) {
        target.parentFile?.mkdirs()
        // Atomic: an interrupted write leaves the previous file, never a partial one.
        val staged = File(target.parentFile, "${target.name}.partial")
        staged.writeBytes(bytes)
        check(staged.renameTo(target)) { "Cannot store bundle file" }
      }
    }

    AsyncFunction("remove") { scope: String, path: String ->
      val target = file(scope, path)
      if (target.exists()) target.delete()
    }

    AsyncFunction("clear") { scope: String ->
      root(scope).deleteRecursively()
    }

    AsyncFunction("list") { scope: String, directory: String ->
      file(scope, directory).list()?.toList() ?: emptyList()
    }
  }

  private fun base(): File {
    val context = requireNotNull(appContext.reactContext) { "No React context" }
    return File(context.noBackupFilesDir, "po/bundles")
  }

  private fun root(scope: String) = File(base(), segment(scope))

  private fun file(scope: String, path: String): File =
    path.split("/").fold(root(scope)) { parent, part -> File(parent, segment(part)) }

  /** One path segment: no separators, no `.` or `..`, so a path never leaves its host's folder. */
  private fun segment(value: String): String {
    require(value != "." && value != ".." && value.length <= 200 && SEGMENT.matches(value)) { "Invalid bundle path" }
    return value
  }

  private companion object {
    val SEGMENT = Regex("^[A-Za-z0-9._%-]+$")
  }
}
