import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'lock.dart';

class ApiError implements Exception {
  ApiError(this.status, this.message);
  final int status;
  final String message;
  @override
  String toString() => message;
}

/// This phone's place in the cloud: where it is, who we are there, and the key only our devices have.
class Cloud {
  Cloud({required this.address, required this.id, required this.token, required this.key});

  factory Cloud.fromJson(Map<String, dynamic> j) => Cloud(
    address: Uri.parse(j['address'] as String),
    id: j['id'] as String,
    token: j['token'] as String,
    key: base64.decode(j['key'] as String),
  );

  final Uri address;
  final String id, token;
  final Uint8List key;
  HttpClient? _http;

  Map<String, dynamic> toJson() => {'address': '$address', 'id': id, 'token': token, 'key': base64.encode(key)};

  HttpClient get _client => _http ??= HttpClient()..connectionTimeout = const Duration(seconds: 10);

  void close() {
    _http?.close(force: true);
    _http = null;
  }

  /// Uses the code once. Gives the new place and the name the cloud keeps for this phone.
  static Future<(Cloud, String)> claim(Uri address, String code, String name, String platform) async {
    final invite = openInvite(codeToSecret(code));
    final client = HttpClient()..connectionTimeout = const Duration(seconds: 10);
    try {
      final got = await _ask(client, address, null, 'POST', 'claim', {'pid': invite.pid, 'name': name, 'platform': platform})
          as Map<String, dynamic>;
      final Uint8List key;
      try {
        key = await openBox(invite.boxKey, invite.pid, got['box'] as String);
        if (key.length != 32) throw const FormatException('Bad key');
      } catch (_) {
        throw ApiError(400, 'This code does not fit. Make a new one on the PC.');
      }
      return (Cloud(address: address, id: got['id'] as String, token: got['token'] as String, key: key), got['name'] as String);
    } finally {
      client.close(force: true);
    }
  }

  /// JSON answers come back decoded, everything else as bytes.
  Future<dynamic> ask(String method, String path, [Object? body]) => _ask(_client, address, token, method, path, body);

  static Future<dynamic> _ask(HttpClient client, Uri address, String? token, String method, String path, Object? body) async {
    final req = await client.openUrl(method, address.resolve('/api/$path'));
    req.followRedirects = false; // the token goes to this address only
    req.headers.set('X-Client', 'app');
    if (token != null) req.headers.set('Authorization', 'Bearer $token');
    if (body != null) {
      final raw = body is Uint8List;
      final data = raw ? body : utf8.encode(jsonEncode(body));
      req.headers.contentType = raw ? ContentType.binary : ContentType.json;
      req.contentLength = data.length;
      req.add(data);
    }
    final res = await req.close().timeout(const Duration(seconds: 120));
    final bytes = await res
        .fold(BytesBuilder(copy: false), (b, c) => b..add(c))
        .timeout(const Duration(seconds: 120));
    dynamic answer = bytes.takeBytes();
    if (res.headers.contentType?.mimeType == 'application/json') answer = jsonDecode(utf8.decode(answer as Uint8List));
    if (res.statusCode >= 300) {
      throw ApiError(res.statusCode, answer is Map && answer['error'] is String ? answer['error'] as String : 'The cloud did not answer');
    }
    return answer;
  }

  Future<WebSocket> listen() => WebSocket.connect(
    '${address.replace(scheme: address.scheme == 'https' ? 'wss' : 'ws', path: '/api/events')}',
    headers: {'Authorization': 'Bearer $token'},
    customClient: _client,
  ).timeout(const Duration(seconds: 15));
}
