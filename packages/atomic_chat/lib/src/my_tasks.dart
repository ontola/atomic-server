import 'package:atomic_sync_ui/atomic_sync_ui.dart' show Translate;
import 'package:flutter/material.dart' show MaterialLocalizations;

/// The `task/v1` status tags (`browser/lib/src/task-schema.ts`).
const taskTodo = 'https://atomicdata.dev/task/v1/todo';
const taskDoing = 'https://atomicdata.dev/task/v1/doing';
const taskBlocked = 'https://atomicdata.dev/task/v1/blocked';
const taskDone = 'https://atomicdata.dev/task/v1/done';

/// The groups of the web app's My tasks, in its order
/// (`browser/data-browser/src/helpers/tasks/myTasks.ts`).
enum DueGroup { overdue, today, thisWeek, later, noDate }

String _key(DateTime d) => '${d.year.toString().padLeft(4, '0')}-'
    '${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

/// Which group a `YYYY-MM-DD` due date falls in, seen from [today] (local
/// time; weeks end on Sunday), as the web app groups it.
DueGroup dueGroup(String due, DateTime today) {
  if (!RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(due)) return DueGroup.noDate;
  final todayKey = _key(today);
  final c = due.compareTo(todayKey);
  if (c < 0) return DueGroup.overdue;
  if (c == 0) return DueGroup.today;
  final endOfWeek = DateTime(
      today.year, today.month, today.day + (DateTime.sunday - today.weekday));
  if (due.compareTo(_key(endOfWeek)) <= 0) return DueGroup.thisWeek;
  return DueGroup.later;
}

/// When a task is due, as a row shows it: "Overdue" and "Today" by name, a
/// later date as the reader's short date, nothing without one.
String dueLabel(String due, DateTime today,
    {required Translate t, required MaterialLocalizations localizations}) {
  switch (dueGroup(due, today)) {
    case DueGroup.noDate:
      return '';
    case DueGroup.overdue:
      return t('Overdue');
    case DueGroup.today:
      return t('Today');
    case DueGroup.thisWeek:
    case DueGroup.later:
      final p = due.split('-').map(int.parse).toList();
      return localizations.formatShortMonthDay(DateTime(p[0], p[1], p[2]));
  }
}
