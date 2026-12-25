import 'dart:async';
import 'dart:io';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:open_filex/open_filex.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

import 'lock.dart' show Invite, cloudAddress;
import 'store.dart';

const _share = MethodChannel('samepaste/share');
const _key = MethodChannel('samepaste/key');

/// Where a typed code belongs. A link brings its own address.
final Uri? _home = cloudAddress(const String.fromEnvironment('SAMEPASTE_CLOUD'));

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final dir = await getApplicationSupportDirectory();
  final store = Platform.isAndroid
      ? Store(
          dir,
          platform: 'android',
          lock: (text) async => (await _key.invokeMethod<String>('lock', text))!,
          unlock: (text) async => (await _key.invokeMethod<String>('unlock', text))!,
        )
      : Store(dir, platform: 'iphone');
  if (Platform.isIOS) store.deviceName = 'iPhone';
  await store.load();
  store.start();
  runApp(SamepasteApp(store));
}

/// A carbon-copy form: each device writes on its own sheet colour, same as the web page.
class Paper extends ThemeExtension<Paper> {
  const Paper(this.pc, this.iphone, this.android, this.other, this.soft, this.line);
  final Color pc, iphone, android, other, soft, line;

  static const light = Paper(
    Color(0xFFFBFCFE),
    Color(0xFFFBEEAE),
    Color(0xFFF7D3DC),
    Color(0xFFD5EAD8),
    Color(0xFF566080),
    Color(0xFFAAB2C8), //
  );
  static const dark = Paper(
    Color(0xFF262C3E),
    Color(0xFF47401F),
    Color(0xFF4B2B36),
    Color(0xFF263F30),
    Color(0xFFA9B2CD),
    Color(0xFF4A5473), //
  );

  Color sheet(String platform) => switch (platform) {
    'pc' => pc,
    'iphone' => iphone,
    'android' => android,
    _ => other,
  };

  @override
  Paper copyWith() => this;
  @override
  Paper lerp(Paper? other, double t) => t < .5 ? this : other ?? this;
}

ThemeData _theme(Brightness b) {
  final dark = b == Brightness.dark;
  final paper = dark ? Paper.dark : Paper.light;
  final desk = dark ? const Color(0xFF161A27) : const Color(0xFFDFE3EA);
  final ink = dark ? const Color(0xFFE8EBF5) : const Color(0xFF1B2340);
  final carbon = dark ? const Color(0xFF35469C) : const Color(0xFF27367F);
  const shape = RoundedRectangleBorder(borderRadius: BorderRadius.all(Radius.circular(3)));
  final edge = OutlineInputBorder(
    borderRadius: const BorderRadius.all(Radius.circular(3)),
    borderSide: BorderSide(color: paper.line),
  );
  return ThemeData(
    brightness: b,
    fontFamily: Platform.isAndroid ? 'sans-serif-condensed' : null,
    colorScheme: ColorScheme.fromSeed(
      seedColor: carbon,
      brightness: b,
    ).copyWith(primary: carbon, onPrimary: Colors.white, surface: desk, onSurface: ink),
    scaffoldBackgroundColor: desk,
    appBarTheme: AppBarTheme(backgroundColor: carbon, foregroundColor: Colors.white, scrolledUnderElevation: 0),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(minimumSize: const Size(48, 50), shape: shape, textStyle: const TextStyle(fontSize: 17)),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(48, 50),
        shape: shape,
        foregroundColor: ink,
        backgroundColor: paper.pc,
        side: BorderSide(color: paper.line),
        textStyle: const TextStyle(fontSize: 17),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        minimumSize: const Size(48, 48),
        shape: shape,
        foregroundColor: ink,
        textStyle: const TextStyle(fontSize: 16),
      ),
    ),
    inputDecorationTheme: InputDecorationTheme(filled: true, fillColor: paper.pc, border: edge, enabledBorder: edge),
    dialogTheme: DialogThemeData(backgroundColor: desk, shape: shape),
    bottomSheetTheme: BottomSheetThemeData(backgroundColor: desk, showDragHandle: true),
    snackBarTheme: const SnackBarThemeData(behavior: SnackBarBehavior.floating, shape: shape),
    extensions: [paper],
  );
}

class SamepasteApp extends StatelessWidget {
  const SamepasteApp(this.store, {super.key});
  final Store store;

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Samepaste',
    debugShowCheckedModeBanner: false,
    theme: _theme(Brightness.light),
    darkTheme: _theme(Brightness.dark),
    home: Home(store),
  );
}

class Home extends StatefulWidget {
  const Home(this.store, {super.key});
  final Store store;
  @override
  State<Home> createState() => _HomeState();
}

class _HomeState extends State<Home> with WidgetsBindingObserver {
  Store get store => widget.store;
  bool asking = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    if (Platform.isAndroid) {
      _share.setMethodCallHandler((_) => _takeShared());
      unawaited(_takeShared());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) store.start();
  }

  /// Takes what other apps sent through the Share menu, and join links.
  Future<void> _takeShared() async {
    final got = await _share.invokeListMethod<Map<Object?, Object?>>('take') ?? [];
    var failed = 0;
    var items = 0;
    String? link;
    for (final s in got) {
      if (s['link'] case final String l) {
        link = l;
        continue;
      }
      items++;
      if (s['text'] case final String text) {
        await store.addText(text);
      } else if (s['path'] case final String path) {
        await store.addFile(path, name: s['name'] as String?, mime: s['mime'] as String?, move: true);
      } else {
        failed++;
      }
    }
    if (!mounted) return;
    if (items > 0) toast(context, failed > 0 ? 'Could not read $failed of $items' : sentText(store));
    if (link != null) await _openLink(link);
  }

  /// Any app or web page can open such a link, so nothing happens before the owner says yes.
  Future<void> _openLink(String link) async {
    if (asking) return;
    final invite = Invite.read(link);
    if (invite?.address == null) return toast(context, 'This link has no code that fits');
    if (store.joined) return toast(context, 'This phone is already in the cloud');
    asking = true;
    try {
      if (await joinCloud(context, store, invite!, store.deviceName) && mounted) toast(context, 'Connected');
    } catch (e) {
      if (mounted) toast(context, cloudError(e));
    } finally {
      asking = false;
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: store,
    builder: (context, _) => AnimatedSwitcher(
      duration: const Duration(milliseconds: 250),
      child: store.paired ? ListPage(store, key: const ValueKey('list')) : CloudPage(store, key: const ValueKey('pair')),
    ),
  );
}

void toast(BuildContext context, String text) => ScaffoldMessenger.of(context)
  ..hideCurrentSnackBar()
  ..showSnackBar(SnackBar(content: Text(text), duration: const Duration(seconds: 2)));

String errorText(Object e) => e is ApiError ? e.message : 'The PC is off or not on this Wi-Fi';

String cloudError(Object e) => switch (e) {
  ApiError() => e.message,
  PlatformException() => 'This phone could not store the key. Make a new code and try again.',
  _ => 'No answer. Check the internet on this phone.',
};

String itemError(Store store, Object e) => store.joined ? cloudError(e) : errorText(e);

String sentText(Store store) => store.online
    ? 'Sent to all'
    : store.joined
    ? 'Saved. It goes out when there is internet.'
    : 'Saved. It goes out when the PC is found.';

/// Joins the cloud. An address that came with a link is shown first. False = the owner said no.
Future<bool> joinCloud(BuildContext context, Store store, Invite invite, String name) async {
  final navigator = Navigator.of(context);
  final address = invite.address ?? _home;
  if (address == null) throw ApiError(400, 'The code alone is not enough here. Use the link or the picture on the PC.');
  if (invite.address != null && address != _home) {
    final yes = await askFirst(
      context,
      'Connect to ${address.host}? What you send from this phone goes there. Say yes only if you made this code yourself.',
      'Connect',
    );
    if (!yes) return false;
  }
  await store.join(address, invite.code, name);
  unawaited(HapticFeedback.mediumImpact());
  navigator.popUntil((r) => r.isFirst);
  return true;
}

// ---- first screen: connect from anywhere ----

class CloudPage extends StatefulWidget {
  const CloudPage(this.store, {super.key});
  final Store store;
  @override
  State<CloudPage> createState() => _CloudPageState();
}

class _CloudPageState extends State<CloudPage> {
  final code = TextEditingController();
  late final name = TextEditingController(text: widget.store.deviceName);
  String? error;
  bool busy = false;

  @override
  void dispose() {
    code.dispose();
    name.dispose();
    super.dispose();
  }

  Future<void> paste() async {
    final value = (await Clipboard.getData(Clipboard.kTextPlain))?.text ?? '';
    if (!mounted) return;
    if (Invite.read(value) == null) return setState(() => error = 'No code copied. Copy it on the PC or the other phone first.');
    code.text = value.trim();
    await connect();
  }

  Future<void> connect() async {
    final invite = Invite.read(code.text);
    if (invite == null) return setState(() => error = 'This code does not fit. It has 26 letters and numbers.');
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await joinCloud(context, widget.store, invite, name.text);
    } catch (e) {
      if (mounted) setState(() => error = cloudError(e));
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    appBar: AppBar(title: const Text('Samepaste')),
    body: ListView(
      padding: const EdgeInsets.all(20),
      children: [
        const Text('Connect this phone', style: TextStyle(fontSize: 26, fontWeight: FontWeight.w700)),
        const SizedBox(height: 8),
        const Text(
          'On the PC press Devices, then Add a device. Scan the first picture with the camera, or put the long code here. After that it works on any network, also when the PC is off.',
          style: TextStyle(fontSize: 17),
        ),
        const SizedBox(height: 20),
        Press(
          child: FilledButton(onPressed: busy ? null : paste, child: const Text('Paste code')),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: code,
          autocorrect: false,
          enableSuggestions: false,
          minLines: 1,
          maxLines: 3,
          style: const TextStyle(fontSize: 20, letterSpacing: 1.5),
          decoration: const InputDecoration(labelText: 'Or type the long code'),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: name,
          maxLength: 40,
          decoration: const InputDecoration(labelText: 'Name of this phone', counterText: ''),
        ),
        if (error != null)
          Padding(
            padding: const EdgeInsets.only(top: 14),
            child: Text(error!, style: TextStyle(fontSize: 16, color: Theme.of(context).colorScheme.error)),
          ),
        const SizedBox(height: 20),
        Press(
          child: OutlinedButton(onPressed: busy ? null : connect, child: Text(busy ? 'Connecting' : 'Connect')),
        ),
        if (!widget.store.pcPaired) ...[
          const SizedBox(height: 12),
          TextButton(
            onPressed: busy ? null : () => openPage(context, PairPage(widget.store)),
            child: const Text('Same Wi-Fi as the PC, with 6 numbers'),
          ),
        ],
      ],
    ),
  );
}

Future<void> openPage(BuildContext context, Widget page) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => page));

// ---- the other way: the PC on the same Wi-Fi ----

class PairPage extends StatefulWidget {
  const PairPage(this.store, {super.key});
  final Store store;
  @override
  State<PairPage> createState() => _PairPageState();
}

class _PairPageState extends State<PairPage> {
  final code = TextEditingController();
  final address = TextEditingController();
  late final name = TextEditingController(text: widget.store.deviceName);
  List<FoundPc>? found; // null while searching
  FoundPc? chosen;
  String? error;
  bool busy = false;

  @override
  void initState() {
    super.initState();
    search();
  }

  @override
  void dispose() {
    code.dispose();
    address.dispose();
    name.dispose();
    super.dispose();
  }

  Future<void> search() async {
    setState(() => found = null);
    List<FoundPc> pcs;
    try {
      pcs = await widget.store.search();
    } catch (_) {
      pcs = [];
    }
    if (!mounted) return;
    setState(() {
      found = pcs;
      chosen = pcs.firstOrNull;
    });
  }

  FoundPc? typedPc() {
    final t = address.text.trim();
    final u = Uri.tryParse(t.contains('://') ? t : 'http://$t');
    if (t.isEmpty || u == null || u.host.isEmpty) return null;
    return FoundPc(u.host, u.host, u.hasPort ? u.port : 4747, const []);
  }

  Future<void> connect() async {
    final pc = chosen ?? typedPc();
    final digits = code.text.trim();
    if (pc == null) return setState(() => error = 'Type the address shown on the PC.');
    if (!RegExp(r'^\d{6}$').hasMatch(digits)) return setState(() => error = 'The code has 6 numbers.');
    setState(() {
      busy = true;
      error = null;
    });
    final navigator = Navigator.of(context);
    try {
      await widget.store.pair(pc, digits, name.text);
      unawaited(HapticFeedback.mediumImpact());
      navigator.popUntil((r) => r.isFirst);
    } catch (e) {
      if (mounted) setState(() => error = errorText(e));
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final pcs = found;
    return Scaffold(
      appBar: AppBar(title: const Text('Samepaste')),
      body: ListView(
        padding: const EdgeInsets.all(20),
        children: [
          const Text('Connect to your PC', style: TextStyle(fontSize: 26, fontWeight: FontWeight.w700)),
          const SizedBox(height: 8),
          const Text(
            'Start Samepaste on the PC. Press Devices, then Add a device. Both must be on the same Wi-Fi.',
            style: TextStyle(fontSize: 17),
          ),
          const SizedBox(height: 20),
          if (pcs == null) ...[
            const Text('Looking for the PC', style: TextStyle(fontSize: 17)),
            const SizedBox(height: 10),
            const LinearProgressIndicator(),
          ] else ...[
            RadioGroup<FoundPc>(
              groupValue: chosen,
              onChanged: (v) => setState(() => chosen = v),
              child: Column(
                children: [
                  for (final pc in pcs)
                    RadioListTile(
                      value: pc,
                      contentPadding: EdgeInsets.zero,
                      title: Text(pc.name, style: const TextStyle(fontSize: 18)),
                      subtitle: Text(pc.address),
                    ),
                ],
              ),
            ),
            if (pcs.isEmpty) ...[
              const Text('No PC found. Search again, or type the address shown on the PC.', style: TextStyle(fontSize: 17)),
              const SizedBox(height: 12),
              TextField(
                controller: address,
                keyboardType: TextInputType.url,
                autocorrect: false,
                decoration: const InputDecoration(labelText: 'PC address'),
              ),
            ],
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton(onPressed: search, child: const Text('Search again')),
            ),
          ],
          const SizedBox(height: 12),
          TextField(
            controller: code,
            keyboardType: TextInputType.number,
            maxLength: 6,
            inputFormatters: [FilteringTextInputFormatter.digitsOnly],
            style: const TextStyle(fontSize: 28, letterSpacing: 8),
            decoration: const InputDecoration(labelText: 'Code from the PC', counterText: ''),
          ),
          const SizedBox(height: 14),
          TextField(
            controller: name,
            maxLength: 40,
            decoration: const InputDecoration(labelText: 'Name of this phone', counterText: ''),
          ),
          if (error != null)
            Padding(
              padding: const EdgeInsets.only(top: 14),
              child: Text(error!, style: TextStyle(fontSize: 16, color: Theme.of(context).colorScheme.error)),
            ),
          const SizedBox(height: 20),
          Press(
            child: FilledButton(onPressed: busy || pcs == null ? null : connect, child: Text(busy ? 'Connecting' : 'Connect')),
          ),
        ],
      ),
    );
  }
}

// ---- main screen ----

class ListPage extends StatefulWidget {
  const ListPage(this.store, {super.key});
  final Store store;
  @override
  State<ListPage> createState() => _ListPageState();
}

class _ListPageState extends State<ListPage> {
  final text = TextEditingController();
  late final Set<String> seen = {for (final i in store.items) i.id}; // these do not animate in
  Store get store => widget.store;

  @override
  void dispose() {
    text.dispose();
    super.dispose();
  }

  Future<void> send(String value) async {
    unawaited(HapticFeedback.lightImpact());
    await store.addText(value);
    if (mounted) toast(context, sentText(store));
  }

  Future<void> sendTyped() async {
    final value = text.text;
    if (value.trim().isEmpty) return;
    text.clear();
    FocusScope.of(context).unfocus();
    await send(value);
  }

  Future<void> pasteAndSend() async {
    final value = (await Clipboard.getData(Clipboard.kTextPlain))?.text ?? '';
    if (!mounted) return;
    if (value.trim().isEmpty) return toast(context, 'No text copied. For photos use Add file.');
    await send(value);
  }

  Future<void> pick() async {
    try {
      final files = await FilePicker.pickFiles();
      for (final f in files) {
        await store.addFile(f.path!, name: f.name);
      }
      if (files.isNotEmpty && mounted) toast(context, files.length == 1 ? 'File added' : '${files.length} files added');
    } catch (_) {
      if (mounted) toast(context, 'Could not read that file');
    }
  }

  /// One way to sync: its state, or a button that adds it.
  Widget _way(BuildContext sheet, String title, String? state, String add, Widget Function() page) => Padding(
    padding: const EdgeInsets.only(top: 14),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(title, style: const TextStyle(fontSize: 17, fontWeight: FontWeight.w700)),
        if (state != null)
          Text(state, style: const TextStyle(fontSize: 16))
        else ...[
          const SizedBox(height: 6),
          OutlinedButton(
            onPressed: () {
              Navigator.pop(sheet);
              openPage(context, page());
            },
            child: Text(add, textAlign: TextAlign.center),
          ),
        ],
      ],
    ),
  );

  Future<void> openSettings() => showModalBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    useSafeArea: true,
    builder: (sheet) => SafeArea(
      child: ListenableBuilder(
        listenable: store,
        builder: (_, _) => SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(store.deviceName, style: const TextStyle(fontSize: 22, fontWeight: FontWeight.w700)),
              const SizedBox(height: 6),
              const Text(
                'From any app: tap Share, then Samepaste. Items sync while this app is open, and catch up each time you open it.',
                style: TextStyle(fontSize: 16),
              ),
              _way(
                sheet,
                'From anywhere',
                store.joined ? '${store.cloudOn ? 'On' : 'No connection now'}, ${store.cloudAddress}' : null,
                'Add the cloud, for when the PC is off',
                () => CloudPage(store),
              ),
              _way(
                sheet,
                'PC on the same Wi-Fi',
                store.pcPaired ? (store.link == Link.online ? 'On' : 'Not found now') : null,
                'Add the PC, for files over 25 MB',
                () => PairPage(store),
              ),
              if (store.strangerAnswered) ...[
                const SizedBox(height: 10),
                const Text(
                  'A PC answered, but this phone is not on its list. If it was removed there, disconnect and add it again.',
                  style: TextStyle(fontSize: 16),
                ),
              ],
              const SizedBox(height: 16),
              OutlinedButton(
                onPressed: () async {
                  Navigator.pop(sheet);
                  if (await askFirst(
                    context,
                    'Disconnect this phone? Copies on it are removed. The PC and the other devices keep theirs.',
                    'Disconnect',
                  )) {
                    await store.unpair();
                  }
                },
                child: const Text('Disconnect this phone'),
              ),
            ],
          ),
        ),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final items = store.items;
    final waiting = store.waitingCount;
    final state = store.online
        ? (waiting > 0 ? 'On' : 'On, in sync')
        : store.joined
        ? 'No connection now'
        : store.strangerAnswered
        ? 'The PC does not know this phone'
        : 'Looking for the PC';
    final status = waiting > 0 ? '$state, $waiting waiting' : state;
    return Scaffold(
      appBar: AppBar(
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('Samepaste', style: TextStyle(fontSize: 20, fontWeight: FontWeight.w700)),
            Text(status, style: const TextStyle(fontSize: 14)),
          ],
        ),
        actions: [
          TextButton(
            style: TextButton.styleFrom(foregroundColor: Colors.white),
            onPressed: openSettings,
            child: const Text('This phone'),
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: CustomScrollView(
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          slivers: [
            SliverPadding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 18),
              sliver: SliverToBoxAdapter(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Press(
                      child: FilledButton(onPressed: pasteAndSend, child: const Text('Paste and send to all')),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: text,
                      minLines: 2,
                      maxLines: 8,
                      decoration: const InputDecoration(hintText: 'Or type here'),
                    ),
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Expanded(
                          child: Press(
                            child: OutlinedButton(onPressed: pick, child: const Text('Add file')),
                          ),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Press(
                            child: OutlinedButton(onPressed: sendTyped, child: const Text('Send text')),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
            if (items.isEmpty)
              const SliverToBoxAdapter(child: EmptyState())
            else
              SliverPadding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 24),
                sliver: SliverList.builder(
                  itemCount: items.length,
                  findChildIndexCallback: (key) {
                    final i = items.indexWhere((it) => ValueKey(it.id) == key);
                    return i < 0 ? null : i;
                  },
                  itemBuilder: (context, i) =>
                      SlipIn(key: ValueKey(items[i].id), animate: seen.add(items[i].id), child: ItemCard(store, items[i])),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class EmptyState extends StatelessWidget {
  const EmptyState({super.key});
  @override
  Widget build(BuildContext context) {
    final paper = Theme.of(context).extension<Paper>()!;
    return Padding(
      padding: const EdgeInsets.fromLTRB(32, 28, 32, 0),
      child: Column(
        children: [
          SizedBox(
            width: 150,
            height: 120,
            child: Stack(
              children: [
                for (final (i, c) in [paper.android, paper.iphone, paper.pc].indexed)
                  Positioned(
                    left: 40.0 - i * 18,
                    top: i * 18.0,
                    child: Container(
                      width: 80,
                      height: 84,
                      decoration: BoxDecoration(
                        color: c,
                        border: Border.all(color: paper.line),
                      ),
                    ),
                  ),
              ],
            ),
          ),
          const SizedBox(height: 14),
          const Text(
            'Nothing here yet. Copy something, then tap Paste and send to all.',
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 17),
          ),
        ],
      ),
    );
  }
}

class ItemCard extends StatelessWidget {
  const ItemCard(this.store, this.it, {super.key});
  final Store store;
  final Item it;

  Future<File?> _file(BuildContext context) async {
    final local = store.localFile(it);
    if (local != null) return local;
    try {
      return await store.download(it);
    } catch (e) {
      if (context.mounted) toast(context, itemError(store, e));
      return null;
    }
  }

  Future<void> _open(BuildContext context) async {
    final f = await _file(context);
    if (f == null) return;
    final r = await OpenFilex.open(f.path);
    if (r.type != ResultType.done && context.mounted) toast(context, 'No app here opens this file. Try Share.');
  }

  Future<void> _shareOut(BuildContext context) async {
    if (it.kind == 'text') {
      await SharePlus.instance.share(ShareParams(text: it.text));
      return;
    }
    final f = await _file(context);
    if (f != null) await SharePlus.instance.share(ShareParams(files: [XFile(f.path, mimeType: it.mime)]));
  }

  Future<void> _copy(BuildContext context) async {
    await Clipboard.setData(ClipboardData(text: it.text!));
    unawaited(HapticFeedback.lightImpact());
    if (context.mounted) toast(context, 'Copied');
  }

  Future<void> _delete(BuildContext context) async {
    if (!await askFirst(context, it.waiting ? 'Delete this? It has not been sent yet.' : 'Delete this from every device?', 'Delete')) {
      return;
    }
    try {
      await store.delete(it);
    } catch (e) {
      if (context.mounted) toast(context, itemError(store, e));
    }
  }

  @override
  Widget build(BuildContext context) {
    final paper = Theme.of(context).extension<Paper>()!;
    final soft = TextStyle(fontSize: 15, color: paper.soft);
    final file = it.kind == 'file' ? store.localFile(it) : null;
    final step = store.progress[it.id];
    final gone = it.kind == 'file' && !it.waiting && !store.canGet(it);
    return Container(
      color: paper.sheet(it.platform),
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.fromLTRB(14, 10, 14, 4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(it.device, style: soft, overflow: TextOverflow.ellipsis),
              ),
              Text(it.waiting ? 'Not sent yet' : timeText(context, it.created), style: soft),
            ],
          ),
          Divider(height: 12, color: paper.line),
          if (it.kind == 'text')
            Text(it.text!, maxLines: 12, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 18))
          else ...[
            if (it.isImage && file != null)
              GestureDetector(
                onTap: () => _open(context),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 280),
                  child: Image.file(
                    file,
                    cacheWidth: 1080,
                    semanticLabel: it.name,
                    errorBuilder: (_, _, _) => const Text('This picture cannot be shown here'),
                  ),
                ),
              ),
            const SizedBox(height: 6),
            Text('${it.name}  (${sizeText(it.size!)})', style: const TextStyle(fontSize: 17)),
          ],
          if (gone) const Text('No longer in the cloud. Devices that saved it still have it.', style: TextStyle(fontSize: 16)),
          if (it.error != null) Text('Not sent: ${it.error}', style: TextStyle(fontSize: 16, color: Theme.of(context).colorScheme.error)),
          if (step != null)
            Padding(
              padding: const EdgeInsets.only(top: 8),
              child: LinearProgressIndicator(value: step),
            ),
          Transform.translate(
            offset: const Offset(-12, 0),
            child: Wrap(
              children: [
                if (it.kind == 'text')
                  TextButton(onPressed: () => _copy(context), child: const Text('Copy'))
                else if (!gone)
                  TextButton(onPressed: () => _open(context), child: Text(file == null ? 'Download' : 'Open')),
                if (!gone) TextButton(onPressed: () => _shareOut(context), child: const Text('Share')),
                TextButton(onPressed: () => _delete(context), child: const Text('Delete')),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

// ---- small pieces ----

String sizeText(int n) => n < 1024
    ? '$n B'
    : n < 1048576
    ? '${(n / 1024).round()} KB'
    : '${(n / 1048576).toStringAsFixed(1)} MB';

String timeText(BuildContext context, int ms) {
  final t = DateTime.fromMillisecondsSinceEpoch(ms);
  final loc = MaterialLocalizations.of(context);
  final time = loc.formatTimeOfDay(TimeOfDay.fromDateTime(t), alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context));
  return DateUtils.isSameDay(t, DateTime.now()) ? time : '${loc.formatShortMonthDay(t)}, $time';
}

Future<bool> askFirst(BuildContext context, String question, String yes) async =>
    await showDialog<bool>(
      context: context,
      builder: (d) => AlertDialog(
        content: Text(question, style: const TextStyle(fontSize: 18)),
        actions: [
          TextButton(onPressed: () => Navigator.pop(d, false), child: const Text('Cancel')),
          FilledButton(onPressed: () => Navigator.pop(d, true), child: Text(yes)),
        ],
      ),
    ) ??
    false;

/// Shrinks a little while pressed.
class Press extends StatefulWidget {
  const Press({required this.child, super.key});
  final Widget child;
  @override
  State<Press> createState() => _PressState();
}

class _PressState extends State<Press> {
  bool down = false;
  @override
  Widget build(BuildContext context) => Listener(
    onPointerDown: (_) => setState(() => down = true),
    onPointerUp: (_) => setState(() => down = false),
    onPointerCancel: (_) => setState(() => down = false),
    child: AnimatedScale(
      scale: down && !MediaQuery.disableAnimationsOf(context) ? .96 : 1,
      duration: const Duration(milliseconds: 110),
      child: widget.child,
    ),
  );
}

/// New items slide in from above.
class SlipIn extends StatefulWidget {
  const SlipIn({required this.child, required this.animate, super.key});
  final Widget child;
  final bool animate;
  @override
  State<SlipIn> createState() => _SlipInState();
}

class _SlipInState extends State<SlipIn> with SingleTickerProviderStateMixin {
  late final c = AnimationController(vsync: this, duration: const Duration(milliseconds: 260), value: widget.animate ? 0 : 1);
  late final a = CurvedAnimation(parent: c, curve: Curves.easeOut);

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      c.value = 1;
    } else {
      c.forward();
    }
  }

  @override
  void dispose() {
    a.dispose();
    c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => SizeTransition(
    sizeFactor: a,
    child: FadeTransition(opacity: a, child: widget.child),
  );
}
