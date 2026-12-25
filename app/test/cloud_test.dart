// Runs the app's sync code against a local Worker and the real PC server.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:samepaste/cloud.dart';
import 'package:samepaste/lock.dart';
import 'package:samepaste/store.dart';

late Directory tmp;
late int port, udp;
late String pcDir;
late Process worker;
Process? server;

Future<Process> startNode(List<String> args, String ready, [Map<String, String> env = const {}]) async {
  final p = await Process.start('node', ['--disable-warning=ExperimentalWarning', ...args], environment: env);
  final err = StringBuffer();
  p.stderr.transform(utf8.decoder).listen(err.write);
  final up = Completer<void>();
  final out = StringBuffer();
  p.stdout.transform(utf8.decoder).listen((s) {
    out.write(s);
    if ('$out'.contains(ready) && !up.isCompleted) up.complete();
  }, onDone: () => up.isCompleted ? null : up.completeError(StateError('Did not start: $err')));
  await up.future.timeout(const Duration(seconds: 50));
  return p;
}

Future<void> startPc() async => server = await startNode(['../server/server.mjs'], 'Samepaste is on', {
  'SAMEPASTE_PORT': '$port',
  'SAMEPASTE_UDP': '$udp',
  'SAMEPASTE_DATA': pcDir,
});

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

Future<List<Map<String, dynamic>>> pcItems() async =>
    ((await onPc('GET', '/api/sync?since=0') as Map)['items'] as List).cast<Map<String, dynamic>>();

Future<void> until(FutureOr<bool> Function() ok, String what) async {
  for (var i = 0; i < 200; i++) {
    if (await ok()) return;
    await Future<void>.delayed(const Duration(milliseconds: 100));
  }
  fail('Timed out: $what');
}

// Not real locking, only enough to see that nothing is written down in the open.
Future<String> hide(String s) async => 'locked:${base64.encode(utf8.encode(s))}';
Future<String> show(String s) async => utf8.decode(base64.decode(s.substring(7)));

Future<Store> open(Directory dir) async {
  final s = Store(dir, udpPort: udp, retry: const Duration(milliseconds: 300), lock: hide, unlock: show);
  addTearDown(s.stop);
  await s.load();
  return s;
}

Future<Store> phone(String name) async => open(await Directory('${tmp.path}/$name').create());

Future<Invite> invite() async => Invite.read((await onPc('POST', '/api/cloud-code', {}) as Map)['link'] as String)!;

Future<Store> joined(String name) async {
  final s = await phone(name);
  final i = await invite();
  await s.join(i.address!, i.code, name);
  await until(() => s.cloudOn, '$name in the cloud');
  return s;
}

Future<void> pairWifi(Store s, String name) async {
  final pc = (await s.search(alsoAsk: ['127.0.0.1'])).firstWhere((p) => p.port == port);
  await s.pair(pc, (await onPc('POST', '/api/pair-code') as Map)['code'] as String, name);
  await until(() => s.link == Link.online, '$name on the Wi-Fi');
}

bool has(Store s, String text) => s.items.any((i) => i.text == text);

void main() {
  // The Worker takes 10 codes a minute from one address: keep the number of joins in this file at 10.
  setUpAll(() async {
    tmp = await Directory.systemTemp.createTemp('samepaste_cloud');
    pcDir = '${tmp.path}/pc';
    final a = await ServerSocket.bind(InternetAddress.anyIPv4, 0);
    final b = await RawDatagramSocket.bind(InternetAddress.anyIPv4, 0);
    port = a.port;
    udp = b.port;
    await a.close();
    b.close();
    worker = await startNode(['../test/app-cloud.mjs', pcDir], 'Cloud: http');
  });
  setUp(startPc);
  tearDown(stopPc);
  tearDownAll(() async {
    await worker.stdin.close();
    await worker.exitCode.timeout(const Duration(seconds: 10), onTimeout: () => worker.kill() ? 0 : 1);
    await Future<void>.delayed(const Duration(milliseconds: 300));
    await tmp.delete(recursive: true);
  });

  test('phones sync with the PC off, the PC catches up, each item once', () async {
    final a = await joined('A'), b = await joined('B');
    await stopPc();
    await a.addText('no pc \u0986\u09ae\u09bf');
    final big = File('${tmp.path}/big.bin')..writeAsBytesSync(List.generate(partSize + 500000, (i) => i * 7 % 256));
    await a.addFile(big.path);
    await a.addFile((File('${tmp.path}/empty.txt')..writeAsStringSync('')).path);
    await until(() => b.items.where((i) => i.kind == 'file' && b.localFile(i) != null).length == 2, 'files on B');
    final got = b.items.firstWhere((i) => i.name == 'big.bin');
    expect(b.localFile(got)!.readAsBytesSync(), big.readAsBytesSync());
    expect((got.device, got.platform), ('A', 'android'));
    expect(has(b, 'no pc \u0986\u09ae\u09bf'), true);
    expect(a.waitingCount, 0);

    await startPc();
    await until(() async => (await pcItems()).length == 3, 'PC caught up');
    await b.delete(got);
    await until(() => a.items.length == 2, 'delete on A');
    await until(() async => (await pcItems()).where((i) => i['deleted'] != true).length == 2, 'delete on the PC');
    expect(b.items.length, 2);
  });

  test('both paths at once: nothing twice, one line on the PC, remove closes both', () async {
    final a = await joined('A2');
    await pairWifi(a, 'A2');
    await until(() async {
      final mine = (await onPc('GET', '/api/devices') as List).where((d) => (d as Map)['name'] == 'A2');
      return mine.length == 1 && a.cloudOn;
    }, 'one line for A2');
    final before = a.items.length;
    await a.addText('two ways');
    await onPc('POST', '/api/items', {'id': '11111111-2222-4333-8444-555555555555', 'text': 'from pc', 'created': 1766500000000});
    final late = await joined('Late');
    await until(() => has(late, 'two ways') && has(late, 'from pc') && has(a, 'from pc'), 'all there');
    await Future<void>.delayed(const Duration(milliseconds: 800));
    expect(a.items.length, before + 2);
    expect(late.items.length, a.items.length);
    expect((await pcItems()).where((i) => i['text'] == 'two ways').length, 1);

    // The PC goes away: the phone goes on through the cloud, a delete is told to the PC later.
    await stopPc();
    await until(() => a.link == Link.searching, 'A notices');
    await a.addText('pc away');
    await a.delete(a.items.firstWhere((i) => i.text == 'two ways'));
    await until(() => has(late, 'pc away') && !has(late, 'two ways'), 'through the cloud');
    await startPc();
    await until(() async => (await pcItems()).where((i) => i['text'] == 'two ways').isEmpty, 'PC deleted it');
    await until(() => a.link == Link.online, 'A back');
    expect(has(a, 'two ways'), false);

    final id = ((await onPc('GET', '/api/devices') as List).firstWhere((d) => (d as Map)['name'] == 'A2') as Map)['id'];
    await onPc('DELETE', '/api/devices/$id');
    await until(() => !a.joined, 'out of the cloud');
  });

  test('waiting items and the key survive a restart, the key is not written in the open', () async {
    final a = await joined('A3'), b = await joined('B3');
    a.stop();
    await a.addText('written offline');
    final gone = a.items.firstWhere((i) => i.text != 'written offline');
    await a.delete(gone);
    final state = File('${a.dir.path}/state.json').readAsStringSync();
    expect(state, contains('"cloud":"locked:'));
    expect(state, isNot(contains('dev.')));
    final again = await open(a.dir);
    expect((again.waitingCount, again.joined), (1, true));
    again.start();
    await until(() => has(b, 'written offline') && !b.items.any((i) => i.id == gone.id), 'arrives, delete follows');
    expect(again.waitingCount, 0);
    expect(again.items.where((i) => i.text == 'written offline').length, 1);
  });

  test('an item nobody can open is skipped, a delete elsewhere wins over a waiting item', () async {
    final a = await joined('A4'), b = await joined('B4');
    final state = jsonDecode(File('${b.dir.path}/state.json').readAsStringSync()) as Map;
    final raw = Cloud.fromJson(jsonDecode(await show(state['cloud'] as String)) as Map<String, dynamic>);
    addTearDown(raw.close);
    final junk = await sealMeta(randomBytes(32), '99999999-2222-4333-8444-555555555555', {'kind': 'text', 'text': 'x'});
    await raw.ask('PUT', 'items/99999999-2222-4333-8444-555555555555', {'meta': junk, 'parts': 0});
    a.stop();
    await a.addText('deleted before it went out');
    await raw.ask('DELETE', 'items/${a.items.first.id}');
    await b.addText('after the junk');
    a.start();
    await until(() => has(a, 'after the junk'), 'the sync goes on');
    await until(() => !has(a, 'deleted before it went out'), 'delete wins');
    expect(a.items.any((i) => i.id.startsWith('99999999')), false);
  });

  test('the list of 0.1.0 is kept, a used code is refused, disconnect clears the phone and the list on the PC', () async {
    final dir = await Directory('${tmp.path}/old').create();
    Map<String, dynamic> it(String id, String text, [bool waiting = false]) =>
        {'id': id, 'kind': 'text', 'text': text, 'device': 'Android', 'platform': 'android', 'created': 1766500000000, if (waiting) 'waiting': true};
    File('${dir.path}/state.json').writeAsStringSync(jsonEncode({
      'token': 't', 'deviceId': 'd', 'deviceName': 'My phone', 'ips': ['127.0.0.1'], 'port': 1, 'seq': 7, //
      'items': [it('11111111-0000-4000-8000-000000000001', 'old sent')],
      'outbox': [it('11111111-0000-4000-8000-000000000002', 'old waiting', true)],
    }));
    final a = await open(dir);
    expect((a.items.length, a.waitingCount, a.pcPaired, a.deviceName), (2, 1, true, 'My phone'));
    final i = await invite();
    await a.join(i.address!, i.code, 'My phone');
    // The PC does not know this phone's Wi-Fi token, so it can only come through the cloud.
    await until(() async => (await pcItems()).any((i) => i['text'] == 'old waiting'), 'the waiting one goes out through the cloud');
    expect((a.pcPaired, a.items.any((i) => i.text == 'old sent')), (true, true));

    final other = await phone('B5');
    await expectLater(other.join(i.address!, i.code, 'B5'), throwsA(isA<ApiError>()));
    await until(() => a.cloudOn && a.waitingCount == 0, 'all sent');
    Future<bool> listed() async => (await onPc('GET', '/api/devices') as List).any((d) => (d as Map)['name'] == 'My phone');
    expect(await listed(), true);
    await a.unpair();
    expect((a.paired, a.items.length), (false, 0));
    await until(() async => !await listed(), 'off the list');
  });

  test('a file that left the full cloud: the sender keeps it, others are told, the PC still gives it', () async {
    // Its own small cloud, so the codes used here do not count for the other one.
    await stopPc();
    final before = pcDir;
    pcDir = '${tmp.path}/small';
    addTearDown(() => pcDir = before);
    final small = await startNode(['../test/app-cloud.mjs', pcDir], 'Cloud: http', {'MAX_TOTAL': '${8 * partSize}'});
    addTearDown(() async {
      await small.stdin.close();
      await small.exitCode.timeout(const Duration(seconds: 10), onTimeout: () => small.kill() ? 0 : 1);
    });
    await startPc();

    final a = await joined('G1'), b = await joined('G2');
    Item named(Store s, String name) => s.items.firstWhere((i) => i.name == name);
    Future<void> send(String name, int size) async =>
        a.addFile((File('${tmp.path}/$name')..writeAsBytesSync(List.generate(size, (i) => i * 11 % 256))).path);

    // Over 5 MB: phones list it but do not fetch it by themselves. The PC does.
    await send('old.bin', 5 * partSize + 1000);
    await until(() => b.items.length == 1 && a.waitingCount == 0, 'old.bin listed on B');
    expect((b.localFile(named(b, 'old.bin')), b.canGet(named(b, 'old.bin'))), (null, true));
    await until(() async => (await pcItems()).length == 1, 'old.bin on the PC');
    await stopPc();

    await send('new.bin', 4 * partSize);
    await until(() => b.items.length == 2 && b.localFile(named(b, 'new.bin')) != null, 'new.bin on B');
    await until(() => named(a, 'old.bin').cloud == At.gone && named(b, 'old.bin').cloud == At.gone, 'both know it is gone');
    expect(a.localFile(named(a, 'old.bin'))!.lengthSync(), 5 * partSize + 1000);
    expect((a.canGet(named(a, 'old.bin')), a.waitingCount), (true, 0));
    expect(b.canGet(named(b, 'old.bin')), false);
    await expectLater(b.download(named(b, 'old.bin')), throwsA(isA<SocketException>()));

    // A phone that joins later is not shown a file it can never open.
    await startPc();
    final c = await joined('G3');
    await until(() => c.items.isNotEmpty, 'the list on C');
    expect(c.items.map((i) => i.name), ['new.bin']);

    // Still so after a restart of the app, and the PC has it for a phone on the same Wi-Fi.
    b.stop();
    final again = await open(Directory('${tmp.path}/G2'));
    expect((again.items.length, again.canGet(named(again, 'old.bin'))), (2, false));
    await pairWifi(again, 'G2');
    await until(() => again.canGet(named(again, 'old.bin')), 'the PC offers it');
    final f = await again.download(named(again, 'old.bin')) ?? again.localFile(named(again, 'old.bin'));
    await until(() => again.localFile(named(again, 'old.bin')) != null, 'old.bin from the PC');
    expect((f == null || f.lengthSync() == 5 * partSize + 1000, again.items.length), (true, 2));
    expect((await pcItems()).length, 2);
  });
}
