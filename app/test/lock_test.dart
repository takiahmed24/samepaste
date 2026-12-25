// The same examples as the PC and the web page use.
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:samepaste/lock.dart';
import 'package:samepaste/store.dart';

Uint8List hex(String s) => Uint8List.fromList([for (var i = 0; i < s.length; i += 2) int.parse(s.substring(i, i + 2), radix: 16)]);

void main() {
  final v = jsonDecode(File('../test/vectors.json').readAsStringSync()) as Map<String, dynamic>;
  final key = hex(v['spaceKey'] as String), nonce = hex(v['nonce'] as String);
  final id = v['id'] as String;
  final meta = v['meta'] as Map, part = v['part'] as Map, invite = v['invite'] as Map;

  test('texts and parts are locked the same way as on the other devices', () async {
    final m = jsonDecode(meta['json'] as String) as Map<String, dynamic>;
    expect(await sealMeta(key, id, m, nonce: nonce), meta['sealed']);
    expect(await openMeta(key, id, meta['sealed'] as String), m);
    final aad = partAad(id, part['n'] as int, part['count'] as int);
    expect(aad, part['aad']);
    expect(await seal(key, aad, hex(part['plain'] as String), nonce: nonce), hex(part['sealed'] as String));
    expect(await unseal(key, aad, hex(part['sealed'] as String)), hex(part['plain'] as String));
    await expectLater(unseal(key, partAad(id, 0, 3), hex(part['sealed'] as String)), throwsA(anything));
    expect([0, 1, partSize, partSize + 1].map(partCount), [0, 1, 1, 2]);
  });

  test('a pairing code opens its box', () async {
    final secret = codeToSecret(invite['code'] as String);
    expect(secret, hex(invite['secret'] as String));
    final got = openInvite(secret);
    expect(got.pid, invite['pid']);
    expect(got.boxKey, hex(invite['boxKey'] as String));
    expect(await openBox(got.boxKey, got.pid, invite['box'] as String), key);
  });

  test('codes and links are read, bad ones are not', () {
    const code = 'JVHE6UCRKJJVIVKWK5MFSWS3LQ';
    (String, String?)? read(String s) {
      final i = Invite.read(s);
      return i == null ? null : (i.code, i.address?.toString());
    }

    expect(read(' jvhe 6ucr kjjv ivkw k5mf sws3 lq\n'), (code, null));
    expect(read('https://samepaste.example.workers.dev/#$code'), (code, 'https://samepaste.example.workers.dev'));
    expect(read('samepaste://join/$code?at=https%3A%2F%2Fa.example'), (code, 'https://a.example'));
    expect(read('samepaste://join/$code?at=http%3A%2F%2Flocalhost%3A8787'), (code, 'http://localhost:8787'));
    expect(read('samepaste://join/$code'), (code, null));
    for (final bad in [
      '',
      'hello',
      '${code}A',
      'http://a.example/#$code',
      'https://me@a.example/#$code',
      'https://a.example/',
      'samepaste://other/$code?at=https%3A%2F%2Fa.example',
      'samepaste://join/$code/x',
      'samepaste://join/$code?at=http%3A%2F%2Fa.example',
      'samepaste://join/$code?at=javascript%3A1',
      'samepaste://join/$code?at=%FF',
      'https://a.example/#%FF',
    ]) {
      expect(read(bad), null, reason: bad);
    }
  });

  test('odd rows from the cloud become a safe item or none', () {
    Map<String, dynamic> row(int parts) => {'id': id, 'parts': parts};
    final file = Item.fromCloud(row(1), {'kind': 'file', 'name': '../../x.png', 'size': 5, 'mime': 'IMAGE/PNG', 'created': -1})!;
    expect((file.name, file.mime, file.device, file.platform), ('.._.._x.png', 'image/png', 'Device', 'other'));
    expect(Item.fromCloud(row(2), {'kind': 'file', 'name': 'x', 'size': 5}), null);
    expect(Item.fromCloud(row(0), {'kind': 'text', 'text': '  '}), null);
    expect(Item.fromCloud(row(0), {'kind': 'text', 'text': 7}), null);
    expect(Item.fromCloud(row(0), ['x']), null);
  });
}
