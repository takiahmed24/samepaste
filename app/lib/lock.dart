// Locks and opens items on this phone. Must match cloud/web/lock.js, server/cloud.mjs and test/vectors.json.
import 'dart:convert';
import 'dart:isolate';
import 'dart:math';
import 'dart:typed_data';

import 'package:crypto/crypto.dart' as hash;
import 'package:cryptography/cryptography.dart';

const partSize = 1024 * 1024;
const maxCloudFile = 25 * partSize;

int partCount(int size) => (size + partSize - 1) ~/ partSize;
String metaAad(String id) => 'sp1|meta|$id';
String partAad(String id, int n, int count) => 'sp1|part|$id|$n|$count';

Uint8List randomBytes(int n) {
  final r = Random.secure();
  return Uint8List.fromList([for (var i = 0; i < n; i++) r.nextInt(256)]);
}

/// Gives nonce, locked bytes and tag in one piece. Runs beside the screen, so nothing stutters.
Future<Uint8List> seal(Uint8List key, String aad, Uint8List plain, {Uint8List? nonce}) => Isolate.run(() async {
  final box = await AesGcm.with256bits().encrypt(
    plain,
    secretKey: SecretKey(key),
    nonce: nonce ?? randomBytes(12),
    aad: utf8.encode(aad),
  );
  return box.concatenation();
});

/// Throws when the key, the place ([aad]) or the bytes do not fit.
Future<Uint8List> unseal(Uint8List key, String aad, Uint8List data) => Isolate.run(() async {
  if (data.length < 28) throw const FormatException('Too short');
  final box = SecretBox.fromConcatenation(data, nonceLength: 12, macLength: 16);
  return Uint8List.fromList(await AesGcm.with256bits().decrypt(box, secretKey: SecretKey(key), aad: utf8.encode(aad)));
});

Future<String> sealMeta(Uint8List key, String id, Map<String, dynamic> meta, {Uint8List? nonce}) async =>
    base64.encode(await seal(key, metaAad(id), utf8.encode(jsonEncode(meta)), nonce: nonce));

Future<Object?> openMeta(Uint8List key, String id, String text) async =>
    jsonDecode(utf8.decode(await unseal(key, metaAad(id), base64.decode(text))));

const _letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/// What a code or link says. [address] is null when only the 26 letters were given.
class Invite {
  Invite(this.code, this.address);
  final String code;
  final Uri? address;

  /// Takes the letters, `https://<address>/#<letters>` or `samepaste://join/<letters>?at=<address>`.
  /// Null when it is none of these. This may come from any app or page, so it is only read here, never used.
  static Invite? read(String text) {
    final t = text.trim();
    if (!t.contains('://')) {
      final code = _clean(t.split('#').last);
      return code == null ? null : Invite(code, null);
    }
    final u = Uri.tryParse(t);
    if (u == null) return null;
    final app = u.scheme == 'samepaste';
    if (app && (u.host != 'join' || u.pathSegments.length != 1)) return null;
    final String? at;
    final String? code;
    try {
      code = _clean(app ? u.pathSegments.single : Uri.decodeComponent(u.fragment));
      at = app ? u.queryParameters['at'] : t;
    } on ArgumentError {
      return null;
    } on FormatException {
      return null;
    }
    if (code == null) return null;
    if (at == null) return Invite(code, null);
    final address = cloudAddress(at);
    return address == null ? null : Invite(code, address);
  }

  static String? _clean(String s) {
    final c = s.replaceAll(RegExp(r'[\s-]'), '').toUpperCase();
    return RegExp(r'^[A-Z2-7]{26}$').hasMatch(c) ? c : null;
  }
}

/// Only https, except for tests on this device.
Uri? cloudAddress(String text) {
  final u = Uri.tryParse(text);
  if (u == null || u.host.isEmpty || u.userInfo.isNotEmpty) return null;
  if (u.scheme != 'https' && !(u.scheme == 'http' && (u.host == 'localhost' || u.host == '127.0.0.1'))) return null;
  return Uri(scheme: u.scheme, host: u.host, port: u.hasPort ? u.port : null);
}

Uint8List codeToSecret(String code) {
  final out = Uint8List(16);
  var bits = 0, value = 0, at = 0;
  for (final c in code.split('')) {
    value = ((value << 5) | _letters.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8 && at < 16) {
      bits -= 8;
      out[at++] = value >> bits;
    }
  }
  return out;
}

({String pid, Uint8List boxKey}) openInvite(Uint8List secret) {
  // HKDF-SHA256 with an empty salt. One block is enough for up to 32 bytes.
  final mid = hash.Hmac(hash.sha256, Uint8List(32)).convert(secret).bytes;
  Uint8List derive(String info, int size) =>
      Uint8List.fromList(hash.Hmac(hash.sha256, mid).convert([...utf8.encode(info), 1]).bytes.sublist(0, size));
  return (pid: base64Url.encode(derive('sp1 pid', 16)).replaceAll('=', ''), boxKey: derive('sp1 box', 32));
}

Future<Uint8List> openBox(Uint8List boxKey, String pid, String box) => unseal(boxKey, 'sp1|box|$pid', base64.decode(box));
