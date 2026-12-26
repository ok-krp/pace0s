class DashboardGoals {
  const DashboardGoals({required this.kcal, required this.waterMl, this.weightGoalKg});

  final double kcal;
  final double waterMl;
  final double? weightGoalKg;

  factory DashboardGoals.fromDynamic(dynamic value) {
    if (value is Map) {
      double number(dynamic v, double fallback) => v is num ? v.toDouble() : fallback;
      return DashboardGoals(
        kcal: number(value['kcal'], 2300),
        waterMl: number(value['waterMl'], 2500),
        weightGoalKg: value['weightGoalKg'] is num ? (value['weightGoalKg'] as num).toDouble() : null,
      );
    }
    return const DashboardGoals(kcal: 2300, waterMl: 2500);
  }
}

class DashboardSnapshot {
  const DashboardSnapshot({
    required this.today,
    required this.sleep,
    required this.waterMl,
    required this.kcal,
    required this.protein,
    required this.carbs,
    required this.fat,
    required this.routineDone,
    required this.routineTotal,
    required this.focusMinutes,
    required this.weight,
    required this.income,
    required this.spend,
    required this.goals,
    required this.sleepByDay,
    required this.waterByDay,
    required this.kcalByDay,
    required this.focusByDay,
    required this.routineDoneByDay,
    required this.weightByDay,
    this.kcalActiveByDay = const {},
  });

  final String today;
  final double sleep;
  final double waterMl;
  final double kcal;
  final double protein;
  final double carbs;
  final double fat;
  final int routineDone;
  final int routineTotal;
  final double focusMinutes;
  final double? weight;
  final double income;
  final double spend;
  final DashboardGoals goals;
  final Map<String, double> sleepByDay;
  final Map<String, double> waterByDay;
  final Map<String, double> kcalByDay;
  final Map<String, double> focusByDay;
  final Map<String, int> routineDoneByDay;
  final Map<String, double> weightByDay;
  final Map<String, double> kcalActiveByDay;

  double _clamp01(double value) => value.clamp(0, 1).toDouble();

  double _scoreAgainstExpected(double? value, double target, double progress) {
    if (value == null || value <= 0 || target <= 0) return 0.5;
    final expected = target * progress;
    if (expected <= 0) return 0.5;
    final ratio = value / expected;
    if (ratio >= 0.8 && ratio <= 1.2) return 1;
    if (ratio < 0.8) return _clamp01(ratio / 0.8);
    return _clamp01(1 - ((ratio - 1.2) / 0.8));
  }

  double _scoreSleep(double? hours) {
    if (hours == null || hours <= 0) return 0.5;
    if (hours >= 7 && hours <= 9) return 1;
    if (hours < 7) return _clamp01(hours / 7);
    return _clamp01(1 - (hours - 9) / 3);
  }

  int scoreFor(String day, [DateTime? at]) {
    final now = at ?? DateTime.now();
    final midnight = DateTime(now.year, now.month, now.day);
    final elapsed = now.difference(midnight).inMilliseconds;
    final progress = day == today
        ? (elapsed / Duration.millisecondsPerDay).clamp(0.1, 1.0).toDouble()
        : 1.0;
    final burned = day == today ? (kcalActiveByDay[day] ?? 0) : 0;
    final kcalTarget = goals.kcal + (burned > 250 ? (burned * 0.6).roundToDouble() : 0);
    final routineDone = routineDoneByDay[day] ?? 0;
    final expectedRoutine = routineTotal > 0 ? routineTotal * progress : 0.0;

    // Routine items have no due-time metadata. An untouched list cannot be
    // treated as overdue; keep it neutral until a completion is recorded.
    final routineScore = routineDone > 0 && expectedRoutine > 0
        ? _clamp01(routineDone / expectedRoutine)
        : 0.5;

    return (_scoreSleep(sleepByDay[day]) * 25 +
            _scoreAgainstExpected(waterByDay[day], goals.waterMl, progress) * 20 +
            _scoreAgainstExpected(kcalByDay[day], kcalTarget, progress) * 20 +
            routineScore * 20 +
            _scoreAgainstExpected(focusByDay[day], 240, progress) * 15)
        .round();
  }
}

String dateKey(DateTime date) {
  final y = date.year.toString().padLeft(4, '0');
  final m = date.month.toString().padLeft(2, '0');
  final d = date.day.toString().padLeft(2, '0');
  return '$y-$m-$d';
}

List<String> lastSevenDays([DateTime? from]) {
  final today = from ?? DateTime.now();
  return List.generate(7, (index) => dateKey(DateTime(today.year, today.month, today.day - (6 - index))));
}

String frenchDateLabel(DateTime date) {
  const weekdays = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
  const months = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
  return '${weekdays[date.weekday - 1]} ${date.day} ${months[date.month - 1]}';
}

Map<String, double> numberDayMap(dynamic value) {
  if (value is! Map) return <String, double>{};
  return value.map<String, double>((key, item) => MapEntry(key.toString(), item is num ? item.toDouble() : 0));
}

Map<String, int> integerListLengthMap(dynamic value) {
  if (value is! Map) return <String, int>{};
  return value.map<String, int>((key, item) => MapEntry(key.toString(), item is List ? item.length : item is num ? item.toInt() : 0));
}
