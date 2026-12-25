// Runs the app's sync code against the real PC server.
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:samepaste/store.dart';

late Directory tmp;
late int port, udp;
Process? server;

Future<void> startPc() async {
  server = await Process.start(
    'node',
    ['--disable-warning=ExperimentalWarning', '../server/server.mjs'],
    environment: {'SAMEPASTE_PORT': '$port', 'SAMEPASTE_UDP': '$udp', 'SAMEPASTE_DATA': '${tmp.path}/pc'},
  );
  final err = StringBuffer();
  server!.stderr.transform(utf8.decoder).listen(err.write);
  await server!.stdout
      .transform(utf8.decoder)
      .firstWhere((l) => l.contains('Samepaste is on'), orElse: () => throw StateError('PC did not start: $err'));
}

Future<void> stopPc() async {
  server?.kill();
  await server?.exitCode;
  server = null;
}

Future<dynamic> onPc(String method, String path, [Object? body]) async {
  final c = HttpClient();
  final r = await c.openUrl(method, Uri.parse('http://localhost:$port$path'));
  r.headers.set('X-Client', 'test');
  if (body != null) {
    r.headers.contentType = ContentType.json;
    r.add(utf8.encode(jsonEncode(body)));
  }
  final text = await utf8.decodeStream(await r.close());
  c.close();
  return jsonDecode(text);
}

Future<void> until(bool Function() ok, String what) async {
  for (var i = 0; i < 150; i++) {
    if (ok()) return;
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  fail('Timed out: $what');
}

Future<Store> phone(String name) async {
  final dir = await Directory('${tmp.path}/$name').create();
  final s = Store(dir, udpPort: udp, retry: const Duration(milliseconds: 300));
  await s.load();
  addTearDown(s.stop);
  return s;
}

Future<Store> pairedPhone(String name) async {
  final s = await phone(name);
  final pc = (await s.search(alsoAsk: ['127.0.0.1'])).firstWhere((p) => p.port == port);
  final code = (await onPc('POST', '/api/pair-code') as Map)['code'] as String;
  await s.pair(pc, code, name);
  await until(() => s.link == Link.online, '$name online');
  return s;
}

void main() {
  setUp(() async {
    tmp = await Directory.systemTemp.createTemp('samepaste_app');
    final a = await ServerSocket.bind(InternetAddress.anyIPv4, 0);
    final b = await RawDatagramSocket.bind(InternetAddress.anyIPv4, 0);
    port = a.port;
    udp = b.port;
    await a.close();
    b.close();
    await startPc();
  });
  tearDown(() async {
    await stopPc();
    await Future<void>.delayed(const Duration(milliseconds: 200));
    await tmp.delete(recursive: true);
  });

  test('text and files reach the other phone, delete reaches both', () async {
    final a = await pairedPhone('A');
    final b = await pairedPhone('B');
    await a.addText('hello \u0986\u09ae\u09bf');
    await until(() => b.items.any((i) => i.text == 'hello \u0986\u09ae\u09bf'), 'text on B');
    final src = File('${tmp.path}/photo \u09ab.bin')..writeAsBytesSync(List.generate(700000, (i) => i * 7 % 256));
    await a.addFile(src.path);
    await until(() => b.items.any((i) => i.kind == 'file' && b.localFile(i) != null), 'file on B');
    final got = b.items.firstWhere((i) => i.kind == 'file');
    expect(b.localFile(got)!.readAsBytesSync(), src.readAsBytesSync());
    expect(got.device, 'A');
    await b.delete(got);
    await until(() => a.items.length == 1, 'delete on A');
    expect(a.waitingCount, 0);
  });

  test('a PC with several addresses is one PC, and a dead address does not stop pairing', () async {
    final s = await phone('A');
    final all = (await s.search(alsoAsk: ['127.0.0.1'])).where((p) => p.port == port).toList();
    expect(all.length, 1);
    // 192.0.2.1 is reserved for examples: nothing ever answers there.
    final code = (await onPc('POST', '/api/pair-code') as Map)['code'] as String;
    await s.pair(FoundPc('PC', '192.0.2.1', port, ['192.0.2.1', '127.0.0.1']), code, 'A');
    await until(() => s.link == Link.online, 'A online');

    final b = await phone('B');
    final gone = FoundPc('PC', '127.0.0.1', port, const []);
    await stopPc();
    await expectLater(b.pair(gone, '123456', 'B'), throwsA(isA<SocketException>()));
    expect(b.link, Link.unpaired);
  });

  test('items made while the PC is off wait, survive an app restart, and arrive once', () async {
    final a = await pairedPhone('A');
    await stopPc();
    await until(() => a.link == Link.searching, 'A notices');
    await a.addText('offline text');
    await a.addFile((File('${tmp.path}/n.txt')..writeAsStringSync('offline file')).path);
    a.stop();
    final again = Store(a.dir, udpPort: udp, retry: const Duration(milliseconds: 300));
    addTearDown(again.stop);
    await again.load();
    expect(again.waitingCount, 2);
    again.start();
    await startPc();
    await until(() => again.waitingCount == 0, 'outbox sent');
    final onServer = (await onPc('GET', '/api/sync?since=0') as Map)['items'] as List;
    expect(onServer.length, 2);
    expect(again.items.length, 2);
  });

  test('a stranger with the same address never gets the token', () async {
    final a = await pairedPhone('A');
    await stopPc();
    await until(() => a.link == Link.searching, 'A notices');
    var hits = 0;
    final fakeHttp = await HttpServer.bind(InternetAddress.anyIPv4, port);
    fakeHttp.listen((r) {
      hits++;
      r.response.close();
    });
    var asked = 0;
    final fakeUdp = await RawDatagramSocket.bind(InternetAddress.anyIPv4, udp);
    fakeUdp.listen((e) {
      final d = e == RawSocketEvent.read ? fakeUdp.receive() : null;
      if (d == null) return;
      asked++;
      final reply = {'app': 'samepaste', 'name': 'fake', 'port': port, 'ips': [d.address.address], 'proof': '0' * 64};
      fakeUdp.send(utf8.encode(jsonEncode(reply)), d.address, d.port);
    });
    await a.addText('secret');
    await until(() => asked >= 3, 'fake asked');
    expect(hits, 0);
    expect(a.link, Link.searching);
    fakeUdp.close();
    await fakeHttp.close(force: true);
  });

  test('removing the phone on the PC disconnects it but keeps unsent items', () async {
    final a = await pairedPhone('A');
    final id = ((await onPc('GET', '/api/devices') as List).single as Map)['id'];
    await onPc('DELETE', '/api/devices/$id');
    // The PC no longer knows the key, so it cannot prove itself. The phone keeps searching.
    await until(() => a.link == Link.searching, 'cut off');
    await until(() => a.strangerAnswered, 'phone says it was removed');
    await a.addText('later');
    await a.unpair();
    expect(a.paired, false);
    expect(a.waitingCount, 1);
  });

  test('file names are safe', () {
    expect(safeName('../../a/b.txt'), '.._.._a_b.txt');
    expect(safeName('..'), 'file');
    expect(utf8.encode(safeName('${'\u0986' * 200}.pdf')).length, lessThanOrEqualTo(150));
    expect(safeName('${'x' * 300}.pdf'), endsWith('.pdf'));
  });
}
