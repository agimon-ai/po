package expo.modules.polantls

import android.util.Base64
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.ConnectionSpec
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertPathValidatorException
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

private const val TRUST = "ERR_PO_LAN_TLS_TRUST"
private const val FAILURE = "ERR_PO_LAN_TLS"
private const val MAX_BYTES = 8 * 1024 * 1024
private const val MAX_HEADERS = 128
private const val MAX_HEADER_BYTES = 16 * 1024
private const val MAX_TRANSPORTS = 8
private const val MAX_SOCKETS = 4
private const val SOCKET_PATH = "/api/ws"
private val METHODS = setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")

/** The relay speaks sealed records of at most 128 KiB, so its sockets never need the LAN body ceiling. */
private const val RELAY_MAX_BYTES = 256 * 1024

/** The only address a relay transport reaches: wss, no user info, the exact route shape and the client role. */
private val RELAY_ADDRESS =
  Regex("^wss://[^/?#@]+/api/private-relay/[A-Za-z0-9_-]{1,128}/[A-Za-z0-9._:-]{1,128}\\?role=client$")

/** A refusal JavaScript can tell apart: the trust code is part of the message too, so it survives any wrapper. */
private class Refusal(val code: String, detail: String) :
  Exception(if (code == TRUST) "$TRUST: $detail" else detail) {
  companion object {
    fun trust(detail: String) = Refusal(TRUST, detail)
    fun failure(detail: String) = Refusal(FAILURE, detail)
  }
}

/**
 * The pin picks the certificate. Validation then runs with that certificate as the only anchor, so its
 * dates are still checked. The host name is still checked by OkHttp's own verifier, which is left in place.
 */
private class PinnedTrust(private val pin: ByteArray) : X509TrustManager {
  @Volatile var rejected = false

  override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    throw CertificateException("Client certificates are not accepted.")
  }

  override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
    try {
      val leaf = chain?.firstOrNull() ?: throw CertificateException("The server sent no certificate.")
      val digest = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
      if (!MessageDigest.isEqual(digest, pin)) throw CertificateException("This is not the paired certificate.")
      leaf.checkValidity()
      val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
        load(null, null)
        setCertificateEntry("paired", leaf)
      }
      val factory = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
      factory.trustManagers.filterIsInstance<X509TrustManager>().first()
        .checkServerTrusted(arrayOf(leaf), authType ?: "RSA")
    } catch (error: CertificateException) {
      rejected = true
      throw error
    }
  }

  override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

private fun decode(value: String): ByteArray {
  val bytes = try {
    Base64.decode(value, Base64.NO_WRAP)
  } catch (error: IllegalArgumentException) {
    throw Refusal.failure("Invalid body encoding.")
  }
  if (bytes.size > MAX_BYTES) throw Refusal.failure("The body is too large.")
  return bytes
}

/**
 * One paired computer: its own client, its own certificate rule, nothing shared with another host.
 * A LAN transport always has a pin and no relay address. A relay transport has the opposite: the platform
 * trust store and one exact socket address, and it carries no HTTP. The two never mix on one transport.
 */
private class Transport(
  private val transportId: String,
  val host: String,
  val port: Int,
  val pin: ByteArray?,
  val relayUrl: String?,
  private val emit: (Map<String, Any?>) -> Unit,
) {
  init {
    require((pin == null) != (relayUrl == null)) { "A transport is either pinned or a relay." }
  }

  private val trust = pin?.let { PinnedTrust(it) }
  private val frameLimit = if (relayUrl == null) MAX_BYTES else RELAY_MAX_BYTES
  private val calls = ConcurrentHashMap<String, Call>()
  private val sockets = ConcurrentHashMap<String, WebSocket>()
  private val closing = ConcurrentHashMap.newKeySet<String>()
  @Volatile private var closed = false

  // No cookie jar, cache or redirects, TLS 1.2+ only, and the default host name verifier stays.
  private val http: OkHttpClient = run {
    val builder = OkHttpClient.Builder()
    if (trust != null) {
      val context = SSLContext.getInstance("TLS")
      context.init(null, arrayOf(trust), SecureRandom())
      builder.sslSocketFactory(context.socketFactory, trust)
    }
    builder
      .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
      .protocols(listOf(Protocol.HTTP_1_1))
      .followRedirects(false)
      .followSslRedirects(false)
      .cookieJar(CookieJar.NO_COOKIES)
      .cache(null)
      .connectionPool(ConnectionPool(2, 30, TimeUnit.SECONDS))
      .connectTimeout(10, TimeUnit.SECONDS)
      .readTimeout(30, TimeUnit.SECONDS)
      .callTimeout(120, TimeUnit.SECONDS)
      .build()
  }

  // The same trust and pool, but an idle socket is healthy: pings keep it, not a read timeout.
  private val socketClient: OkHttpClient = http.newBuilder()
    .callTimeout(0, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.SECONDS)
    .pingInterval(30, TimeUnit.SECONDS)
    .build()

  private fun target(url: String, socket: Boolean): HttpUrl {
    val prefix = if (socket) "wss://" else "https://"
    if (!url.startsWith(prefix)) throw Refusal.failure("This LAN transport only reaches its paired host.")
    val parsed = ("https://" + url.removePrefix(prefix)).toHttpUrlOrNull()
      ?: throw Refusal.failure("Invalid LAN address.")
    if (!parsed.host.equals(host, ignoreCase = true) || parsed.port != port || parsed.username.isNotEmpty() ||
      parsed.password.isNotEmpty() || parsed.fragment != null
    ) throw Refusal.failure("This LAN transport only reaches its paired host.")
    // A relay address is matched exactly against the one given at open, so only the LAN path is checked here.
    if (socket && relayUrl == null && (parsed.encodedPath != SOCKET_PATH || parsed.query != null))
      throw Refusal.failure("Expected the Po protocol socket path.")
    return parsed
  }

  private fun build(url: HttpUrl, headers: List<List<String>>): Request.Builder {
    if (headers.size > MAX_HEADERS) throw Refusal.failure("Too many request headers.")
    val builder = Request.Builder().url(url)
    for (pair in headers) {
      if (pair.size != 2 || pair[0].length + pair[1].length > MAX_HEADER_BYTES) throw Refusal.failure("Invalid request header.")
      try {
        builder.addHeader(pair[0], pair[1])
      } catch (error: IllegalArgumentException) {
        throw Refusal.failure("Invalid request header.")
      }
    }
    return builder
  }

  /** A trust failure is a certificate, pin, host name or validity refusal. A dropped connection is not. */
  private fun refusal(error: Throwable, call: Call?): Refusal {
    val subject = if (relayUrl == null) "LAN" else "relay"
    if (call?.isCanceled() == true) return Refusal.failure("The $subject request was cancelled.")
    var cause: Throwable? = error
    var depth = 0
    while (cause != null && depth < 8) {
      if (cause is CertificateException || cause is CertPathValidatorException || cause is SSLPeerUnverifiedException)
        return Refusal.trust("The $subject certificate is not valid for the paired computer.")
      cause = cause.cause
      depth += 1
    }
    val pinned = trust
    if (pinned != null && pinned.rejected) {
      pinned.rejected = false
      return Refusal.trust("The $subject certificate does not match the paired computer.")
    }
    return Refusal.failure(if (relayUrl == null) "The LAN computer could not be reached." else "The relay could not be reached.")
  }

  fun request(requestId: String, method: String, url: String, headers: List<List<String>>, body: String?, promise: Promise) {
    val call: Call
    try {
      if (relayUrl != null) throw Refusal.failure("A relay transport carries only its socket.")
      if (closed) throw Refusal.failure("The LAN transport is closed.")
      if (method !in METHODS) throw Refusal.failure("Unsupported request method.")
      val builder = build(target(url, false), headers)
      val bytes = body?.let { decode(it) }
      val payload = when {
        method == "GET" || method == "HEAD" -> null
        bytes != null -> bytes.toRequestBody(null)
        else -> ByteArray(0).toRequestBody(null)
      }
      call = http.newCall(builder.method(method, payload).build())
    } catch (refusal: Refusal) {
      promise.reject(refusal.code, refusal.message, null)
      return
    }
    calls[requestId] = call
    call.enqueue(object : Callback {
      override fun onFailure(call: Call, e: IOException) {
        calls.remove(requestId)
        val refusal = refusal(e, call)
        promise.reject(refusal.code, refusal.message, null)
      }

      override fun onResponse(call: Call, response: Response) {
        calls.remove(requestId)
        response.use { settle(it, promise) }
      }
    })
  }

  private fun settle(response: Response, promise: Promise) {
    // A redirect is a trust failure. It is refused here, and OkHttp was told never to follow it.
    if (response.code in 300..399) {
      promise.reject(TRUST, Refusal.trust("The LAN host redirected the request.").message, null)
      return
    }
    val body = response.body
    if (response.code !in 200..599 || body == null || body.contentLength() > MAX_BYTES) {
      promise.reject(FAILURE, "The LAN host sent an invalid or oversized response.", null)
      return
    }
    val bytes = try {
      val source = body.source()
      if (source.request(MAX_BYTES + 1L)) null else source.readByteArray()
    } catch (error: IOException) {
      null
    }
    if (bytes == null) {
      promise.reject(FAILURE, "The LAN host sent an invalid or oversized response.", null)
      return
    }
    val merged = LinkedHashMap<String, MutableList<String>>()
    for ((name, value) in response.headers) merged.getOrPut(name.lowercase()) { mutableListOf() }.add(value)
    promise.resolve(
      mapOf(
        "status" to response.code,
        "headers" to merged.map { listOf(it.key, it.value.joinToString(", ")) },
        "bodyBase64" to Base64.encodeToString(bytes, Base64.NO_WRAP),
      ),
    )
  }

  fun cancel(requestId: String) {
    calls[requestId]?.cancel()
  }

  fun openSocket(socketId: String, url: String, headers: List<List<String>>) {
    if (relayUrl != null) throw Refusal.failure("A relay transport opens only its relay socket.")
    if (closed) throw Refusal.failure("The LAN transport is closed.")
    start(socketId, build(target(url, true), headers).build())
  }

  /**
   * No header, cookie, protocol or credential is sent: the capability travels only as the first message, and
   * only after `onOpen` has confirmed the socket is at this exact address. Redirects are off on this client.
   */
  fun openRelaySocket(socketId: String, url: String) {
    if (relayUrl == null || url != relayUrl) throw Refusal.trust("This transport only reaches its exact relay address.")
    if (closed) throw Refusal.failure("The relay transport is closed.")
    start(socketId, Request.Builder().url(target(url, true)).build())
  }

  private fun start(socketId: String, request: Request) {
    // Callbacks end a socket under the same lock, so one cannot finish before it is registered.
    synchronized(this) {
      if (sockets.size >= MAX_SOCKETS || sockets.containsKey(socketId)) throw Refusal.failure("Too many LAN sockets.")
      sockets[socketId] = socketClient.newWebSocket(request, listener(socketId))
    }
  }

  private fun event(socketId: String, kind: String): Map<String, Any?> =
    mapOf("transportId" to transportId, "socketId" to socketId, "kind" to kind)

  private fun listener(socketId: String) = object : WebSocketListener() {
    override fun onOpen(webSocket: WebSocket, response: Response) {
      if (relayUrl == null) return emit(event(socketId, "open"))
      // A redirect is already refused, but the socket that opened must still be the exact address asked for.
      val opened = "wss://" + response.request.url.toString().removePrefix("https://")
      if (opened != relayUrl) {
        end(socketId, Refusal.trust("The relay socket did not stay at its exact address."), 1008)
        webSocket.cancel()
        return
      }
      emit(event(socketId, "open") + ("url" to relayUrl))
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
      if (text.length > frameLimit) return overflow(webSocket, socketId)
      emit(event(socketId, "message") + ("text" to text))
    }

    override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
      if (bytes.size > frameLimit) return overflow(webSocket, socketId)
      emit(event(socketId, "message") + ("base64" to bytes.base64()))
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
      webSocket.close(1000, null)
    }

    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
      end(socketId, null, code)
    }

    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
      // A handshake answered with a redirect is refused as a trust failure, never followed.
      val refusal = if (response != null && response.code in 300..399) {
        Refusal.trust("The LAN host redirected the request.")
      } else {
        refusal(t, null)
      }
      end(socketId, refusal, 1006)
    }
  }

  private fun overflow(webSocket: WebSocket, socketId: String) {
    end(socketId, Refusal.failure("The LAN socket sent an invalid or oversized frame."), 1009)
    webSocket.cancel()
  }

  /** The one place a socket ends, whichever callback arrives first. */
  private fun end(socketId: String, refusal: Refusal?, closeCode: Int) {
    synchronized(this) {
      if (sockets.remove(socketId) == null) return
    }
    val requested = closing.remove(socketId)
    if (!requested && refusal != null) {
      emit(event(socketId, "error") + mapOf("code" to refusal.code, "message" to refusal.message))
    }
    // The relay tells a refused join (a policy close) from a dropped connection by this code.
    emit(if (relayUrl == null) event(socketId, "close") else event(socketId, "close") + ("code" to closeCode))
  }

  fun send(socketId: String, base64: String, promise: Promise) {
    val socket = sockets[socketId]
    val bytes = try {
      decode(base64)
    } catch (refusal: Refusal) {
      null
    }
    if (socket == null || bytes == null || bytes.size > frameLimit || !socket.send(bytes.toByteString())) {
      promise.reject(FAILURE, "The LAN socket send failed.", null)
    } else {
      promise.resolve()
    }
  }

  /** Text frames exist for the relay's join message only. */
  fun sendText(socketId: String, text: String, promise: Promise) {
    val socket = sockets[socketId]
    if (relayUrl == null || socket == null || text.toByteArray(Charsets.UTF_8).size > RELAY_MAX_BYTES || !socket.send(text)) {
      promise.reject(FAILURE, "The relay socket send failed.", null)
    } else {
      promise.resolve()
    }
  }

  fun closeSocket(socketId: String) {
    val socket = sockets[socketId] ?: return
    closing.add(socketId)
    socket.close(1000, null)
  }

  fun close() {
    closed = true
    calls.values.forEach { it.cancel() }
    calls.clear()
    val open = synchronized(this) {
      val all = sockets.values.toList()
      sockets.clear()
      all
    }
    open.forEach { it.cancel() }
    http.dispatcher.executorService.shutdown()
    http.connectionPool.evictAll()
  }
}

class PoLanTlsModule : Module() {
  private val transports = ConcurrentHashMap<String, Transport>()

  override fun definition() = ModuleDefinition {
    Name("PoLanTls")
    Events("onSocket")

    OnDestroy {
      transports.values.forEach { it.close() }
      transports.clear()
    }

    Function("openTransport") { transportId: String, origin: String, certificateSha256: String ->
      val url = origin.toHttpUrlOrNull()
      val pin = decodePin(certificateSha256)
      if (url == null || url.scheme != "https" || url.encodedPath != "/" || url.query != null || url.fragment != null ||
        url.username.isNotEmpty() || url.password.isNotEmpty() || pin == null
      ) throw Refusal.failure("Invalid LAN origin or certificate pin.")
      synchronized(transports) {
        val existing = transports[transportId]
        if (existing != null) {
          if (existing.relayUrl != null || !existing.host.equals(url.host, ignoreCase = true) || existing.port != url.port ||
            existing.pin?.contentEquals(pin) != true
          ) throw Refusal.failure("This LAN transport is already bound to another host.")
        } else {
          if (transports.size >= MAX_TRANSPORTS) throw Refusal.failure("Too many LAN transports.")
          transports[transportId] = Transport(transportId, url.host, url.port, pin, null) { body -> sendEvent("onSocket", body) }
        }
      }
      Unit
    }

    Function("openRelayTransport") { transportId: String, relayUrl: String ->
      val url = if (RELAY_ADDRESS.matches(relayUrl)) ("https://" + relayUrl.removePrefix("wss://")).toHttpUrlOrNull() else null
      if (url == null || url.username.isNotEmpty() || url.password.isNotEmpty() || url.fragment != null)
        throw Refusal.trust("Invalid relay address.")
      synchronized(transports) {
        val existing = transports[transportId]
        if (existing != null) {
          if (existing.relayUrl != relayUrl) throw Refusal.failure("This transport is already bound to another address.")
        } else {
          if (transports.size >= MAX_TRANSPORTS) throw Refusal.failure("Too many LAN transports.")
          transports[transportId] = Transport(transportId, url.host, url.port, null, relayUrl) { body -> sendEvent("onSocket", body) }
        }
      }
      Unit
    }

    Function("closeTransport") { transportId: String ->
      transports.remove(transportId)?.close()
      Unit
    }

    AsyncFunction("request") { transportId: String, requestId: String, method: String, url: String,
      headers: List<List<String>>, body: String?, promise: Promise ->
      val transport = transports[transportId]
      if (transport == null) {
        promise.reject(FAILURE, "The LAN transport is closed.", null)
      } else {
        transport.request(requestId, method, url, headers, body, promise)
      }
    }

    Function("cancelRequest") { transportId: String, requestId: String ->
      transports[transportId]?.cancel(requestId)
      Unit
    }

    Function("openSocket") { transportId: String, socketId: String, url: String, headers: List<List<String>> ->
      val transport = transports[transportId] ?: throw Refusal.failure("The LAN transport is closed.")
      transport.openSocket(socketId, url, headers)
      Unit
    }

    Function("openRelaySocket") { transportId: String, socketId: String, url: String ->
      val transport = transports[transportId] ?: throw Refusal.failure("The relay transport is closed.")
      transport.openRelaySocket(socketId, url)
      Unit
    }

    AsyncFunction("sendSocketText") { transportId: String, socketId: String, text: String, promise: Promise ->
      val transport = transports[transportId]
      if (transport == null) {
        promise.reject(FAILURE, "The relay socket is not open.", null)
      } else {
        transport.sendText(socketId, text, promise)
      }
    }

    AsyncFunction("sendSocket") { transportId: String, socketId: String, bodyBase64: String, promise: Promise ->
      val transport = transports[transportId]
      if (transport == null) {
        promise.reject(FAILURE, "The LAN socket is not open.", null)
      } else {
        transport.send(socketId, bodyBase64, promise)
      }
    }

    Function("closeSocket") { transportId: String, socketId: String ->
      transports[transportId]?.closeSocket(socketId)
      Unit
    }
  }

  /** A base64url SHA-256 of the leaf certificate's DER bytes, exactly 32 bytes once decoded. */
  private fun decodePin(value: String): ByteArray? {
    if (value.length != 43) return null
    return try {
      Base64.decode(value, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING).takeIf { it.size == 32 }
    } catch (error: IllegalArgumentException) {
      null
    }
  }
}
