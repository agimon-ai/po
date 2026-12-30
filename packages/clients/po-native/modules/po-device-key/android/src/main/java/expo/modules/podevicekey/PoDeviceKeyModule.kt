package expo.modules.podevicekey

import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.atomic.AtomicBoolean

class PoDeviceKeyModule : Module() {
  private val signing = AtomicBoolean(false)

  override fun definition() = ModuleDefinition {
    Name("PoDeviceKey")

    AsyncFunction("generateKey") { alias: String, options: Map<String, Boolean> ->
      synchronized(this@PoDeviceKeyModule) {
        val name = keyAlias(alias)
        check(!store().containsAlias(name)) { "Device key already exists" }
        val biometrics = requireNotNull(options["requireBiometrics"]) { "Missing biometric policy" }
        val context = requireNotNull(appContext.reactContext)
        val strongBox = Build.VERSION.SDK_INT >= 28 &&
          context.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
        if (strongBox) {
          try {
            generate(name, biometrics, true)
          } catch (error: StrongBoxUnavailableException) {
            // StrongBox can be advertised but temporarily unavailable. TEE is still hardware.
            generate(name, biometrics, false)
          }
        } else {
          generate(name, biometrics, false)
        }
        try {
          publicInfo(name)
        } catch (error: Exception) {
          store().deleteEntry(name)
          throw error
        }
      }
    }

    AsyncFunction("getPublicKey") { alias: String -> publicInfo(keyAlias(alias)) }

    AsyncFunction("deleteKey") { alias: String ->
      synchronized(this@PoDeviceKeyModule) { store().deleteEntry(keyAlias(alias)) }
    }

    AsyncFunction("sign") { alias: String, message: String, promise: Promise ->
      if (!signing.compareAndSet(false, true)) {
        promise.reject("ERR_DEVICE_KEY_BUSY", "A device signature is already pending", null)
      } else {
        try {
          val name = keyAlias(alias)
          val privateKey = store().getKey(name, null) as? PrivateKey
            ?: error("Device key not found")
          val info = keyInfo(privateKey)
          requireHardware(info)
          val bytes = Base64.decode(message, Base64.DEFAULT)
          val signer = Signature.getInstance("SHA256withECDSA")
          signer.initSign(privateKey)
          if (!info.isUserAuthenticationRequired) {
            signer.update(bytes)
            promise.resolve(Base64.encodeToString(signer.sign(), Base64.NO_WRAP))
            signing.set(false)
          } else {
            val activity = appContext.currentActivity as? FragmentActivity
              ?: error("A foreground activity is required for biometrics")
            val prompt = BiometricPrompt(activity, ContextCompat.getMainExecutor(activity),
              object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationError(code: Int, message: CharSequence) {
                  signing.set(false)
                  promise.reject("ERR_DEVICE_KEY_AUTH", message.toString(), null)
                }

                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                  try {
                    val authorized = requireNotNull(result.cryptoObject?.signature)
                    authorized.update(bytes)
                    promise.resolve(Base64.encodeToString(authorized.sign(), Base64.NO_WRAP))
                  } catch (error: Exception) {
                    promise.reject("ERR_DEVICE_KEY_SIGN", error.message, error)
                  } finally {
                    signing.set(false)
                  }
                }
              })
            val request = BiometricPrompt.PromptInfo.Builder()
              .setTitle("Confirm this action in Po")
              .setAllowedAuthenticators(androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_STRONG)
              .setNegativeButtonText("Cancel")
              .build()
            prompt.authenticate(request, BiometricPrompt.CryptoObject(signer))
          }
        } catch (error: Exception) {
          signing.set(false)
          promise.reject("ERR_DEVICE_KEY_SIGN", error.message, error)
        }
      }
    }.runOnQueue(Queues.MAIN)
  }

  private fun keyAlias(alias: String): String {
    require(Regex("^[A-Za-z0-9._-]{1,128}$").matches(alias)) { "Invalid device key alias" }
    return "ai.agimon.po.device-key.$alias"
  }

  private fun store(): KeyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

  private fun generate(name: String, biometrics: Boolean, strongBox: Boolean) {
    val parameters = KeyGenParameterSpec.Builder(name, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .setUserAuthenticationRequired(biometrics)
    if (biometrics) {
      if (Build.VERSION.SDK_INT >= 30) {
        parameters.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
      } else {
        parameters.setUserAuthenticationValidityDurationSeconds(-1)
      }
      parameters.setInvalidatedByBiometricEnrollment(true)
    }
    if (Build.VERSION.SDK_INT >= 28) parameters.setIsStrongBoxBacked(strongBox)
    KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
      initialize(parameters.build())
      generateKeyPair()
    }
  }

  private fun keyInfo(key: PrivateKey): KeyInfo =
    KeyFactory.getInstance("EC", "AndroidKeyStore").getKeySpec(key, KeyInfo::class.java)

  private fun emulator(): Boolean = Build.FINGERPRINT.startsWith("generic") ||
    Build.FINGERPRINT.startsWith("unknown") || Build.MODEL.contains("Emulator") ||
    Build.MODEL.contains("Android SDK built for") || Build.HARDWARE in listOf("goldfish", "ranchu")

  private fun hardware(info: KeyInfo): Boolean = if (Build.VERSION.SDK_INT >= 31) {
    info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX ||
      info.securityLevel == KeyProperties.SECURITY_LEVEL_TRUSTED_ENVIRONMENT
  } else {
    info.isInsideSecureHardware
  }

  private fun requireHardware(info: KeyInfo) {
    check(hardware(info) || emulator()) { "Hardware-backed device keys are unavailable" }
  }

  private fun publicInfo(name: String): Map<String, String> {
    val store = store()
    val privateKey = store.getKey(name, null) as? PrivateKey ?: error("Device key not found")
    val info = keyInfo(privateKey)
    requireHardware(info)
    val publicKey = requireNotNull(store.getCertificate(name)).publicKey.encoded
    return mapOf(
      "publicKey" to Base64.encodeToString(publicKey, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP),
      "assurance" to if (emulator() || !hardware(info)) "software" else "hardware"
    )
  }
}
