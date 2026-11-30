package com.harkcluster.node

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileInputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.MessageDigest
import kotlin.concurrent.thread

/**
 * «Папки для Argus»: folders the user picked on the phone (SAF, ACTION_OPEN_DOCUMENT_TREE + persistable READ
 * permission), served READ-ONLY to Argus on the PC so «Поиск» (desktop rag.rs) can index them.
 *
 * Folders: prefs "node"/"files_roots" = JSON array [{"uri","name"}]. Root id = first 12 hex of sha256(uri).
 *
 * HTTP/1.1 on :[PORT] (127.0.0.1 in USB mode — the PC comes through `adb forward`; 0.0.0.0 in Wi-Fi mode).
 * One request per connection (Connection: close), only GET/HEAD:
 *   GET /files/roots                       → {"roots":[{"id","name"}]}
 *   GET /files/list?root=<id>&path=<rel>   → {"root","path","entries":[{"name","dir","size","mtime","mime"}]}
 *   GET /files/get?root=<id>&path=<rel>    → file bytes; `Range: bytes=a-b` → 206
 * EVERY request needs `Authorization: Bearer <node token hex>` — the same 32-byte token [AuthGateway] hands out by
 * PIN pairing (filesDir/rpc_token). No / wrong token → 401 (after a short delay). A USB PC (adb-authorized) reads the
 * token with `dumpsys activity service …/.RpcService files-token` (dumpsys needs the shell uid's DUMP permission —
 * other apps on the phone cannot call it).
 * Paths are walked name by name INSIDE the picked tree through DocumentsContract child queries ("..", "." and empty
 * segments are refused), so nothing outside the chosen folders is reachable. There is no write/delete endpoint.
 * (androidx.documentfile is not used: the no-Gradle APK build ships only the Kotlin stdlib — DocumentsContract
 * is what DocumentFile wraps.)
 *
 * NOTE: not yet run on a device (no Android toolchain in the dev sandbox).
 */
object Files {
    const val TAG = "ArgusFiles"
    const val PORT = 50064
    private const val PREF = "files_roots"
    private const val MAX_HEADER = 8192

    data class Root(val id: String, val uri: Uri, val name: String)

    @Volatile var running = false; private set
    @Volatile var host = "127.0.0.1"; private set
    @Volatile var error: String? = null; private set
    @Volatile var served = 0L; private set          // successful requests since start
    @Volatile var denied = 0L; private set          // 401s since start
    @Volatile var rootCount = 0; private set
    /** set by RpcService: the node is running (the server only runs together with the node) */
    @Volatile private var nodeOn = false
    @Volatile private var gen = 0
    private var server: ServerSocket? = null

    private fun prefs(ctx: Context) = ctx.getSharedPreferences(RpcService.PREFS, Context.MODE_PRIVATE)
    private fun log(s: String) { Log.i(TAG, s); RpcService.addLog("files: $s") }

    fun rootId(uri: String): String =
        MessageDigest.getInstance("SHA-256").digest(uri.toByteArray()).joinToString("") { "%02x".format(it.toInt() and 0xff) }.take(12)

    fun roots(ctx: Context): List<Root> {
        val arr = runCatching { JSONArray(prefs(ctx).getString(PREF, "[]")) }.getOrNull() ?: return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val u = o.optString("uri").takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            Root(rootId(u), Uri.parse(u), o.optString("name").ifEmpty { "папка" })
        }
    }

    private fun saveRoots(ctx: Context, list: List<Root>) {
        val arr = JSONArray(); list.forEach { arr.put(JSONObject().put("uri", it.uri.toString()).put("name", it.name)) }
        prefs(ctx).edit().putString(PREF, arr.toString()).apply()
    }

    /** Result of ACTION_OPEN_DOCUMENT_TREE: keep the read permission across reboots and remember the folder. */
    fun addTree(ctx: Context, uri: Uri): Root {
        val cr = ctx.contentResolver
        cr.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val name = runCatching {
            val doc = DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri))
            cr.query(doc, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull() ?: uri.lastPathSegment?.substringAfterLast(':') ?: "папка"
        val r = Root(rootId(uri.toString()), uri, name)
        saveRoots(ctx, roots(ctx).filter { it.id != r.id } + r)
        log("folder added: $name")
        sync(ctx)
        return r
    }

    fun removeRoot(ctx: Context, id: String) {
        val all = roots(ctx); val r = all.firstOrNull { it.id == id } ?: return
        runCatching { ctx.contentResolver.releasePersistableUriPermission(r.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        saveRoots(ctx, all.filter { it.id != id })
        log("folder removed: ${r.name}")
        sync(ctx)
    }

    /** Folders whose permission is still held (the user can revoke it in system settings). */
    fun granted(ctx: Context): Set<String> =
        ctx.contentResolver.persistedUriPermissions.filter { it.isReadPermission }.map { it.uri.toString() }.toSet()

    /**
     * Run the server while the node runs and at least one folder is chosen; address follows the Wi-Fi mode.
     * Called after the folder list changes; RpcService calls [node] on start / reconfigure / destroy.
     */
    fun node(ctx: Context, on: Boolean) { nodeOn = on; sync(ctx) }

    @Synchronized fun sync(ctx: Context) {
        val app = ctx.applicationContext
        rootCount = roots(app).size
        val want = nodeOn && rootCount > 0
        val wantHost = if (RpcService.wifi) "0.0.0.0" else "127.0.0.1"
        if (!want) { if (running) stop("no folders / node stopped"); return }
        if (running && host == wantHost) return
        if (running) stop("mode changed")
        start(app, wantHost)
    }

    @Synchronized private fun start(ctx: Context, bindHost: String) {
        AuthGateway.loadToken(ctx)          // make sure a token exists (created on first use)
        host = bindHost; running = true; error = null
        val my = ++gen
        fun live() = running && gen == my
        thread(name = "argus-files", isDaemon = true) {
            var ss: ServerSocket? = null
            for (i in 0 until 20) {
                if (!live()) return@thread
                ss = runCatching { ServerSocket().apply { reuseAddress = true; bind(InetSocketAddress(bindHost, PORT)) } }
                    .onFailure { if (i == 19) { error = "порт $PORT занят: ${it.message}"; log("cannot bind $bindHost:$PORT — ${it.message}") } }
                    .getOrNull()
                if (ss != null) break
                Thread.sleep(500)
            }
            if (ss == null) { synchronized(this) { if (gen == my) running = false }; return@thread }
            synchronized(this) { if (!live()) { runCatching { ss.close() }; return@thread }; server = ss }
            log("read-only file server on $bindHost:$PORT ($rootCount folder(s), token required)")
            while (live()) {
                val c = try { ss.accept() } catch (_: Exception) { if (live()) { Thread.sleep(200); continue } else break }
                thread(name = "argus-files-conn", isDaemon = true) { handle(ctx, c) }
            }
        }
    }

    @Synchronized fun stop(why: String) {
        if (!running && server == null) return
        running = false; gen++; error = null
        runCatching { server?.close() }; server = null
        log("stopped ($why)")
    }

    /** roles map entry (beacon / argus-status): the PC's nodesvc.rs finds the service by the "files" key. */
    fun json(): JSONObject = JSONObject()
        .put("state", if (running && error == null) "ready" else if (error != null) "error" else "idle")
        .put("port", PORT).put("roots", rootCount).put("auth", "bearer").apply { error?.let { put("error", it.take(200)) } }

    // ------------------------------------------------------------------ HTTP

    private class Req(val method: String, val path: String, val query: Map<String, String>, val headers: Map<String, String>)

    private fun readHead(inp: InputStream): String? {
        val sb = StringBuilder()
        while (sb.length < MAX_HEADER) {
            val b = inp.read(); if (b < 0) return null
            sb.append(b.toChar())
            if (sb.endsWith("\r\n\r\n") || sb.endsWith("\n\n")) return sb.toString()
        }
        return null
    }

    private fun parse(head: String): Req? {
        val lines = head.split("\n").map { it.trimEnd('\r') }.filter { it.isNotEmpty() }
        val parts = lines.firstOrNull()?.split(' ') ?: return null
        if (parts.size < 2) return null
        val target = parts[1]
        val path = target.substringBefore('?')
        val query = HashMap<String, String>()
        if ('?' in target) for (kv in target.substringAfter('?').split('&')) {
            if (kv.isEmpty()) continue
            val k = runCatching { URLDecoder.decode(kv.substringBefore('='), "UTF-8") }.getOrNull() ?: return null
            val v = runCatching { URLDecoder.decode(kv.substringAfter('=', ""), "UTF-8") }.getOrNull() ?: return null
            query[k] = v
        }
        val headers = HashMap<String, String>()
        for (l in lines.drop(1)) { val i = l.indexOf(':'); if (i > 0) headers[l.substring(0, i).trim().lowercase()] = l.substring(i + 1).trim() }
        return Req(parts[0].uppercase(), path, query, headers)
    }

    private fun send(out: OutputStream, code: Int, status: String, body: ByteArray, type: String = "application/json; charset=utf-8",
                     extra: Map<String, String> = emptyMap(), head: Boolean = false) {
        val sb = StringBuilder("HTTP/1.1 $code $status\r\nContent-Type: $type\r\nContent-Length: ${body.size}\r\nConnection: close\r\n" +
            "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n")
        extra.forEach { (k, v) -> sb.append("$k: $v\r\n") }
        sb.append("\r\n")
        out.write(sb.toString().toByteArray()); if (!head) out.write(body); out.flush()
    }
    private fun sendJson(out: OutputStream, code: Int, status: String, j: JSONObject, head: Boolean = false, extra: Map<String, String> = emptyMap()) =
        send(out, code, status, j.toString().toByteArray(), extra = extra, head = head)
    private fun err(out: OutputStream, code: Int, status: String, msg: String, extra: Map<String, String> = emptyMap()) =
        sendJson(out, code, status, JSONObject().put("error", msg), extra = extra)

    private fun authorized(ctx: Context, h: String?): Boolean {
        val got = h?.takeIf { it.startsWith("Bearer ", ignoreCase = true) }?.substring(7)?.trim()?.lowercase() ?: return false
        val want = AuthGateway.loadToken(ctx).joinToString("") { "%02x".format(it.toInt() and 0xff) }
        return MessageDigest.isEqual(got.toByteArray(), want.toByteArray())
    }

    private fun handle(ctx: Context, c: Socket) {
        try {
            c.soTimeout = 15_000; c.tcpNoDelay = true
            val inp = c.getInputStream(); val out = c.getOutputStream()
            val req = readHead(inp)?.let(::parse) ?: run { err(out, 400, "Bad Request", "bad request"); return }
            if (req.method != "GET" && req.method != "HEAD") { err(out, 405, "Method Not Allowed", "read-only", mapOf("Allow" to "GET, HEAD")); return }
            if (!authorized(ctx, req.headers["authorization"])) {
                denied++; Thread.sleep(300)
                err(out, 401, "Unauthorized", "token required", mapOf("WWW-Authenticate" to "Bearer realm=\"argus-files\"")); return
            }
            val head = req.method == "HEAD"
            when (req.path) {
                "/files/roots" -> {
                    val ok = granted(ctx)
                    val arr = JSONArray()
                    roots(ctx).forEach { arr.put(JSONObject().put("id", it.id).put("name", it.name).put("ok", it.uri.toString() in ok)) }
                    sendJson(out, 200, "OK", JSONObject().put("roots", arr), head)
                }
                "/files/list" -> list(ctx, req, out, head)
                "/files/get" -> get(ctx, req, out, head)
                else -> { err(out, 404, "Not Found", "unknown path"); return }
            }
            served++
        } catch (_: Exception) {
        } finally { runCatching { c.close() } }
    }

    private class Doc(val id: String, val name: String, val mime: String, val size: Long, val mtime: Long) {
        val dir get() = mime == DocumentsContract.Document.MIME_TYPE_DIR
    }

    private val COLS = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED)

    private fun children(ctx: Context, tree: Uri, parentId: String): List<Doc> {
        val u = DocumentsContract.buildChildDocumentsUriUsingTree(tree, parentId)
        val r = ArrayList<Doc>()
        ctx.contentResolver.query(u, COLS, null, null, null)?.use { c ->
            while (c.moveToNext()) {
                val id = c.getString(0); val name = c.getString(1)
                if (id != null && name != null) r.add(Doc(id, name, c.getString(2) ?: "application/octet-stream",
                    if (c.isNull(3)) -1L else c.getLong(3), if (c.isNull(4)) 0L else c.getLong(4)))
            }
        }
        return r
    }

    /** root id + relative path → document inside that tree, walking names from the tree root (no escape possible). */
    private fun resolve(ctx: Context, req: Req, out: OutputStream): Pair<Root, Doc>? {
        val root = roots(ctx).firstOrNull { it.id == req.query["root"] } ?: run { err(out, 404, "Not Found", "unknown root"); return null }
        if (root.uri.toString() !in granted(ctx)) { err(out, 403, "Forbidden", "folder permission revoked on the phone"); return null }
        val segs = (req.query["path"] ?: "").replace('\\', '/').split('/').filter { it.isNotEmpty() }
        if (segs.any { it == "." || it == ".." || it.contains('\u0000') }) { err(out, 400, "Bad Request", "bad path"); return null }
        var cur = Doc(DocumentsContract.getTreeDocumentId(root.uri), root.name, DocumentsContract.Document.MIME_TYPE_DIR, -1, 0)
        for (s in segs) {
            if (!cur.dir) { err(out, 404, "Not Found", "not found"); return null }
            cur = children(ctx, root.uri, cur.id).firstOrNull { it.name == s } ?: run { err(out, 404, "Not Found", "not found"); return null }
        }
        return root to cur
    }

    private fun list(ctx: Context, req: Req, out: OutputStream, head: Boolean) {
        val (root, d) = resolve(ctx, req, out) ?: return
        if (!d.dir) { err(out, 400, "Bad Request", "not a folder"); return }
        val arr = JSONArray()
        children(ctx, root.uri, d.id).sortedWith(compareBy({ !it.dir }, { it.name.lowercase() })).forEach {
            arr.put(JSONObject().put("name", it.name).put("dir", it.dir).put("size", it.size).put("mtime", it.mtime / 1000).put("mime", it.mime))
        }
        sendJson(out, 200, "OK", JSONObject().put("root", root.id).put("path", req.query["path"] ?: "").put("entries", arr), head)
    }

    private fun get(ctx: Context, req: Req, out: OutputStream, head: Boolean) {
        val (root, d) = resolve(ctx, req, out) ?: return
        if (d.dir) { err(out, 400, "Bad Request", "is a folder"); return }
        val uri = DocumentsContract.buildDocumentUriUsingTree(root.uri, d.id)
        val pfd = ctx.contentResolver.openFileDescriptor(uri, "r") ?: run { err(out, 500, "Internal Server Error", "cannot open"); return }
        pfd.use {
            val size = if (pfd.statSize >= 0) pfd.statSize else d.size
            var start = 0L; var end = size - 1; var partial = false
            req.headers["range"]?.let { r ->
                val m = Regex("""bytes=(\d*)-(\d*)""").matchEntire(r.trim())
                if (m != null && size > 0) {
                    val a = m.groupValues[1]; val b = m.groupValues[2]
                    when {
                        a.isEmpty() && b.isNotEmpty() -> { start = (size - b.toLong()).coerceAtLeast(0); end = size - 1 }
                        a.isNotEmpty() -> { start = a.toLong(); end = if (b.isEmpty()) size - 1 else minOf(b.toLong(), size - 1) }
                    }
                    if (start > end || start >= size) {
                        err(out, 416, "Range Not Satisfiable", "bad range", mapOf("Content-Range" to "bytes */$size")); return
                    }
                    partial = true
                }
            }
            val len = if (size >= 0) end - start + 1 else -1L
            val hdr = StringBuilder(if (partial) "HTTP/1.1 206 Partial Content\r\n" else "HTTP/1.1 200 OK\r\n")
            hdr.append("Content-Type: ${d.mime}\r\nAccept-Ranges: bytes\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n")
            if (len >= 0) hdr.append("Content-Length: $len\r\n")
            if (partial) hdr.append("Content-Range: bytes $start-$end/$size\r\n")
            hdr.append("\r\n")
            out.write(hdr.toString().toByteArray())
            if (head) { out.flush(); return }
            FileInputStream(pfd.fileDescriptor).use { fin ->
                if (start > 0) runCatching { fin.channel.position(start) }.onFailure { var s = start; while (s > 0) { val k = fin.skip(s); if (k <= 0) break; s -= k } }
                val buf = ByteArray(64 shl 10)
                var left = if (len >= 0) len else Long.MAX_VALUE
                while (left > 0) {
                    val n = fin.read(buf, 0, minOf(buf.size.toLong(), left).toInt()); if (n < 0) break
                    out.write(buf, 0, n); left -= n
                }
            }
            out.flush()
        }
    }
}
