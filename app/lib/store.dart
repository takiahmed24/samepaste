import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';

import 'cloud.dart';
import 'lock.dart';

export 'cloud.dart' show ApiError;

/// Where an item stands on one of the two paths. [gone]: the cloud made room, our copy stays.
enum At { no, waiting, there, gone }

/// One pasted text or file.
class Item {
  Item({
    required this.id,
    required this.kind,
    this.text,
    this.name,
    this.mime,
    this.size,
    required this.device,
    required this.platform,
    required this.created,
    this.pc = At.no,
    this.cloud = At.no,
    this.sent = true,
  });

  /// From the PC, or from this phone's own list. Lists of 0.1.0 only know "waiting" (for the PC).
  factory Item.fromJson(Map<String, dynamic> j) => Item(
    id: j['id'] as String,
    kind: j['kind'] as String,
    text: j['text'] as String?,
    name: j['name'] as String?,
    mime: j['mime'] as String?,
    size: j['size'] as int?,
    device: j['device'] as String,
    platform: j['platform'] as String,
    created: j['created'] as int,
    pc: At.values.asNameMap()[j['pc']] ?? (j['waiting'] == true ? At.waiting : At.there),
    cloud: At.values.asNameMap()[j['cloud']] ?? At.no,
    sent: j['sent'] as bool? ?? j['waiting'] != true,
  );

  /// From an opened cloud row. Null when it is not something this app knows.
  static Item? fromCloud(Map<String, dynamic> row, Object? m) {
    if (m is! Map) return null;
    String clean(Object? v, int max) {
      final s = '${v ?? ''}'.replaceAll(RegExp(r'[\x00-\x1f\x7f]'), '').trim();
      return String.fromCharCodes(s.runes.take(max));
    }

    final kind = m['kind'], text = m['text'], size = m['size'], created = m['created'], mime = m['mime'];
    final isText = kind == 'text' && text is String && text.trim().isNotEmpty && utf8.encode(text).length <= partSize;
    final isFile = kind == 'file' && size is int && size >= 0 && size <= maxCloudFile && row['parts'] == partCount(size);
    if (!isText && !isFile) return null;
    final device = clean(m['device'], 40);
    return Item(
      id: row['id'] as String,
      kind: kind as String,
      text: isText ? text : null,
      name: isFile ? safeName(clean(m['name'], 200)) : null,
      mime: !isFile
          ? null
          : mime is String && RegExp(r'^[\w.+-]+/[\w.+-]+$').hasMatch(mime)
          ? mime.toLowerCase()
          : 'application/octet-stream',
      size: isFile ? size : null,
      device: device.isEmpty ? 'Device' : device,
      platform: const {'iphone', 'android', 'pc'}.contains(m['platform']) ? m['platform'] as String : 'other',
      created: created is int && created > 0 && created < 8640000000000000 ? created : DateTime.now().millisecondsSinceEpoch,
      cloud: At.there,
    );
  }

  final String id, kind, device, platform;
  final String? text, name, mime;
  final int? size;
  final int created;
  At pc, cloud;

  /// It reached the PC or the cloud at least once, so the other devices get it.
  bool sent;

  /// Why a path refused it for good. Not kept: after a restart it is tried once more.
  String? pcError, cloudError;

  bool get waiting => !sent;

  /// Set when nothing will send this item any more.
  String? get error {
    if (sent || (pc == At.waiting && pcError == null) || (cloud == At.waiting && cloudError == null)) return null;
    return cloudError ?? pcError;
  }

  bool get isImage => const {
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
  }.contains(mime);

  Map<String, dynamic> toJson() => {
    'id': id,
    'kind': kind,
    'text': text,
    'name': name,
    'mime': mime,
    'size': size,
    'device': device,
    'platform': platform,
    'created': created,
    'pc': pc.name,
    'cloud': cloud.name,
    'sent': sent,
  };
}

/// A PC that answered the search.
class FoundPc {
  FoundPc(this.name, this.address, this.port, this.ips);
  final String name, address;
  final int port;
  final List<String> ips;
}

enum Link { unpaired, searching, online }

/// Runs one job at a time. A call during a run makes it go round once more.
class _Lane {
  Future<void>? _running;
  bool _again = false;

  Future<void> run(Future<void> Function() job) {
    if (_running case final now?) {
      _again = true;
      return now;
    }
    return _running = () async {
      try {
        do {
          _again = false;
          await job();
        } while (_again);
      } finally {
        _running = null;
      }
    }();
  }
}

/// Everything this phone has, and the two ways it syncs: with the PC on the same Wi-Fi, and through the cloud.
/// Both work on the same list, joined by item id. Neither needs the other.
class Store extends ChangeNotifier {
  Store(
    this.dir, {
    this.udpPort = const int.fromEnvironment('SAMEPASTE_UDP', defaultValue: 4748), // another port only for tests
    this.platform = 'android',
    this.retry = const Duration(seconds: 3),
    this.lock = _plain,
    this.unlock = _plain,
  });

  final Directory dir;
  final int udpPort;
  final String platform;
  final Duration retry;

  /// Wraps the cloud key and token before they are written down. The app uses the Android Keystore.
  final Future<String> Function(String) lock, unlock;
  static Future<String> _plain(String s) async => s;

  final Map<String, Item> _items = {};
  final Map<String, double> progress = {};
  final Set<String> _downloading = {};
  final Set<String> _bad = {}; // files that came down broken: only a tap tries again

  /// Deleted ids, so an older copy on the other path does not bring an item back.
  final Set<String> _dead = {};

  // The PC on the same Wi-Fi.
  int _seq = 0;
  String? _token, _deviceId;
  String deviceName = 'Android';
  List<String> _ips = [];
  int _port = 4747;
  String? _base; // known only while connected to a PC that proved itself
  final Set<String> _pcDrops = {}; // deletes it has not heard of yet
  Link link = Link.unpaired;

  /// A PC answered but did not prove it knows this phone: another PC, or the phone was removed there.
  bool strangerAnswered = false;
  HttpClient? _http;
  bool _running = false;
  int _run = 0;
  Completer<void>? _wake;
  final _pcLane = _Lane();

  // The cloud.
  Cloud? _cloud;
  String? _cloudLocked; // _cloud as it is written down
  int _cloudSeq = 0;
  final Set<String> _cloudDrops = {};
  bool _cloudTold = false; // the PC knows which cloud device this phone is
  bool cloudOn = false;
  bool _cloudRunning = false;
  int _cloudRun = 0;
  int _cloudFails = 0;
  Completer<void>? _cloudWake;
  WebSocket? _socket;
  final _cloudLane = _Lane();

  final _fetchLane = _Lane();
  Future<void> _saving = Future.value();

  bool get pcPaired => _token != null;
  bool get joined => _cloud != null;
  bool get paired => pcPaired || joined;
  bool get online => link == Link.online || cloudOn;
  String? get cloudAddress => _cloud?.address.host;
  int get waitingCount => _items.values.where((i) => i.waiting).length;
  List<Item> get items => _items.values.toList()..sort((a, b) => b.created.compareTo(a.created));

  File get _stateFile => File('${dir.path}/state.json');
  Directory _itemDir(String id) => Directory('${dir.path}/files/$id');
  File _fileFor(Item it) => File('${_itemDir(it.id).path}/${safeName(it.name!)}');

  /// The local copy of a file item, or null while it is not here yet.
  File? localFile(Item it) {
    final f = _fileFor(it);
    return f.existsSync() ? f : null;
  }

  /// Whether the file can come from somewhere, now or later.
  bool canGet(Item it) => localFile(it) != null || (pcPaired && it.pc == At.there) || (joined && it.cloud == At.there);

  Future<void> load() async {
    try {
      final j = jsonDecode(await _stateFile.readAsString()) as Map<String, dynamic>;
      _token = j['token'] as String?;
      _deviceId = j['deviceId'] as String?;
      deviceName = j['deviceName'] as String? ?? deviceName;
      _ips = (j['ips'] as List? ?? []).cast<String>();
      _port = j['port'] as int? ?? _port;
      _seq = j['seq'] as int? ?? 0;
      _pcDrops.addAll((j['pcDrops'] as List? ?? []).cast<String>());
      _dead.addAll((j['dead'] as List? ?? []).cast<String>());
      // 0.1.0 kept unsent items in a list of their own.
      for (final e in [...j['items'] as List, ...j['outbox'] as List? ?? []]) {
        final it = Item.fromJson(e as Map<String, dynamic>);
        _items.putIfAbsent(it.id, () => it);
      }
      _cloudLocked = j['cloud'] as String?;
      if (_cloudLocked case final locked?) {
        _cloudSeq = j['cloudSeq'] as int? ?? 0;
        _cloudTold = j['cloudTold'] == true;
        _cloudDrops.addAll((j['cloudDrops'] as List? ?? []).cast<String>());
        try {
          _cloud = Cloud.fromJson(jsonDecode(await unlock(locked)) as Map<String, dynamic>);
        } catch (_) {
          // The phone's key store did not open it. The next start tries again, or the owner joins again.
        }
      }
    } on PathNotFoundException {
      // First start.
    }
    link = pcPaired ? Link.searching : Link.unpaired;
    notifyListeners();
  }

  /// Saves run one after another and replace the file in one step, so a crash cannot leave half a file.
  Future<void> _save() => _saving = _saving.catchError((_) {}).then((_) async {
    final tmp = File('${_stateFile.path}.tmp');
    await tmp.writeAsString(
      jsonEncode({
        'token': _token,
        'deviceId': _deviceId,
        'deviceName': deviceName,
        'ips': _ips,
        'port': _port,
        'seq': _seq,
        'pcDrops': [..._pcDrops],
        'cloud': _cloudLocked,
        'cloudSeq': _cloudSeq,
        'cloudTold': _cloudTold,
        'cloudDrops': [..._cloudDrops],
        'dead': [..._dead.skip(max(0, _dead.length - 5000))],
        'items': [..._items.values.map((i) => i.toJson())],
      }),
      flush: true,
    );
    await tmp.rename(_stateFile.path);
  });

  // ---- finding the PC ----

  /// Asks the network for Samepaste PCs. When paired, only a PC that proves it knows this
  /// device's key is returned, so the token never goes to a stranger on another Wi-Fi.
  Future<List<FoundPc>> search({
    Duration wait = const Duration(milliseconds: 1500),
    List<String> alsoAsk = const [],
  }) async {
    final nonce = _hex(16);
    final key = _token == null ? null : sha256.convert(utf8.encode(_token!)).toString();
    final found = <String, FoundPc>{};
    var stranger = false;
    final done = Completer<void>();
    final socket = await RawDatagramSocket.bind(InternetAddress.anyIPv4, 0);
    socket.broadcastEnabled = true;
    final sub = socket.listen((event) {
      if (event != RawSocketEvent.read) return;
      final d = socket.receive();
      if (d == null) return;
      try {
        final j = jsonDecode(utf8.decode(d.data)) as Map<String, dynamic>;
        if (j['app'] != 'samepaste') return;
        final ips = (j['ips'] as List).cast<String>();
        final port = j['port'] as int;
        if (key != null) {
          final want = Hmac(sha256, utf8.encode(key)).convert(utf8.encode('$nonce|$port|${ips.join(',')}'));
          if (j['proof'] != want.toString()) {
            stranger = true;
            return;
          }
        }
        final from = d.address.address;
        final address = key == null || ips.contains(from) ? from : ips.first;
        // One PC can answer from several of its addresses. It is still one PC.
        found.putIfAbsent('${j['name']}|$port|${ips.join(',')}', () => FoundPc(j['name'] as String, address, port, ips));
        if (key != null && !done.isCompleted) done.complete();
      } catch (_) {
        // Not one of ours.
      }
    }, onError: (_) {});
    final ask = utf8.encode(jsonEncode({'app': 'samepaste', 'nonce': nonce, if (_deviceId != null) 'device': _deviceId}));
    void send() {
      for (final ip in {'255.255.255.255', ..._ips, ...alsoAsk}) {
        try {
          socket.send(ask, InternetAddress(ip), udpPort);
        } catch (_) {
          // No route to this one.
        }
      }
    }

    send();
    final again = Timer(wait ~/ 3, send); // Wi-Fi drops some broadcasts
    await done.future.timeout(wait, onTimeout: () {});
    again.cancel();
    await sub.cancel();
    socket.close();
    if (strangerAnswered != (stranger && found.isEmpty)) {
      strangerAnswered = !strangerAnswered;
      notifyListeners();
    }
    return found.values.toList();
  }

  // ---- talking to the PC ----

  Future<dynamic> _json(String method, String path, {Object? body, String? base}) async {
    final req = await _client.openUrl(method, Uri.parse('${base ?? _base}$path'));
    req.headers.set('X-Client', 'app');
    if (_token != null) req.headers.set('Authorization', 'Bearer $_token');
    if (body != null) {
      req.headers.contentType = ContentType.json;
      req.add(utf8.encode(jsonEncode(body)));
    }
    return _answer(await req.close().timeout(const Duration(seconds: 20)));
  }

  HttpClient get _client => _http ??= HttpClient()..connectionTimeout = const Duration(seconds: 5);

  Future<dynamic> _answer(HttpClientResponse res) async {
    final text = await utf8.decodeStream(res).timeout(const Duration(seconds: 60));
    dynamic j;
    try {
      j = jsonDecode(text);
    } on FormatException {
      j = null;
    }
    if (res.statusCode >= 300) {
      throw ApiError(res.statusCode, j is Map && j['error'] is String ? j['error'] as String : 'Something went wrong');
    }
    return j;
  }

  /// The first address of the PC that takes a connection. A PC can have several (cable, Wi-Fi, its own
  /// hotspot), and one of them can go away between its answer and our call. The address that answered
  /// gets a head start. Only an open connection is tested here, no code or token is sent.
  Future<String> _reach(FoundPc pc) async {
    final won = Completer<String>();
    final all = {pc.address, ...pc.ips}.toList();
    var left = all.length;
    Object? firstError;
    Future<void> attempt(String ip) async {
      try {
        (await Socket.connect(ip, pc.port, timeout: const Duration(seconds: 5))).destroy();
        if (!won.isCompleted) won.complete(ip);
      } catch (e) {
        firstError ??= e;
        if (--left == 0 && !won.isCompleted) won.completeError(firstError!);
      }
    }

    for (final ip in all) {
      final tried = attempt(ip);
      if (ip != all.last) await Future.any([tried, won.future, Future<void>.delayed(const Duration(milliseconds: 700))]);
      if (won.isCompleted) break;
    }
    return won.future;
  }

  static String _url(String ip, int port) => 'http://${ip.contains(':') ? '[$ip]' : ip}:$port';

  Future<void> pair(FoundPc pc, String code, String name) async {
    final address = await _reach(pc);
    final j = await _json(
      'POST',
      '/api/pair',
      base: _url(address, pc.port),
      body: {'code': code, 'name': name, 'platform': platform},
    ) as Map<String, dynamic>;
    _token = j['token'] as String;
    _deviceId = j['id'] as String;
    deviceName = j['name'] as String;
    _ips = {address, pc.address, ...pc.ips}.toList();
    _port = pc.port;
    _seq = 0;
    _cloudTold = false;
    for (final it in _items.values) {
      it.pc = it.waiting ? At.waiting : At.no;
      it.pcError = null;
    }
    link = Link.searching;
    await _save();
    notifyListeners();
    start();
  }

  /// Joins the cloud with a code from the PC. The code works once.
  Future<void> join(Uri address, String code, String name) async {
    if (joined) throw ApiError(409, 'This phone is already in the cloud. Disconnect it first.');
    final (cloud, called) = await Cloud.claim(address, code, name, platform);
    final locked = await lock(jsonEncode(cloud.toJson()));
    _cloud = cloud;
    _cloudLocked = locked;
    _cloudSeq = 0;
    _cloudTold = false;
    _cloudDrops.clear();
    deviceName = called;
    for (final it in _items.values) {
      it.cloud = it.waiting ? At.waiting : At.no;
      it.cloudError = null;
    }
    await _save();
    notifyListeners();
    start();
    if (_base != null) unawaited(sync().catchError((_) {})); // tells the PC who we are in the cloud
  }

  /// Forgets the PC and the cloud. Unsent items stay and go out after connecting again.
  Future<void> unpair() async {
    final cloud = _cloud;
    stop();
    if (cloud != null) {
      try {
        await cloud.ask('DELETE', 'devices/${cloud.id}').timeout(const Duration(seconds: 6));
      } catch (_) {
        // No internet. The PC can still remove this phone from the list.
      }
      cloud.close();
    }
    _forgetPc();
    _forgetCloud();
    await _afterForget();
  }

  void _forgetPc() {
    _token = _deviceId = null;
    _seq = 0;
    _pcDrops.clear();
    _cloudTold = false;
    link = Link.unpaired;
    strangerAnswered = false;
    for (final it in _items.values) {
      it.pc = At.no;
    }
  }

  void _forgetCloud() {
    _cloud = null;
    _cloudLocked = null;
    _cloudSeq = 0;
    _cloudDrops.clear();
    _cloudTold = false;
    cloudOn = false;
    for (final it in _items.values) {
      it.cloud = At.no;
    }
  }

  /// Without any connection left, only unsent items stay on the phone.
  Future<void> _afterForget() async {
    if (!paired) {
      for (final it in _items.values.where((i) => i.sent).toList()) {
        _items.remove(it.id);
        _dropFiles(it.id);
      }
      _dead.clear();
    }
    notifyListeners();
    await _save();
  }

  // ---- staying connected ----

  /// Starts both paths. When they run already, for example when the app comes back to the screen,
  /// it ends their waiting and catches up at once.
  void start() {
    if (pcPaired) {
      if (_running) {
        wake();
      } else {
        _running = true;
        unawaited(_loop(++_run));
      }
    }
    if (joined) {
      _cloudFails = 0;
      if (_cloudRunning) {
        if (_cloudWake case final w? when !w.isCompleted) w.complete();
        if (cloudOn) unawaited(_kickCloud());
      } else {
        _cloudRunning = true;
        unawaited(_cloudLoop(++_cloudRun));
      }
    }
  }

  /// Ends the current wait for the PC.
  void wake() {
    if (_wake case final w? when !w.isCompleted) w.complete();
  }

  void stop() {
    _stopPc();
    _stopCloud();
  }

  void _stopPc() {
    _running = false;
    _run++;
    wake();
    _http?.close(force: true);
    _http = null;
    _base = null;
    if (pcPaired) _setLink(Link.searching);
  }

  void _stopCloud() {
    _cloudRunning = false;
    _cloudRun++;
    if (_cloudWake case final w? when !w.isCompleted) w.complete();
    unawaited(_socket?.close().catchError((_) => null));
    _socket = null;
    _cloud?.close();
    _setCloudOn(false);
  }

  void _setLink(Link l) {
    if (link == l) return;
    link = l;
    notifyListeners();
  }

  void _setCloudOn(bool on) {
    if (cloudOn == on) return;
    cloudOn = on;
    notifyListeners();
  }

  Future<void> _loop(int run) async {
    while (_running && run == _run) {
      try {
        final pcs = await search();
        if (run != _run) return;
        if (pcs.isNotEmpty) {
          final address = await _reach(pcs.first);
          if (run != _run) return;
          _base = _url(address, pcs.first.port);
          _ips = pcs.first.ips;
          _port = pcs.first.port;
          await _listen(run);
        }
      } on ApiError catch (e) {
        if (run == _run && e.status == 401) {
          _stopPc(); // removed on the PC
          _forgetPc();
          await _afterForget();
          return;
        }
      } catch (_) {
        // Connection lost. Search again below.
      }
      if (run != _run) return;
      _base = null;
      _setLink(Link.searching);
      _wake = Completer();
      await _wake!.future.timeout(retry, onTimeout: () {});
    }
  }

  /// Holds the event stream open and syncs on every message. Returns when the link ends.
  Future<void> _listen(int run) async {
    final req = await _client.getUrl(Uri.parse('$_base/api/events'));
    req.headers.set('Authorization', 'Bearer $_token');
    final res = await req.close().timeout(const Duration(seconds: 10));
    if (res.statusCode != 200) await _answer(res);
    // The PC sends a beat every 20 seconds, so 50 silent seconds means the link is dead.
    final lines = res.transform(utf8.decoder).transform(const LineSplitter()).timeout(const Duration(seconds: 50));
    await for (final line in lines) {
      if (run != _run) return;
      if (!line.startsWith('data:')) continue;
      _setLink(Link.online);
      unawaited(sync().catchError((_) {}));
    }
  }

  Future<void> _cloudLoop(int run) async {
    while (_cloudRunning && run == _cloudRun) {
      try {
        await _syncCloud();
        if (run != _cloudRun) return;
        _setCloudOn(true);
        await _listenCloud(run);
      } on ApiError catch (e) {
        if (run == _cloudRun && e.status == 401) return _leftCloud();
      } catch (_) {
        // No internet, or the line went quiet. Try again below.
      }
      if (run != _cloudRun) return;
      _setCloudOn(false);
      _cloudWake = Completer();
      final wait = retry * (1 << min(_cloudFails++, 4)) ~/ 2;
      await _cloudWake!.future.timeout(wait < const Duration(seconds: 30) ? wait : const Duration(seconds: 30), onTimeout: () {});
    }
  }

  /// Syncs on every "changed". Returns when the line ends.
  Future<void> _listenCloud(int run) async {
    final ws = await _cloud!.listen();
    if (run != _cloudRun) return unawaited(ws.close());
    _socket = ws;
    _cloudFails = 0;
    unawaited(_kickCloud()); // something may have come in between
    // Every ping is answered, so a minute of silence means the line is dead.
    final ping = Timer.periodic(const Duration(seconds: 25), (_) => ws.add('ping'));
    try {
      await for (final message in ws.timeout(const Duration(seconds: 60))) {
        if (run != _cloudRun) return;
        if (message == 'removed') throw ApiError(401, 'This phone was removed');
        if (message == 'changed') unawaited(_kickCloud());
      }
    } finally {
      ping.cancel();
      if (identical(_socket, ws)) _socket = null;
      unawaited(ws.close().catchError((_) => null));
    }
  }

  /// A sync outside the loop. When it fails, the loop takes over with its retries.
  Future<void> _kickCloud() async {
    final run = _cloudRun;
    try {
      await _syncCloud();
    } catch (e) {
      if (run != _cloudRun) return;
      if (e is ApiError && e.status == 401) return _leftCloud();
      _setCloudOn(false);
      await _socket?.close().catchError((_) => null);
    }
  }

  /// The PC removed this phone, or the cloud no longer knows it.
  Future<void> _leftCloud() async {
    if (!joined) return;
    _stopCloud();
    _forgetCloud();
    await _afterForget();
  }

  // ---- sync with the PC ----

  /// Deletes first, then what is new, then what waits. So a delete made elsewhere wins over a waiting item.
  Future<void> sync() => _pcLane.run(() async {
    await _tellCloudId();
    for (final id in _pcDrops.toList()) {
      try {
        await _json('DELETE', '/api/items/$id');
      } on ApiError catch (e) {
        if (e.status != 404) rethrow; // it never had this one
      }
      _pcDrops.remove(id);
    }
    await _pull();
    for (final it in _waitingFor((i) => i.pc)) {
      if (it.pcError != null || _items[it.id] != it) continue;
      try {
        final now = await (it.kind == 'text'
            ? _json('POST', '/api/items', body: {'id': it.id, 'text': it.text, 'created': it.created})
            : _upload(it)) as Map<String, dynamic>;
        if (!_items.containsKey(it.id)) continue; // deleted here meanwhile, the next round tells the PC
        now['deleted'] == true ? _remove(it.id) : await _fromPc(now);
      } on ApiError catch (e) {
        // 409 means an earlier try is still finishing on the PC.
        if (e.status == 401 || e.status == 409 || e.status >= 500) rethrow;
        it.pcError = e.message;
      } finally {
        progress.remove(it.id);
        notifyListeners();
      }
      await _save();
    }
    unawaited(_fetchFiles());
  });

  List<Item> _waitingFor(At Function(Item) path) =>
      _items.values.where((i) => path(i) == At.waiting).toList()..sort((a, b) => a.created.compareTo(b.created));

  /// So the PC shows this phone once, and Remove there closes both paths.
  Future<void> _tellCloudId() async {
    final cloud = _cloud;
    if (cloud == null || _cloudTold) return;
    try {
      await _json('POST', '/api/cloud-id', body: {'id': cloud.id});
      _cloudTold = true;
      await _save();
    } on ApiError catch (e) {
      if (e.status == 401) rethrow; // otherwise an older PC version: ask again next time
    }
  }

  Future<void> _fromPc(Map<String, dynamic> j) async {
    final it = Item.fromJson(j);
    final old = _items[it.id];
    if (old != null) {
      it.cloud = old.cloud;
      it.cloudError = old.cloudError;
      if (it.kind == 'file' && safeName(it.name!) != safeName(old.name!)) {
        if (localFile(old) case final f?) await f.rename(_fileFor(it).path);
      }
    }
    _items[it.id] = it;
  }

  void _remove(String id) {
    _dead.add(id);
    _items.remove(id);
    _dropFiles(id);
  }

  Future<dynamic> _upload(Item it) async {
    final f = _fileFor(it);
    if (!f.existsSync()) throw ApiError(410, 'The file is gone from this phone');
    final total = await f.length();
    final req = await _client.putUrl(Uri.parse('$_base/api/files/${it.id}'));
    req.headers
      ..set('X-Client', 'app')
      ..set('Authorization', 'Bearer $_token')
      ..set('X-Name', Uri.encodeComponent(it.name!))
      ..set('X-Created', '${it.created}')
      ..set('Content-Type', it.mime!);
    req.contentLength = total;
    var sent = 0;
    await req.addStream(
      f.openRead().map((c) {
        sent += c.length;
        _step(it.id, total == 0 ? 1 : sent / total);
        return c;
      }),
    );
    return _answer(await req.close());
  }

  void _step(String id, double v) {
    if (v < 1 && v - (progress[id] ?? -1) < .02) return;
    progress[id] = v;
    notifyListeners();
  }

  Future<void> _pull() async {
    var more = true;
    while (more) {
      final page = await _json('GET', '/api/sync?since=$_seq') as Map<String, dynamic>;
      for (final e in (page['items'] as List).cast<Map<String, dynamic>>()) {
        final id = e['id'] as String;
        if (e['deleted'] == true) {
          _remove(id);
        } else if (!_dead.contains(id)) {
          await _fromPc(e);
        }
        _seq = max(_seq, e['seq'] as int);
      }
      more = page['more'] == true;
    }
    notifyListeners();
    await _save();
  }

  // ---- sync with the cloud ----

  Future<void> _syncCloud() => _cloudLane.run(() async {
    final cloud = _cloud;
    if (cloud == null) return;
    for (final id in _cloudDrops.toList()) {
      await cloud.ask('DELETE', 'items/$id');
      _cloudDrops.remove(id);
    }
    await _pullCloud(cloud);
    for (final it in _waitingFor((i) => i.cloud)) {
      if (it.cloudError != null || !_items.containsKey(it.id)) continue;
      try {
        await _pushCloud(cloud, it);
      } on ApiError catch (e) {
        if (const {401, 408, 409, 429}.contains(e.status) || (e.status >= 500 && e.status != 507)) rethrow;
        _items[it.id]?.cloudError = e.message;
      } finally {
        progress.remove(it.id);
        notifyListeners();
      }
      await _save();
    }
    unawaited(_fetchFiles());
  });

  Future<void> _pullCloud(Cloud cloud) async {
    var more = true;
    while (more) {
      final page = await cloud.ask('GET', 'sync?since=$_cloudSeq') as Map<String, dynamic>;
      for (final row in (page['items'] as List).cast<Map<String, dynamic>>()) {
        final id = row['id'] as String;
        if (!_uuidShape.hasMatch(id)) continue;
        if (row['deleted'] == true) {
          _remove(id);
          continue;
        }
        if (_dead.contains(id)) continue;
        final gone = row['gone'] == true;
        Item? fresh;
        if (!_items.containsKey(id) && !gone && row['meta'] is String) {
          try {
            fresh = Item.fromCloud(row, await openMeta(cloud.key, id, row['meta'] as String));
          } catch (_) {
            // Cannot be opened: skip it, keep going.
          }
        }
        if (_cloud != cloud) return; // disconnected meanwhile
        if (_items[id] case final known?) {
          known.cloud = gone ? At.gone : At.there;
          known.sent = true;
        } else if (fresh != null && !_dead.contains(id)) {
          _items[id] = fresh;
        }
      }
      if (_cloud != cloud) return;
      _cloudSeq = max(_cloudSeq, page['seq'] as int);
      more = page['more'] == true;
      notifyListeners();
      await _save(); // items and the place in the list together
    }
  }

  Future<void> _pushCloud(Cloud cloud, Item it) async {
    var parts = 0;
    if (it.kind == 'file') {
      final size = it.size!;
      if (size > maxCloudFile) throw ApiError(413, 'Over 25 MB. It goes out on the same Wi-Fi as the PC.');
      final f = localFile(it);
      if (f == null || await f.length() != size) throw ApiError(410, 'The file is gone from this phone');
      parts = partCount(size);
      final there = parts == 0 ? const <dynamic>[] : (await cloud.ask('GET', 'parts/${it.id}') as Map)['have'] as List;
      final open = await f.open();
      try {
        for (var n = 0; n < parts; n++) {
          if (there.contains(n)) continue;
          if (!_items.containsKey(it.id)) return; // deleted while it was being sent
          await open.setPosition(n * partSize);
          final plain = await open.read(partSize);
          await cloud.ask('PUT', 'parts/${it.id}/$n', await seal(cloud.key, partAad(it.id, n, parts), plain));
          _step(it.id, (n + 1) / parts);
        }
      } finally {
        await open.close();
      }
    } else if (utf8.encode(it.text!).length > partSize) {
      throw ApiError(413, 'Text is over 1 MB. Send it as a file.');
    }
    final meta = await sealMeta(cloud.key, it.id, {
      'kind': it.kind,
      'text': it.text,
      'name': it.name,
      'mime': it.mime,
      'size': it.size,
      'device': it.device,
      'platform': it.platform,
      'created': it.created,
    });
    if (!_items.containsKey(it.id)) return;
    final answer = await cloud.ask('PUT', 'items/${it.id}', {'meta': meta, 'parts': parts}) as Map;
    if (_cloud != cloud) return;
    if (answer['state'] == 'deleted') return _remove(it.id);
    // The PC path may have put a newer copy in the list meanwhile.
    if (_items[it.id] case final now?) {
      now.cloud = answer['state'] == 'gone' ? At.gone : At.there;
      now.sent = true;
    }
  }

  // ---- files ----

  /// Keeps smaller files on the phone, so they open without any connection.
  /// From the cloud only the newest small ones, because that may be mobile data.
  Future<void> _fetchFiles() => _fetchLane.run(() async {
    final files = items.where((i) => i.kind == 'file').toList();
    for (final (i, it) in files.indexed) {
      final pc = _base != null && it.pc == At.there && it.size! <= maxCloudFile;
      final cloud = joined && it.cloud == At.there && it.size! <= 5 * partSize && i < 30;
      if ((!pc && !cloud) || _bad.contains(it.id) || localFile(it) != null) continue;
      try {
        await download(it);
      } on IOException {
        return; // Next sync tries again.
      } on TimeoutException {
        return;
      } catch (e) {
        if (e is ApiError && (e.status == 401 || e.status >= 429)) return;
        _bad.add(it.id);
      }
    }
  });

  Future<File?> download(Item it) async {
    final done = localFile(it);
    if (done != null) return done;
    final cloud = _cloud;
    final fromPc = _base != null && it.pc == At.there;
    if (!fromPc && (cloud == null || it.cloud != At.there)) throw const SocketException('Not reachable now');
    if (!_downloading.add(it.id)) return null;
    final part = File('${_itemDir(it.id).path}/.part');
    try {
      await part.parent.create(recursive: true);
      fromPc ? await _downloadPc(it, part) : await _downloadCloud(cloud!, it, part);
      if (!_items.containsKey(it.id)) {
        _dropFiles(it.id);
        return null;
      }
      return await part.rename(_fileFor(_items[it.id]!).path);
    } finally {
      _downloading.remove(it.id);
      progress.remove(it.id);
      notifyListeners();
    }
  }

  Future<void> _downloadPc(Item it, File part) async {
    final req = await _client.getUrl(Uri.parse('$_base/api/files/${it.id}?dl=1'));
    req.headers.set('Authorization', 'Bearer $_token');
    final res = await req.close();
    if (res.statusCode != 200) await _answer(res);
    var got = 0;
    await res.map((c) {
      got += c.length;
      _step(it.id, it.size == 0 ? 1 : got / it.size!);
      return c;
    }).pipe(part.openWrite());
    if (got != it.size) throw const SocketException('Download was cut off');
  }

  Future<void> _downloadCloud(Cloud cloud, Item it, File part) async {
    final parts = partCount(it.size!);
    final out = await part.open(mode: FileMode.write);
    try {
      var got = 0;
      for (var n = 0; n < parts; n++) {
        final Uint8List sealed;
        try {
          sealed = await cloud.ask('GET', 'parts/${it.id}/$n') as Uint8List;
        } on ApiError catch (e) {
          if (e.status == 404) unawaited(_kickCloud()); // it left the cloud, the next sync says why
          rethrow;
        }
        final Uint8List plain;
        try {
          plain = await unseal(cloud.key, partAad(it.id, n, parts), sealed);
        } catch (_) {
          throw ApiError(422, 'This file was changed on the way');
        }
        got += plain.length;
        await out.writeFrom(plain);
        _step(it.id, got / it.size!);
      }
      if (got != it.size) throw ApiError(422, 'This file was changed on the way');
    } finally {
      await out.close();
    }
  }

  // ---- adding and deleting ----

  Future<void> addText(String text) => _add(
    Item(
      id: _uuid(),
      kind: 'text',
      text: text,
      device: deviceName,
      platform: platform,
      created: DateTime.now().millisecondsSinceEpoch,
      sent: false,
    ),
  );

  /// Copies the file into the app first, so it can wait for a connection. [move] is for our own temporary files.
  Future<void> addFile(String path, {String? name, String? mime, bool move = false}) async {
    final id = _uuid();
    final src = File(path);
    final clean = safeName(name ?? path.split(RegExp(r'[/\\]')).last);
    final target = File('${_itemDir(id).path}/$clean');
    await target.parent.create(recursive: true);
    if (move) {
      await src.rename(target.path);
    } else {
      await src.copy(target.path);
    }
    await _add(
      Item(
        id: id,
        kind: 'file',
        name: clean,
        mime: mime ?? mimeOf(clean),
        size: await target.length(),
        device: deviceName,
        platform: platform,
        created: DateTime.now().millisecondsSinceEpoch,
        sent: false,
      ),
    );
  }

  Future<void> _add(Item it) async {
    if (pcPaired) it.pc = At.waiting;
    if (joined) it.cloud = At.waiting;
    _items[it.id] = it;
    notifyListeners();
    await _save();
    if (_base != null) {
      unawaited(sync().catchError((_) {}));
    } else {
      wake();
    }
    _soonCloud();
  }

  void _soonCloud() {
    if (cloudOn) {
      unawaited(_kickCloud());
    } else if (_cloudWake case final w? when !w.isCompleted) {
      w.complete();
    }
  }

  /// Gone here at once. The PC and the cloud hear of it as soon as each can be reached.
  Future<void> delete(Item it) async {
    if (pcPaired) _pcDrops.add(it.id);
    if (joined) _cloudDrops.add(it.id);
    _remove(it.id);
    notifyListeners();
    await _save();
    if (_base != null) unawaited(sync().catchError((_) {}));
    _soonCloud();
  }

  void _dropFiles(String id) {
    final d = _itemDir(id);
    try {
      if (d.existsSync()) d.deleteSync(recursive: true);
    } on FileSystemException {
      // In use right now. It is only a copy.
    }
  }
}

final _uuidShape = RegExp(r'^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
final _random = Random.secure();
String _hex(int bytes) =>
    [for (var i = 0; i < bytes; i++) _random.nextInt(256).toRadixString(16).padLeft(2, '0')].join();

String _uuid() {
  final h = _hex(16);
  final v = '4${h.substring(13, 16)}';
  final r = '${(8 + _random.nextInt(4)).toRadixString(16)}${h.substring(17, 20)}';
  return '${h.substring(0, 8)}-${h.substring(8, 12)}-$v-$r-${h.substring(20)}';
}

/// Same rule as the PC, and short enough for Android's 255 byte limit.
String safeName(String name) {
  var n = name.replaceAll(RegExp(r'[\x00-\x1f<>:"/\\|?*]'), '_').trim();
  while (utf8.encode(n).length > 150) {
    n = String.fromCharCodes(n.runes.skip(1)); // keeps the ending, such as .pdf
  }
  return n.isEmpty || n == '.' || n == '..' || n == '.part' ? 'file' : n;
}

String mimeOf(String name) => switch (name.split('.').last.toLowerCase()) {
  'jpg' || 'jpeg' => 'image/jpeg',
  'png' => 'image/png',
  'gif' => 'image/gif',
  'webp' => 'image/webp',
  'heic' => 'image/heic',
  'mp4' => 'video/mp4',
  'mov' => 'video/quicktime',
  'mp3' => 'audio/mpeg',
  'pdf' => 'application/pdf',
  'txt' => 'text/plain',
  _ => 'application/octet-stream',
};
