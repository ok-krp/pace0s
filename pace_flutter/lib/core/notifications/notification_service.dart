import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_timezone/flutter_timezone.dart';
import 'package:timezone/data/latest_all.dart' as tzdata;
import 'package:timezone/timezone.dart' as tz;

class PaceNotificationService {
  PaceNotificationService._();
  static final PaceNotificationService instance = PaceNotificationService._();
  final FlutterLocalNotificationsPlugin _plugin = FlutterLocalNotificationsPlugin();
  bool _initialized = false;
  bool _timezoneInitialized = false;
  static const _hydrationId = 4101, _proteinId = 4102, _sleepId = 4103;

  Future<void> initialize() async {
    if (_initialized) return;
    const android = AndroidInitializationSettings('@mipmap/ic_launcher');
    const darwin = DarwinInitializationSettings(
      requestAlertPermission: false,
      requestBadgePermission: false,
      requestSoundPermission: false,
    );
    const linux = LinuxInitializationSettings(defaultActionName: 'Ouvrir Pace');
    const windows = WindowsInitializationSettings(
      appName: 'Pace',
      appUserModelId: 'com.paceos.pace',
      guid: '7d3f7f6d-2f0f-4db5-9d66-0f7dbe4a9d12',
    );
    await _plugin.initialize(
      settings: const InitializationSettings(
        android: android, iOS: darwin, macOS: darwin, linux: linux, windows: windows,
      ),
    );
    _initialized = true;
  }

  Future<void> _ensureLocalTimezone() async {
    if (_timezoneInitialized) return;
    tzdata.initializeTimeZones();
    final deviceTimezone = await FlutterTimezone.getLocalTimezone();
    tz.setLocalLocation(tz.getLocation(deviceTimezone.identifier));
    _timezoneInitialized = true;
  }

  Future<bool> requestPermissions() async {
    await initialize();
    final android = _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
    if (android != null) {
      final alreadyEnabled = await android.areNotificationsEnabled();
      if (alreadyEnabled == true) return true;
      final requested = await android.requestNotificationsPermission();
      return requested ?? await android.areNotificationsEnabled() ?? false;
    }
    final ios = _plugin.resolvePlatformSpecificImplementation<IOSFlutterLocalNotificationsPlugin>();
    if (ios != null) return await ios.requestPermissions(alert: true, badge: true, sound: true) ?? false;
    final macos = _plugin.resolvePlatformSpecificImplementation<MacOSFlutterLocalNotificationsPlugin>();
    if (macos != null) return await macos.requestPermissions(alert: true, badge: true, sound: true) ?? false;
    return defaultTargetPlatform == TargetPlatform.linux || defaultTargetPlatform == TargetPlatform.windows;
  }

  NotificationDetails _notificationDetails() => const NotificationDetails(
    android: AndroidNotificationDetails(
      'pace_default', 'Pace',
      channelDescription: 'Notifications et rappels Pace',
      importance: Importance.high, priority: Priority.high,
    ),
    iOS: DarwinNotificationDetails(),
    macOS: DarwinNotificationDetails(),
    linux: LinuxNotificationDetails(),
    windows: WindowsNotificationDetails(),
  );

  Future<void> scheduleDailyReminders() async {
    await initialize();
    if (defaultTargetPlatform == TargetPlatform.linux || defaultTargetPlatform == TargetPlatform.windows) return;
    await _ensureLocalTimezone();
    const reminders = <({int id, int hour, int minute, String title, String body})>[
      (id: _hydrationId, hour: 14, minute: 0, title: 'Hydratation', body: 'Pense à boire un grand verre d’eau.'),
      (id: _proteinId, hour: 20, minute: 0, title: 'Protéines', body: 'Fais le point sur ton objectif de protéines dans Nutrition.'),
      (id: _sleepId, hour: 22, minute: 30, title: 'Sommeil', body: 'Prépare ta routine du soir et pense à te coucher.'),
    ];
    final now = tz.TZDateTime.now(tz.local);
    for (final reminder in reminders) {
      var next = tz.TZDateTime(tz.local, now.year, now.month, now.day, reminder.hour, reminder.minute);
      if (!next.isAfter(now)) next = next.add(const Duration(days: 1));
      await _plugin.zonedSchedule(
        id: reminder.id,
        title: reminder.title,
        body: reminder.body,
        scheduledDate: next,
        notificationDetails: _notificationDetails(),
        androidScheduleMode: AndroidScheduleMode.inexactAllowWhileIdle,
        matchDateTimeComponents: DateTimeComponents.time,
      );
    }
  }

  Future<void> showTestNotification() async {
    await initialize();
    await _plugin.show(
      id: 4999, title: 'Pace', body: 'Les notifications fonctionnent sur cet appareil.',
      notificationDetails: _notificationDetails(), payload: 'pace://settings/notifications',
    );
  }

  Future<void> show({required int id, required String title, required String body, String? payload}) async {
    await initialize();
    await _plugin.show(id: id, title: title, body: body, notificationDetails: _notificationDetails(), payload: payload);
  }

  Future<void> cancel(int id) async { await initialize(); await _plugin.cancel(id: id); }
  Future<void> cancelAll() async { await initialize(); await _plugin.cancelAll(); }
}
