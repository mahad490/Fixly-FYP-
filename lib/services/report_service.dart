import 'package:cloud_firestore/cloud_firestore.dart';

import '../models/report.dart';

/// Categories a citizen can report (photo AI review picker).
const List<String> reportCategories = [
  'Pothole',
  'Garbage',
  'Sewage leak',
  'Streetlight',
];

/// Auto-routing: category -> responsible department. Pure and unit
/// tested. Unknown categories fall back to Municipal Services so a
/// report is never lost because of a new category string.
String departmentForCategory(String category) {
  return switch (category) {
    'Pothole' => 'Roads Department',
    'Garbage' => 'Sanitation',
    'Streetlight' => 'Street Lighting',
    'Sewage leak' => 'Water & Sewerage',
    _ => 'Municipal Services',
  };
}

/// Firestore `status` value -> [ReportStatus]. Unknown or missing
/// values read as [ReportStatus.submitted] (the start of the
/// lifecycle) rather than crashing the list.
ReportStatus reportStatusFromValue(String? value) {
  return switch (value) {
    'assigned' => ReportStatus.assigned,
    'in_progress' => ReportStatus.inProgress,
    'awaiting_verification' => ReportStatus.awaitingVerification,
    'verified' => ReportStatus.verified,
    'reopened' => ReportStatus.reopened,
    _ => ReportStatus.submitted,
  };
}

/// Display label for a Firestore `source` value.
String reportSourceLabel(String? value) {
  return switch (value) {
    'photo' => 'Photo',
    'manual' => 'Manual',
    'dashcam' => 'Dashcam',
    null || '' => 'Photo',
    _ => value[0].toUpperCase() + value.substring(1),
  };
}

/// Short human-facing form of a report document id, e.g. for the
/// "Report sent" screen. Mirrors [Report.shortId].
String shortReportId(String id) =>
    id.length <= 8 ? id : id.substring(0, 6).toUpperCase();

const List<String> _months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/// "Today, 9:41 AM" / "Yesterday, 9:41 AM" / "17 Dec 2026, 9:41 PM".
/// Pure; [now] is injectable for tests.
String formatCapturedLabel(DateTime at, {DateTime? now}) {
  final reference = now ?? DateTime.now();
  final local = at.toLocal();
  final hour12 = local.hour % 12 == 0 ? 12 : local.hour % 12;
  final minute = local.minute.toString().padLeft(2, '0');
  final amPm = local.hour < 12 ? 'AM' : 'PM';
  final time = '$hour12:$minute $amPm';
  final day = DateTime(local.year, local.month, local.day);
  final today = DateTime(reference.year, reference.month, reference.day);
  if (day == today) return 'Today, $time';
  if (day == today.subtract(const Duration(days: 1))) {
    return 'Yesterday, $time';
  }
  return '${local.day} ${_months[local.month - 1]} ${local.year}, $time';
}

/// One `history` array entry as stored in Firestore. [at] is a client
/// timestamp because `FieldValue.serverTimestamp()` cannot be used
/// inside array elements.
Map<String, dynamic> buildHistoryEntry({
  required ReportStatus status,
  required String by,
  String? note,
  required DateTime now,
}) {
  return {
    'status': status.firestoreValue,
    'at': Timestamp.fromDate(now),
    'by': by,
    'note': note,
  };
}

/// The full `reports/{id}` document for a new citizen report,
/// following the shared data model. Pure and unit tested; the real
/// service writes exactly this map.
Map<String, dynamic> buildReportDocument({
  required String citizenId,
  required String citizenName,
  required String category,
  required String locality,
  required String description,
  required String source,
  required DateTime now,
  double? latitude,
  double? longitude,
  double? gpsAccuracyM,
  String? photoHash,
}) {
  final timestamp = Timestamp.fromDate(now);
  return {
    'citizenId': citizenId,
    'citizenName': citizenName,
    'category': category,
    'department': departmentForCategory(category),
    'locality': locality.trim(),
    // Device GPS when a fix was available; null otherwise. The
    // locality text above stays citizen-editable either way.
    'latitude': latitude,
    'longitude': longitude,
    'gpsAccuracyM': gpsAccuracyM,
    'description': description.trim(),
    'source': source,
    'status': ReportStatus.submitted.firestoreValue,
    'severity': null,
    'assignedEmployeeId': null,
    'assignedEmployeeName': null,
    'createdAt': timestamp,
    'updatedAt': timestamp,
    'history': [
      buildHistoryEntry(
        status: ReportStatus.submitted,
        by: citizenName.isEmpty ? citizenId : citizenName,
        note: 'Report submitted',
        now: now,
      ),
    ],
    // Spark plan: no Firebase Storage, so photos are not uploaded
    // yet. The evidence stays on the device; its SHA-256 hash is
    // stored for later deduplication.
    'photoUrl': null,
    'photoHash': photoHash,
  };
}

DateTime? _dateFromValue(Object? value) {
  return switch (value) {
    Timestamp t => t.toDate(),
    DateTime d => d,
    num n => DateTime.fromMillisecondsSinceEpoch(n.toInt()),
    String s => DateTime.tryParse(s),
    _ => null,
  };
}

String? _stringOrNull(Object? value) {
  final text = value is String ? value.trim() : null;
  return (text == null || text.isEmpty) ? null : text;
}

/// Maps a `reports/{id}` document onto the UI [Report] model. Pure
/// and unit tested; tolerant of missing fields so one malformed
/// document cannot break the whole list.
Report reportFromDoc(String id, Map<String, dynamic> data, {DateTime? now}) {
  final createdAt = _dateFromValue(data['createdAt']);
  final severity = data['severity'];
  final history = <ReportHistoryEntry>[];
  final rawHistory = data['history'];
  if (rawHistory is List) {
    for (final entry in rawHistory) {
      if (entry is Map) {
        history.add(
          ReportHistoryEntry(
            status: reportStatusFromValue(entry['status'] as String?),
            at: _dateFromValue(entry['at']),
            by: _stringOrNull(entry['by']),
            note: _stringOrNull(entry['note']),
          ),
        );
      }
    }
  }
  return Report(
    id: id,
    category: _stringOrNull(data['category']) ?? 'Report',
    capturedLabel: createdAt == null
        ? 'Just now'
        : formatCapturedLabel(createdAt, now: now),
    source: reportSourceLabel(data['source'] as String?),
    status: reportStatusFromValue(data['status'] as String?),
    locationLabel: _stringOrNull(data['locality']) ?? 'Locality not set',
    severity: severity is num ? severity.round() : null,
    department: _stringOrNull(data['department']),
    description: _stringOrNull(data['description']),
    citizenId: _stringOrNull(data['citizenId']),
    citizenName: _stringOrNull(data['citizenName']),
    assignedEmployeeId: _stringOrNull(data['assignedEmployeeId']),
    assignedEmployeeName: _stringOrNull(data['assignedEmployeeName']),
    createdAt: createdAt,
    updatedAt: _dateFromValue(data['updatedAt']),
    history: history,
    latitude: (data['latitude'] as num?)?.toDouble(),
    longitude: (data['longitude'] as num?)?.toDouble(),
    gpsAccuracyM: (data['gpsAccuracyM'] as num?)?.toDouble(),
    photoHash: _stringOrNull(data['photoHash']),
  );
}

/// Newest first, client-side, so the `citizenId == uid` /
/// `assignedEmployeeId == uid` queries need no composite index.
/// Reports without a timestamp sort last. Pure and unit tested.
List<Report> sortReportsNewestFirst(List<Report> reports) {
  final sorted = [...reports];
  sorted.sort((a, b) {
    final aAt = a.createdAt;
    final bAt = b.createdAt;
    if (aAt == null && bAt == null) return a.id.compareTo(b.id);
    if (aAt == null) return 1;
    if (bAt == null) return -1;
    final byTime = bAt.compareTo(aAt);
    return byTime != 0 ? byTime : a.id.compareTo(b.id);
  });
  return sorted;
}

/// User-facing report failure. [message] is safe to show as-is.
class ReportException implements Exception {
  const ReportException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// Friendly UI message for a Firestore error [code]. Pure and unit
/// tested.
String friendlyReportError(String code) {
  return switch (code) {
    'unavailable' || 'deadline-exceeded' =>
      'Network error. Check your connection and try again.',
    'permission-denied' =>
      'Your account does not have permission to do that. '
          'Contact support or your department administrator.',
    'not-found' => 'This report no longer exists.',
    _ => 'Something went wrong. Please try again.',
  };
}

/// Report operations the screens depend on.
///
/// Screens take an optional [ReportService] plus the signed-in
/// profile; the real app injects [FirebaseReportService] from
/// `main()`, tests inject a fake, and screens pumped without either
/// (screenshots, mock states) keep showing mock data and never touch
/// Firebase — the same pattern as `AuthService`.
abstract class ReportService {
  /// Creates a report routed to the category's department and
  /// returns the new document id. [source] is `photo`, `manual` or
  /// `dashcam`. Coordinates/photo hash are attached when available.
  ///
  /// [reportId] sets the document id explicitly; the offline queue
  /// uses its device-generated id so a retried flush overwrites the
  /// same document instead of duplicating the report.
  Future<String> createReport({
    required String citizenId,
    required String citizenName,
    required String category,
    required String locality,
    required String description,
    required String source,
    double? latitude,
    double? longitude,
    double? gpsAccuracyM,
    String? photoHash,
    String? reportId,
  });

  /// Live reports filed by [uid], newest first.
  Stream<List<Report>> watchMyReports(String uid);

  /// Live reports assigned to employee [uid], newest first.
  Stream<List<Report>> watchEmployeeTasks(String uid);

  /// Moves report [id] to [status], appending a history entry
  /// ([by] is the display name of whoever made the change) and
  /// refreshing `updatedAt`.
  Future<void> updateStatus({
    required String id,
    required ReportStatus status,
    required String by,
    String? note,
  });
}

/// Real implementation backed by Cloud Firestore (project
/// fixly-691c0, Spark plan: Firestore only, no Storage/Functions).
///
/// Constructing it does not touch Firebase: the SDK singleton is
/// resolved lazily inside each call.
class FirebaseReportService implements ReportService {
  FirebaseReportService({FirebaseFirestore? firestore})
    : _firestoreOverride = firestore;

  final FirebaseFirestore? _firestoreOverride;

  FirebaseFirestore get _firestore =>
      _firestoreOverride ?? FirebaseFirestore.instance;

  CollectionReference<Map<String, dynamic>> get _reports =>
      _firestore.collection('reports');

  @override
  Future<String> createReport({
    required String citizenId,
    required String citizenName,
    required String category,
    required String locality,
    required String description,
    required String source,
    double? latitude,
    double? longitude,
    double? gpsAccuracyM,
    String? photoHash,
    String? reportId,
  }) async {
    try {
      final document = buildReportDocument(
        citizenId: citizenId,
        citizenName: citizenName,
        category: category,
        locality: locality,
        description: description,
        source: source,
        now: DateTime.now(),
        latitude: latitude,
        longitude: longitude,
        gpsAccuracyM: gpsAccuracyM,
        photoHash: photoHash,
      );
      if (reportId != null) {
        await _reports.doc(reportId).set(document);
        return reportId;
      }
      final doc = await _reports.add(document);
      return doc.id;
    } on FirebaseException catch (e) {
      throw ReportException(friendlyReportError(e.code));
    }
  }

  @override
  Stream<List<Report>> watchMyReports(String uid) {
    return _reports
        .where('citizenId', isEqualTo: uid)
        .snapshots()
        .map(
          (snapshot) => sortReportsNewestFirst([
            for (final doc in snapshot.docs) reportFromDoc(doc.id, doc.data()),
          ]),
        );
  }

  @override
  Stream<List<Report>> watchEmployeeTasks(String uid) {
    return _reports
        .where('assignedEmployeeId', isEqualTo: uid)
        .snapshots()
        .map(
          (snapshot) => sortReportsNewestFirst([
            for (final doc in snapshot.docs) reportFromDoc(doc.id, doc.data()),
          ]),
        );
  }

  @override
  Future<void> updateStatus({
    required String id,
    required ReportStatus status,
    required String by,
    String? note,
  }) async {
    final value = status.firestoreValue;
    if (value == null) {
      throw const ReportException('That status cannot be saved.');
    }
    final now = DateTime.now();
    try {
      await _reports.doc(id).update({
        'status': value,
        // Rules require updatedAt == request.time on updates.
        'updatedAt': FieldValue.serverTimestamp(),
        'history': FieldValue.arrayUnion([
          buildHistoryEntry(status: status, by: by, note: note, now: now),
        ]),
      });
    } on FirebaseException catch (e) {
      throw ReportException(friendlyReportError(e.code));
    }
  }
}
